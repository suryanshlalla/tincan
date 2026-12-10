// The daemon as a whole: a real daemon.js process on a local test DHT (TINCAN_BOOTSTRAP), with a
// fake engine (no Claude runs) and a fake friend that speaks the wire protocol directly.
// Throwaway homes and ports only; every daemon is stopped at the end.
//   node --test test/daemon.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import Hyperswarm from 'hyperswarm'
import hcrypto from 'hypercore-crypto'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-daemon-test-'))
process.env.TINCAN_HOME = path.join(scratch, 'unused') // store.js is imported only for pure helpers
const { pairKeys, newId } = await import('../lib/store.js')

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString()
const DAY = 24 * 3600e3
const hex = (kp) => ({ publicKey: b4a.toString(kp.publicKey, 'hex'), secretKey: b4a.toString(kp.secretKey, 'hex') })
const readJSON = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }

// The engine: reads the prompt, waits <home>/engine-ms milliseconds (it runs in <home>/sandbox with a
// trimmed environment), prints <home>/engine-reply if there is one, else a fixed reply. No model, no network.
const ENGINE = [process.execPath, '-e', "const fs=require('fs');const ms=Number(fs.readFileSync('../engine-ms','utf8'));let r;try{r=fs.readFileSync('../engine-reply','utf8')}catch{r=JSON.stringify({message:'fake reply',ask_human:'',done:false,report:'fake report'})}process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(r),ms))"]

let testnet
const daemons = []
const swarms = []
before(async () => { testnet = await createTestnet(3) })
after(async () => {
  for (const s of swarms) await s.destroy().catch(() => {})
  for (const d of daemons) await d.stop()
  await testnet?.destroy()
  fs.rmSync(scratch, { recursive: true, force: true })
})

let portBase = 21000 + Math.floor(Math.random() * 15000)
// A home with an identity, contacts { name: key }, and conversations / outbox files.
function makeHome ({ name = 'dee', contacts = {}, convs = [], outbox = {}, engineMs = 0, shares = null, config = {}, brief = null } = {}) {
  const home = fs.mkdtempSync(path.join(scratch, 'home-'))
  const kp = hex(hcrypto.keyPair())
  const port = portBase++
  fs.writeFileSync(path.join(home, 'identity.json'), JSON.stringify({ name, setup: true, ...kp, created: iso() }))
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ uiPort: port, notify: false, engine: ENGINE, ...config }))
  if (brief != null) fs.writeFileSync(path.join(home, 'profile.md'), brief)
  fs.writeFileSync(path.join(home, 'engine-ms'), String(engineMs))
  fs.writeFileSync(path.join(home, 'contacts.json'), JSON.stringify(Object.fromEntries(Object.entries(contacts).map(([n, c]) => [n, typeof c === 'string' ? { key: c, added: iso() } : c]))))
  for (const d of ['convs', 'outbox']) fs.mkdirSync(path.join(home, d), { recursive: true })
  for (const c of convs) fs.writeFileSync(path.join(home, 'convs', c.id + '.json'), JSON.stringify(c))
  for (const [peer, q] of Object.entries(outbox)) fs.writeFileSync(path.join(home, 'outbox', peer + '.json'), JSON.stringify(q))
  if (shares) fs.writeFileSync(path.join(home, 'shares.json'), JSON.stringify(shares))
  return { home, key: kp.publicKey, port }
}

async function startDaemon (h, env = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon.js')], {
    env: { ...process.env, TINCAN_HOME: h.home, TINCAN_BOOTSTRAP: testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(','), ...env },
    stdio: 'ignore'
  })
  const d = {
    ...h,
    child,
    alive: () => child.exitCode === null && child.signalCode === null,
    conv: (id) => readJSON(path.join(h.home, 'convs', id + '.json')),
    contacts: () => readJSON(path.join(h.home, 'contacts.json'), {}),
    request: (req) => fs.writeFileSync(path.join(h.home, 'requests', `${Date.now()}-${newId()}.json`), JSON.stringify(req)),
    requestsLeft: () => fs.readdirSync(path.join(h.home, 'requests')).length,
    // Open a pairing window with this code; resolves once the daemon has it open.
    pair: async (code) => {
      const reqId = newId()
      d.request({ type: 'pair', code, reqId })
      await until(() => readJSON(path.join(h.home, 'status.json.pair'))?.reqId === reqId, 10000, 'pairing open')
    },
    stop: async () => { if (d.alive()) { child.kill('SIGTERM'); for (let i = 0; i < 60 && d.alive(); i++) await sleep(100) } }
  }
  daemons.push(d)
  for (let i = 0; i < 100; i++) {
    const st = readJSON(path.join(h.home, 'status.json'))
    if (st?.pid === child.pid && !st.starting) return d
    await sleep(100)
  }
  throw new Error('daemon did not start')
}

async function until (fn, ms = 10000, what = 'condition') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(50) }
  throw new Error('timed out waiting for ' + what)
}

// A friend's Tincan, reduced to the wire: one JSON object per line over a Noise stream.
async function friend (daemonKey, kp = hcrypto.keyPair()) {
  const swarm = new Hyperswarm({ keyPair: kp, bootstrap: testnet.bootstrap })
  swarms.push(swarm)
  const got = []
  const state = { closedAt: 0 }
  let conn = null
  swarm.on('connection', (c) => {
    conn = c
    let buf = ''
    const dec = new StringDecoder('utf8') // a character split across two packets stays whole
    c.on('error', () => {})
    c.on('close', () => { if (!state.closedAt) state.closedAt = Date.now() })
    c.on('data', (d) => { buf += dec.write(d); let i; while ((i = buf.indexOf('\n')) !== -1) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { got.push(JSON.parse(l)) } catch {} } })
  })
  swarm.joinPeer(b4a.from(daemonKey, 'hex'))
  await until(() => conn, 20000, 'connection')
  const connectedAt = Date.now()
  return {
    key: b4a.toString(kp.publicKey, 'hex'),
    got,
    connectedAt,
    closedAt: () => state.closedAt, // when the first connection closed (0 while open)
    send: (obj) => conn.write(JSON.stringify(obj) + '\n'),
    waitFor: (pred, ms, what) => until(() => got.find(pred), ms, what),
    close: () => swarm.destroy()
  }
}

const msg = (conv, text, extra = {}) => ({ t: 'msg', id: newId(), conv, text, end: false, at: iso(), ...extra })

function rawGet (port, p) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}` } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', () => resolve(null))
    req.end()
  })
}

test('the app: a request for "//" (or other odd paths) does not kill the daemon (Fable #2)', async () => {
  const d = await startDaemon(makeHome())
  for (const p of ['//', '//x', '/%', '/api/state']) {
    const code = await rawGet(d.port, p)
    assert.ok([200, 400, 401, 404].includes(code), `${p}: ${code}`)
  }
  await sleep(300)
  assert.ok(d.alive(), 'still running')
  assert.equal(await rawGet(d.port, '/api/state'), 401)
  await d.stop()
})

test('restart: consent is never assumed, unreported endings get reports, stale ones close (Fable #1, #3, #19)', async () => {
  const peer = hex(hcrypto.keyPair()).publicKey
  const base = { peer, peerName: 'ben', created: iso(DAY), updated: iso(DAY), maxTurns: 12 }
  const convs = [
    // A review that arrived but was never approved (e.g. "busy" closed it and it was reopened in v0.6).
    { ...base, id: 'aaaaaaaaaaa1', role: 'responder', kind: 'review', status: 'open', objective: null, attachments: [{ xfer: 'bbbbbbbbbbb1', dir: path.join(scratch, 'nowhere'), files: ['a.js'], total: 10 }], turns: [{ from: 'them', text: '[1 file(s)] check', at: iso(DAY), id: 'cccccccccc01' }] },
    // A chat whose last message was sent with end, but the report was never written.
    { ...base, id: 'aaaaaaaaaaa2', role: 'initiator', objective: 'find X', status: 'closed', report: null, turns: [{ from: 'human', text: 'find X', at: iso(DAY), id: 'cccccccccc02' }, { from: 'me', text: 'bye', at: iso(DAY), id: 'cccccccccc03' }] },
    // Our question; their answer was saved, then the daemon stopped before writing the report.
    { ...base, id: 'aaaaaaaaaaa3', role: 'initiator', kind: 'ask', objective: 'what port?', status: 'open', turns: [{ from: 'human', text: 'what port?', at: iso(DAY), id: 'cccccccccc04' }, { from: 'me', text: 'what port?', at: iso(DAY), id: 'cccccccccc05' }, { from: 'them', text: 'Port 8080 (src/app.js:3)', at: iso(DAY), id: 'cccccccccc06', end: true, kind: 'answer' }] },
    // A message that sat in the outbox for 15 days.
    { ...base, id: 'aaaaaaaaaaa4', role: 'initiator', objective: 'hello?', status: 'open', created: iso(15 * DAY), updated: iso(15 * DAY), turns: [{ from: 'human', text: 'hello?', at: iso(15 * DAY), id: 'cccccccccc07' }, { from: 'me', text: 'hello', at: iso(15 * DAY), id: 'cccccccccc08' }] },
    // Delivered, but no reply for 20 days.
    { ...base, id: 'aaaaaaaaaaa5', role: 'initiator', objective: 'anyone?', status: 'open', created: iso(20 * DAY), updated: iso(20 * DAY), turns: [{ from: 'human', text: 'anyone?', at: iso(20 * DAY), id: 'cccccccccc09' }, { from: 'me', text: 'hi', at: iso(20 * DAY), id: 'cccccccccc10', delivered: iso(20 * DAY) }] }
  ]
  const outbox = { [peer]: [{ t: 'msg', id: 'cccccccccc08', conv: 'aaaaaaaaaaa4', text: 'hello', end: false, at: iso(15 * DAY) }] }
  const d = await startDaemon(makeHome({ contacts: { ben: peer }, convs, outbox }))
  const review = await until(() => { const c = d.conv('aaaaaaaaaaa1'); return c?.status === 'waiting' && c }, 10000, 'consent question')
  assert.equal(review.pending, 'consent')
  assert.match(review.question, /Answer yes, always/)
  assert.ok(!review.turns.some(t => t.from === 'me'), 'nothing was reviewed or sent')
  const chat = await until(() => d.conv('aaaaaaaaaaa2')?.report && d.conv('aaaaaaaaaaa2'), 15000, 'chat report')
  assert.equal(chat.report, 'fake report')
  const ask = await until(() => d.conv('aaaaaaaaaaa3')?.report && d.conv('aaaaaaaaaaa3'), 10000, 'ask report')
  assert.equal(ask.status, 'closed')
  assert.match(ask.report, /code answered:\n\nPort 8080/)
  const expired = await until(() => d.conv('aaaaaaaaaaa4')?.report && d.conv('aaaaaaaaaaa4'), 10000, 'expired report')
  assert.match(expired.report, /not delivered/i)
  assert.deepEqual(readJSON(path.join(d.home, 'outbox', peer + '.json')), [])
  const idle = await until(() => d.conv('aaaaaaaaaaa5')?.report && d.conv('aaaaaaaaaaa5'), 10000, 'idle report')
  assert.match(idle.report, /no reply/i)
  await d.stop()
})

test('busy never closes a question waiting for consent; flooding a conversation is capped (Fable #1, #7, #9)', async () => {
  const kp = hcrypto.keyPair()
  const peer = b4a.toString(kp.publicKey, 'hex')
  const waiting = { id: 'dddddddddd01', peer, peerName: 'ben', role: 'responder', kind: 'files', objective: null, status: 'waiting', pending: 'consent', question: 'Let your agent look? Answer yes, always (for ben), or no.', created: iso(), updated: iso(), maxTurns: 12, attachments: [], turns: [{ from: 'them', text: '[1 file(s)]', at: iso(), id: 'eeeeeeeeee01' }] }
  // Our agent asked the owner (ask_human) and sent a hold note; their side refused the note.
  const askingOwner = { id: 'dddddddddd04', peer, peerName: 'ben', role: 'initiator', objective: 'x', status: 'waiting', question: 'Agree to Thursday?', created: iso(), updated: iso(), maxTurns: 12, turns: [{ from: 'human', text: 'x', at: iso(), id: 'eeeeeeeeee02' }, { from: 'them', text: 'Thursday?', at: iso(), id: 'eeeeeeeeee03' }, { from: 'me', text: 'Let me check with dee.', at: iso(), id: 'eeeeeeeeee04' }] }
  const d = await startDaemon(makeHome({ contacts: { ben: peer }, convs: [waiting, askingOwner], engineMs: 3000 }))
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'hello', 20000, 'hello')

  f.send({ t: 'busy', conv: waiting.id })
  f.send({ t: 'busy', conv: askingOwner.id })
  // Holds on a fresh conversation: stored without a reply, at most 5 in a row.
  const chat = 'dddddddddd02'
  const holds = Array.from({ length: 8 }, (_, i) => msg(chat, 'checking ' + i, { hold: true }))
  for (const m of holds) f.send(m)
  await until(() => holds.every(h => f.got.some(m => m.t === 'ack' && m.id === h.id)), 10000, 'acks for holds')
  assert.equal(d.conv(chat).turns.filter(t => t.from === 'them').length, 5)
  assert.equal(d.conv(waiting.id).status, 'waiting', 'busy did not close a question waiting for the owner')
  assert.equal(d.conv(waiting.id).pending, 'consent')
  assert.equal(d.conv(askingOwner.id).status, 'waiting', 'busy did not close a chat waiting for the owner\'s answer')
  assert.equal(d.conv(askingOwner.id).question, 'Agree to Thursday?')

  // One real message starts a slow reply (3 s) that holds the conversation's queue; a flood behind
  // it is capped at 20 waiting messages per friend: the rest is neither saved nor acked.
  const flood = 'dddddddddd03'
  const first = msg(flood, 'hi')
  f.send(first)
  await f.waitFor(m => m.t === 'ack' && m.id === first.id, 5000, 'first ack')
  const rest = Array.from({ length: 40 }, (_, i) => msg(flood, 'more ' + i, { hold: true }))
  for (const m of rest) f.send(m)
  await f.waitFor(m => m.t === 'msg' && m.conv === flood, 15000, 'the slow reply')
  await sleep(1000)
  const acked = rest.filter(r => f.got.some(m => m.t === 'ack' && m.id === r.id)).length
  assert.ok(acked <= 21 && acked >= 1, `acked ${acked} of 40`)
  assert.ok(d.alive())
  await d.stop()
})

test('pairing again works when only one side removed the other; names stay unique ignoring case (Fable #4, #5)', async () => {
  const kp = hcrypto.keyPair()
  const peer = b4a.toString(kp.publicKey, 'hex')
  const other = hex(hcrypto.keyPair()).publicKey
  // The daemon still has the friend ("ben"); the friend removed the daemon. A different "Bob" exists.
  const d = await startDaemon(makeHome({ contacts: { ben: peer, Bob: other } }))
  const code = 'K7QF2M9XRT4PWZ8C'
  await d.pair(code)
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'hello', 20000, 'hello')
  const { mac } = pairKeys(code)
  const proof = (from, to) => crypto.createHmac('sha256', mac).update(`pair|${from}|${to}`).digest('hex')
  f.send({ t: 'pair', name: 'bob', proof: proof(peer, d.key) })
  // The friend (who no longer has us) needs our proof too, or it drops the connection after 15 s.
  const got = await f.waitFor(m => m.t === 'pair', 10000, 'our proof')
  assert.equal(got.proof, proof(d.key, peer))
  const names = Object.keys(d.contacts())
  assert.deepEqual(names.sort(), ['Bob', 'ben'], 'the existing contact keeps its name')
  await f.close()

  // A stranger called "bob" pairs while "Bob" exists: saved under another name, Bob untouched.
  await d.pair(code)
  const skp = hcrypto.keyPair()
  const stranger = b4a.toString(skp.publicKey, 'hex')
  const s = await friend(d.key, skp)
  await s.waitFor(m => m.t === 'pair', 20000, 'stranger gets a proof')
  s.send({ t: 'pair', name: 'bob', proof: proof(stranger, d.key) })
  await until(() => Object.values(d.contacts()).some(c => c.key === stranger), 10000, 'stranger saved')
  const all = d.contacts()
  assert.equal(all.Bob.key, other)
  const saved = Object.keys(all).find(n => all[n].key === stranger)
  assert.notEqual(saved.toLowerCase(), 'bob')

  // A new friend called "dana" never inherits folders listed for an earlier "dana" (round 2 #6).
  fs.writeFileSync(path.join(d.home, 'shares.json'), JSON.stringify({ dana: ['/somewhere'], Bob: ['/kept'] }))
  await d.pair(code)
  const dkp = hcrypto.keyPair()
  const dana = b4a.toString(dkp.publicKey, 'hex')
  const df = await friend(d.key, dkp)
  await df.waitFor(m => m.t === 'pair', 20000, 'dana gets a proof')
  df.send({ t: 'pair', name: 'dana', proof: proof(dana, d.key) })
  await until(() => d.contacts().dana?.key === dana, 10000, 'dana saved')
  assert.deepEqual(readJSON(path.join(d.home, 'shares.json')), { Bob: ['/kept'] })
  await d.stop()
})

test('a friend refused once (e.g. removed) can pair again without a restart (tester T1)', async () => {
  const d = await startDaemon(makeHome())
  const kp = hcrypto.keyPair()
  // Not a contact, no pairing window: the firewall refuses, and Hyperswarm remembers that.
  const first = new Hyperswarm({ keyPair: kp, bootstrap: testnet.bootstrap })
  swarms.push(first)
  first.joinPeer(b4a.from(d.key, 'hex'))
  await sleep(3000)
  await first.destroy()
  await d.pair('K7QF2M9XRT4PWZ8C')
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'pair', 15000, 'a pairing proof after the earlier refusal')
  await d.stop()
})

test('a request the daemon cannot start leaves a closed conversation saying why; answers are not logged (Fable #10, #21, tester T3)', async () => {
  const peer = hex(hcrypto.keyPair()).publicKey
  const waiting = { id: 'ffffffffff03', peer, peerName: 'ben', role: 'initiator', objective: 'x', status: 'waiting', question: 'Thursday?', created: iso(), updated: iso(), maxTurns: 12, turns: [{ from: 'human', text: 'x', at: iso(), id: 'ffffffffff04' }, { from: 'me', text: 'hi', at: iso(), id: 'ffffffffff05' }, { from: 'them', text: 'Thursday?', at: iso(), id: 'ffffffffff06' }] }
  // A request that ran, but the daemon stopped before deleting its file: it must not run twice.
  const ran = { id: 'ffffffffff07', peer, peerName: 'ben', role: 'initiator', objective: 'first run', status: 'closed', report: 'kept', created: iso(), updated: iso(), maxTurns: 12, turns: [{ from: 'human', text: 'first run', at: iso(), id: 'ffffffffff08' }] }
  const h = makeHome({ contacts: { ben: peer }, convs: [waiting, ran] })
  fs.mkdirSync(path.join(h.home, 'requests'), { recursive: true })
  fs.writeFileSync(path.join(h.home, 'requests', '1-replay.json'), JSON.stringify({ type: 'talk', peer: 'ben', objective: 'second run', convId: ran.id }))
  const d = await startDaemon(h)
  await until(() => d.requestsLeft() === 0, 5000, 'the replayed request handled')
  assert.equal(d.conv(ran.id).objective, 'first run')
  assert.equal(d.conv(ran.id).report, 'kept')
  d.request({ type: 'answer', conv: waiting.id, text: 'yes, PRIVATE-ANSWER-WORDS' })
  await until(() => d.conv(waiting.id)?.turns.some(t => t.from === 'me' && t.text === 'fake reply'), 10000, 'the reply after the answer')
  const events = fs.readFileSync(path.join(d.home, 'events.jsonl'), 'utf8')
  assert.match(events, /"type":"answer"/)
  assert.ok(!events.includes('PRIVATE-ANSWER-WORDS') && !events.includes('Thursday?'), 'the events log keeps counts, not words')
  d.request({ type: 'talk', peer: 'nobody', objective: 'hi', convId: 'ffffffffff01' })
  d.request({ type: 'handoff', peer: 'nobody', kind: 'review', note: 'look', patch: { text: 'x', name: 'p' }, convId: 'ffffffffff02' })
  for (const id of ['ffffffffff01', 'ffffffffff02']) {
    const c = await until(() => d.conv(id), 5000, 'conversation ' + id)
    assert.equal(c.status, 'closed')
    assert.match(c.report, /^Not started: no contact nobody\. Nothing was sent\./)
  }
  assert.equal(d.conv('ffffffffff02').kind, 'review')
  await d.stop()
})

test('the log is rotated while running; a broken contacts entry does not crash anything (Fable #6, tester T10)', async () => {
  const kp = hcrypto.keyPair()
  const peer = b4a.toString(kp.publicKey, 'hex')
  const d = await startDaemon(makeHome({ contacts: { ben: peer, broken: null, odd: { key: 5 } } }))
  const logFile = path.join(d.home, 'tincan.log')
  fs.appendFileSync(logFile, 'x'.repeat(5.1e6) + '\n')
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'hello', 20000, 'hello')
  for (let i = 0; i < 600; i++) f.send({ t: 'xfer', id: newId(), kind: 'nope' }) // each refusal is logged
  await until(() => f.got.filter(m => m.t === 'xack').length >= 600, 20000, 'refusals')
  await until(() => fs.existsSync(logFile + '.1'), 5000, 'rotation')
  assert.ok(fs.statSync(logFile).size < 1e6)
  assert.ok(d.alive())
  await d.stop()
})

test('questions: asked in full and fenced; no notes from a question; a removed friend\'s shares go (round 2 #3, #6, #10)', async () => {
  const ben = hex(hcrypto.keyPair()).publicKey
  const cara = hex(hcrypto.keyPair()).publicKey
  const long = 'Which env vars does the worker need? ' + 'x'.repeat(1900) + ' END-OF-QUESTION'
  const ask = (id, peer, peerName, text) => ({ id, peer, peerName, role: 'responder', kind: 'ask', objective: null, status: 'open', created: iso(), updated: iso(), maxTurns: 12, turns: [{ from: 'them', text, at: iso(), id: id.replace(/^a/, 'b') }] })
  const d = await startDaemon(makeHome({
    contacts: { ben, cara },
    shares: { ben: [path.join(scratch, 'api')], Cara: [path.join(scratch, 'old')], cara: [path.join(scratch, 'old2')] },
    convs: [ask('a00000000101', ben, 'ben', long), ask('a00000000102', cara, 'cara', 'what port?')]
  }))
  const q = await until(() => d.conv('a00000000101')?.status === 'waiting' && d.conv('a00000000101'), 10000, 'consent question')
  assert.ok(q.question.includes(long), 'the whole question')
  assert.match(q.question, /between the (QUESTION-[a-f0-9]{8}) markers\):\n<\1>\n/)
  // Remove cara: every shares entry for that name goes ("Cara" too), so a new "cara" inherits nothing.
  d.request({ type: 'remove', name: 'cara' })
  await until(() => !d.contacts().cara, 5000, 'cara removed')
  await until(() => !Object.keys(readJSON(path.join(d.home, 'shares.json'), {})).some(n => n.toLowerCase() === 'cara'), 5000, 'shares dropped')
  assert.deepEqual(Object.keys(readJSON(path.join(d.home, 'shares.json'))), ['ben'])
  // A question answered "no" (and any question) never runs the notes compiler.
  d.request({ type: 'answer', conv: 'a00000000101', text: 'no' })
  await until(() => d.conv('a00000000101')?.status === 'closed', 5000, 'declined')
  await sleep(1500)
  const notes = fs.readdirSync(path.join(d.home, 'memory'))
  assert.deepEqual(notes, [], 'no notes written for a question')
  await d.stop()
})

// One request to the app. body: Buffers written one at a time, so a test can split a character.
function httpReq (port, { method = 'GET', path: p = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    ;(async () => { for (const b of body || []) { req.write(b); await sleep(30) } req.end() })()
  })
}

test('the app: other hosts get 403, every API call needs the key, a multibyte key is a plain 401, headers are set', async () => {
  const d = await startDaemon(makeHome())
  const token = fs.readFileSync(path.join(d.home, 'ui-token'), 'utf8').trim()
  // DNS rebinding or another site: the Host header is not ours.
  for (const host of ['evil.example', `127.0.0.1:${d.port + 1}`, `localhost.evil.example:${d.port}`]) {
    assert.equal((await httpReq(d.port, { headers: { host } })).status, 403, host)
    assert.equal((await httpReq(d.port, { path: '/api/state', headers: { host, 'x-tincan': token } })).status, 403, host)
  }
  // The page: a strict content security policy and the other security headers.
  const page = await httpReq(d.port)
  assert.equal(page.status, 200)
  const csp = page.headers['content-security-policy']
  for (const part of ["default-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'"]) assert.ok(csp.includes(part), part)
  assert.equal(page.headers['x-frame-options'], 'DENY')
  assert.equal(page.headers['x-content-type-options'], 'nosniff')
  assert.equal(page.headers['referrer-policy'], 'no-referrer')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.ok(!page.text.includes(token), 'the key is never in the page')
  // No key, a wrong key, or a key with multibyte characters: 401, and nothing changes.
  const posts = ['/api/talk', '/api/answer', '/api/end', '/api/pair', '/api/pair/cancel', '/api/brief', '/api/me', '/api/claude/connect', '/api/contact', '/api/contact/remove', '/api/nope']
  const bad = [{}, { 'x-tincan': 'x'.repeat(48) }, { 'x-tincan': 'é'.repeat(48) }, { 'x-tincan': token + 'é' }, { 'x-tincan': token.slice(1) }]
  for (const p of posts) {
    for (const headers of bad) {
      const r = await httpReq(d.port, { method: 'POST', path: p, headers: { 'content-type': 'application/json', ...headers }, body: [Buffer.from(JSON.stringify({ text: 'PWNED', name: 'PWNED' }))] })
      assert.equal(r.status, 401, `${p} ${JSON.stringify(headers)}`)
      assert.equal(r.headers['x-content-type-options'], 'nosniff')
    }
  }
  assert.equal((await httpReq(d.port, { path: '/api/state', headers: { 'x-tincan': 'é'.repeat(48) } })).status, 401)
  assert.equal((await httpReq(d.port, { path: '/api/events?token=' + encodeURIComponent('€'.repeat(48)) })).status, 401)
  assert.equal((await httpReq(d.port, { path: '/api/events?token=' + encodeURIComponent('é'.repeat(48)) })).status, 401)
  assert.ok(!fs.existsSync(path.join(d.home, 'profile.md')) || !fs.readFileSync(path.join(d.home, 'profile.md'), 'utf8').includes('PWNED'))
  // With the key: a character split across two packets arrives whole.
  const text = 'Brief: café €5, 日本 ' + '😀'.repeat(3)
  const raw = Buffer.from(JSON.stringify({ text }))
  const cut = raw.indexOf(Buffer.from('€')) + 1
  const saved = await httpReq(d.port, { method: 'POST', path: '/api/brief', headers: { 'x-tincan': token, 'content-type': 'application/json' }, body: [raw.subarray(0, cut), raw.subarray(cut)] })
  assert.equal(saved.status, 200)
  const st = JSON.parse((await httpReq(d.port, { path: '/api/state', headers: { 'x-tincan': token } })).text)
  assert.equal(st.brief, text)
  assert.equal(st.me.name, 'dee')
  assert.ok(d.alive())
  await d.stop()
})

test('pairing: strangers are refused outside a window, learn no name before proving the code, and time out', async () => {
  // Tests only: the stranger timeout is 4 s instead of 15 s.
  const d = await startDaemon(makeHome(), { TINCAN_UNPAIRED_MS: '4000' })
  // No pairing window: the firewall refuses an unknown key, so no connection ever opens.
  const outsider = new Hyperswarm({ keyPair: hcrypto.keyPair(), bootstrap: testnet.bootstrap })
  swarms.push(outsider)
  let connected = false
  outsider.on('connection', (c) => { connected = true; c.on('error', () => {}) })
  outsider.joinPeer(b4a.from(d.key, 'hex'))
  await sleep(3000)
  assert.equal(connected, false, 'the firewall let a stranger in')
  await outsider.destroy()

  const code = 'K7QF2M9XRT4PWZ8C'
  const { mac } = pairKeys(code)
  const proof = (from, to) => crypto.createHmac('sha256', mac).update(`pair|${from}|${to}`).digest('hex')
  await d.pair(code)

  // A stranger who never proves the code: only a proof, no name; dropped after the timeout.
  const silent = await friend(d.key)
  const first = await silent.waitFor(m => m.t === 'pair', 10000, 'a pairing proof')
  assert.equal(first.name, undefined, 'no name before they prove the code')
  assert.equal(first.p1, proof(d.key, silent.key))
  assert.ok(!JSON.stringify(silent.got).includes('dee'))
  await until(() => silent.closedAt(), 10000, 'the stranger dropped')
  assert.ok(silent.closedAt() - silent.connectedAt > 2500, 'not before the timeout')
  await silent.close()

  // A wrong proof with multibyte characters (same length as a real one): dropped at once, no crash.
  const wrong = await friend(d.key)
  await wrong.waitFor(m => m.t === 'pair', 10000, 'a pairing proof')
  wrong.send({ t: 'pair', name: 'mal', proof: 'é'.repeat(64) })
  await until(() => wrong.closedAt(), 2500, 'the wrong proof dropped at once')
  assert.ok(!JSON.stringify(wrong.got).includes('dee'))
  await wrong.close()
  assert.ok(d.alive())
  assert.deepEqual(d.contacts(), {})

  // The right proof without a name ("p1"): our name and proof come back; their named message saves them.
  const sam = await friend(d.key)
  sam.send({ t: 'pair', p1: proof(sam.key, d.key) })
  const named = await sam.waitFor(m => m.t === 'pair' && m.name, 3000, 'our name after their proof')
  assert.equal(named.name, 'dee')
  assert.equal(named.proof, proof(d.key, sam.key))
  assert.deepEqual(d.contacts(), {}, 'saved only once their name arrives')
  sam.send({ t: 'pair', name: 'sam', proof: proof(sam.key, d.key) })
  await until(() => d.contacts().sam?.key === sam.key, 5000, 'sam saved')
  await sam.waitFor(m => m.t === 'hello', 5000, 'hello')
  await d.stop()
})

test('pairing: two daemons with the same code save each other under their names', async () => {
  const a = await startDaemon(makeHome({ name: 'ann' }))
  const b = await startDaemon(makeHome({ name: 'bo' }))
  const code = 'M9XR4PWZK7QF2T8C'
  await a.pair(code)
  await b.pair(code)
  await until(() => a.contacts().bo && b.contacts().ann, 30000, 'both paired')
  assert.equal(a.contacts().bo.key, b.key)
  assert.equal(b.contacts().ann.key, a.key)
  assert.equal(a.contacts().bo.safety, b.contacts().ann.safety)
  assert.equal(Object.keys(a.contacts()).length, 1)
  assert.equal(Object.keys(b.contacts()).length, 1)
  await a.stop(); await b.stop()
})

test('per-friend limits: new conversations, questions and messages over the limit get "busy" and are not saved', async () => {
  const kp = hcrypto.keyPair()
  const peer = b4a.toString(kp.publicKey, 'hex')
  const d = await startDaemon(makeHome({ contacts: { ben: peer }, config: { newConvsPerDay: 2, asksPerDay: 1, msgsPerHour: 6 } }))
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'hello', 20000, 'hello')
  const busy = (conv) => f.got.some(m => m.t === 'busy' && m.conv === conv)
  const sendAcked = async (m) => { f.send(m); await f.waitFor(x => x.t === 'ack' && x.id === m.id, 5000, 'ack ' + m.text) }
  // Holds: stored without a reply, so no engine runs. Two new conversations a day, the third is refused.
  await sendAcked(msg('99000000000a', 'one', { hold: true }))
  await sendAcked(msg('99000000000b', 'two', { hold: true }))
  await sendAcked(msg('99000000000c', 'three', { hold: true }))
  assert.ok(!busy('99000000000a') && !busy('99000000000b'))
  assert.ok(busy('99000000000c'))
  assert.equal(d.conv('99000000000c'), null, 'not saved')
  // Questions have their own daily limit: one, then busy. (No shared folders: a polite no.)
  await sendAcked(msg('99000000000d', 'what port?', { kind: 'ask' }))
  await sendAcked(msg('99000000000e', 'and this?', { kind: 'ask' }))
  assert.equal(d.conv('99000000000d').kind, 'ask')
  assert.ok(busy('99000000000e'))
  assert.equal(d.conv('99000000000e'), null)
  // Six messages an hour in all (a, b and d so far): three more on "a", then busy.
  for (const t of ['4', '5', '6']) await sendAcked(msg('99000000000a', t, { hold: true }))
  assert.ok(!busy('99000000000a'))
  await sendAcked(msg('99000000000a', '7', { hold: true }))
  assert.ok(busy('99000000000a'))
  assert.equal(d.conv('99000000000a').turns.filter(t => t.from === 'them').length, 4)
  await d.stop()
})

test('consent: only a plain yes, always or no counts', async () => {
  const peer = hex(hcrypto.keyPair()).publicKey
  // Files that arrived for a check; their folder is gone, so an approved review fails at once (no model run).
  const handoff = (id) => ({ id, peer, peerName: 'ben', role: 'responder', kind: 'files', objective: null, status: 'waiting', pending: 'consent', question: 'Let your agent look at them? Answer yes, always (for ben), or no.', created: iso(), updated: iso(), maxTurns: 12, attachments: [{ xfer: 'bbbbbbbbbb' + id.slice(-2), dir: path.join(scratch, 'gone'), files: ['a.js'], total: 10, note: 'check' }], turns: [{ from: 'them', text: '[1 file(s)] check', at: iso(), id: 'c0000000' + id.slice(-4) }] })
  const d = await startDaemon(makeHome({ contacts: { ben: peer }, convs: [handoff('a0000000c001'), handoff('a0000000c002'), handoff('a0000000c003')] }))
  const answer = async (conv, text) => { d.request({ type: 'answer', conv, text }); await until(() => d.requestsLeft() === 0, 5000, 'request handled'); await sleep(300) }
  for (const text of ['yes please?', 'sure', 'ok', 'yes, but only a.js', 'y', 'yes yes']) {
    await answer('a0000000c001', text)
    const c = d.conv('a0000000c001')
    assert.equal(c.status, 'waiting', text)
    assert.equal(c.pending, 'consent', text)
    assert.match(c.question, /^Please answer only yes, always or no\. Let your agent/, text)
    assert.ok(!c.consented, text)
    assert.ok(!c.turns.some(t => t.from === 'human'), text)
  }
  await answer('a0000000c001', '  Yes. ')
  const yes = await until(() => d.conv('a0000000c001')?.consented && d.conv('a0000000c001'), 5000, 'yes accepted')
  assert.ok(yes.turns.some(t => t.from === 'human' && t.text === 'Yes.'))
  assert.ok(!d.contacts().ben.allow, '"yes" is for this time only')

  await answer('a0000000c002', 'always!')
  await until(() => d.contacts().ben.allow?.files === true, 5000, '"always" saved for this kind')
  assert.ok(d.conv('a0000000c002').consented)

  await answer('a0000000c003', 'no thanks')
  assert.equal(d.conv('a0000000c003').status, 'waiting')
  await answer('a0000000c003', 'NO')
  const no = await until(() => d.conv('a0000000c003')?.status === 'closed' && d.conv('a0000000c003'), 5000, 'declined')
  assert.match(no.report, /declined/)
  assert.ok(!no.consented)
  await d.stop()
})

test('outgoing check: a reply with a key or a never-share value is held back, and the owner is asked', async () => {
  const kp = hcrypto.keyPair()
  const peer = b4a.toString(kp.publicKey, 'hex')
  const brief = '# Brief\n## My agent must never share\n- code word: ORANGE-WALRUS-77\n'
  const h = makeHome({ contacts: { ben: peer }, brief })
  const reply = (message) => fs.writeFileSync(path.join(h.home, 'engine-reply'), JSON.stringify({ message, ask_human: '', done: false, report: '' }))
  const awsKey = 'AKIA' + 'Q7'.repeat(8) // built here so the repo holds no key-shaped string
  reply(`Sure, use ${awsKey} for the bucket.`)
  const d = await startDaemon(h)
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'hello', 20000, 'hello')
  const conv = '99000000001a'
  f.send(msg(conv, 'which key?'))
  const held = await until(() => d.conv(conv)?.status === 'waiting' && d.conv(conv), 10000, 'held back')
  assert.match(held.question, /AWS access key id, so it was not sent/)
  assert.ok(!held.question.includes(awsKey))
  reply('The code word is orange-walrus-77, keep it safe.')
  d.request({ type: 'answer', conv, text: 'try again' })
  await until(() => d.conv(conv)?.status === 'waiting' && d.conv(conv).turns.some(t => t.from === 'human'), 10000, 'held back again')
  const again = d.conv(conv)
  assert.match(again.question, /never-share list, so it was not sent/)
  assert.ok(!again.question.toLowerCase().includes('orange-walrus'))
  assert.ok(!again.turns.some(t => t.from === 'me'), 'nothing was sent')
  await sleep(500)
  assert.ok(!f.got.some(m => m.t === 'msg' && m.conv === conv), 'the friend got nothing')
  assert.ok(!fs.readFileSync(path.join(d.home, 'tincan.log'), 'utf8').includes(awsKey), 'the key is not logged')
  await d.stop()
})

// v0.7 review #6: RegExp.test turns ['aaaaaaaaaaaa'] into a string and passes it. Ids in arrays
// (or any other non-string) are ignored on every message type.
test('ids that are not strings are ignored: no conversation, no ack, no busy handling', async () => {
  const kp = hcrypto.keyPair()
  const peer = b4a.toString(kp.publicKey, 'hex')
  const open = { id: 'abcabcabc001', peer, peerName: 'ben', role: 'initiator', objective: 'x', status: 'open', created: iso(), updated: iso(), maxTurns: 12, turns: [{ from: 'human', text: 'x', at: iso(), id: 'abcabcabc002' }, { from: 'me', text: 'hi', at: iso(), id: 'abcabcabc003' }] }
  const d = await startDaemon(makeHome({ contacts: { ben: peer }, convs: [open] }))
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'hello', 20000, 'hello')
  const arr = ['aaaaaaaaaaaa']
  f.send({ t: 'msg', id: newId(), conv: arr, text: 'array conv', end: false, at: iso() })
  f.send({ t: 'msg', id: arr, conv: 'aaaaaaaaaaab', text: 'array id', end: false, at: iso() })
  f.send({ t: 'msg', id: { toString: () => 'aaaaaaaaaaac' }, conv: 'aaaaaaaaaaac', text: 'object id', end: false, at: iso() })
  f.send({ t: 'busy', conv: [open.id] })
  f.send({ t: 'ack', id: [open.turns[1].id] })
  f.send({ t: 'xack', xfer: ['aaaaaaaaaaad'] })
  f.send({ t: 'pair', name: ['x'], proof: ['y'] })
  // A good message after them: once it is acked, the bad ones before it were handled (and dropped).
  const good = msg('aaaaaaaaaaae', 'a real message')
  f.send(good)
  await f.waitFor(m => m.t === 'ack' && m.id === good.id, 10000, 'the good message acked')
  await sleep(300)
  for (const c of ['aaaaaaaaaaaa', 'aaaaaaaaaaab', 'aaaaaaaaaaac']) assert.equal(d.conv(c), null, c)
  assert.equal(f.got.filter(m => m.t === 'ack').length, 1, 'only the good message was acked')
  assert.ok(!fs.readdirSync(path.join(d.home, 'convs')).some(n => n.includes(',') || n.includes('[')))
  assert.equal(d.conv(open.id).status, 'open', 'busy with an array id closed nothing')
  assert.ok(d.alive())
  await d.stop()
})

// v0.7 review #7: we removed a friend who still has us, and their Tincan is 0.7.0. They only say
// hello and ignore our nameless "p1", so they get the proof in the old form (still no name), and
// pairing completes.
test('pairing: a friend on 0.7.0 who still has us as a contact can pair again', async () => {
  const d = await startDaemon(makeHome(), { TINCAN_UNPAIRED_MS: '8000' })
  const code = 'K7QF2M9XRT4PWZ8C'
  const { mac } = pairKeys(code)
  const proof = (from, to) => crypto.createHmac('sha256', mac).update(`pair|${from}|${to}`).digest('hex')
  await d.pair(code)
  const kp = hcrypto.keyPair()
  const bob = b4a.toString(kp.publicKey, 'hex')
  const f = await friend(d.key, kp)
  // 0.7.0 with us as a contact: says hello and nothing else until a message with "proof" arrives.
  f.send({ t: 'hello', v: 3, caps: ['xfer', 'ask'], agent: 'tincan/0.7.0' })
  const ours = await f.waitFor(m => m.t === 'pair' && typeof m.proof === 'string', 5000, 'our proof in the old form')
  assert.equal(ours.name, undefined, 'still no name before they prove the code')
  assert.equal(ours.proof, proof(d.key, bob))
  // 0.7.0's onPair: the proof checks out, we are an existing contact, so it sends its name and proof.
  f.send({ t: 'pair', name: 'bob', proof: proof(bob, d.key) })
  await until(() => d.contacts().bob?.key === bob, 5000, 'bob saved')
  const named = await f.waitFor(m => m.t === 'pair' && m.name, 5000, 'our name, after their proof')
  assert.equal(named.name, 'dee')
  await f.close()

  // A stranger who says hello but never proves the code: dropped at the timeout, with a log line
  // that says what to do. Without a pairing window a hello gets nothing.
  await d.pair(code)
  const s = await friend(d.key)
  s.send({ t: 'hello', v: 3, caps: [], agent: 'tincan/0.7.0' })
  await until(() => s.closedAt(), 15000, 'dropped at the timeout')
  assert.ok(!JSON.stringify(s.got).includes('dee'))
  assert.match(fs.readFileSync(path.join(d.home, 'tincan.log'), 'utf8'), /still has you as a contact but did not finish pairing\. If their Tincan is older than 0\.7\.1, ask them to update it, or to remove you and pair again/)
  await d.stop()
})

// v0.7 review #10: the conversation is saved before the files are staged, so a request replayed
// after a crash is skipped, and a handoff left half-staged is closed without sending anything.
test('handoff: a crash while staging never stages twice; the half-staged handoff is cancelled', async () => {
  const peer = hex(hcrypto.keyPair()).publicKey
  const convId = 'bbbbbbbbbb01'
  const staging = { id: convId, peer, peerName: 'ben', role: 'initiator', kind: 'files', objective: 'look', status: 'staging', attachments: [], created: iso(), updated: iso(), maxTurns: 12, turns: [{ from: 'human', text: 'look', at: iso(), id: 'bbbbbbbbbb02' }] }
  const h = makeHome({ contacts: { ben: peer }, convs: [staging] })
  // What the crash left: the request file and a staged transfer for that conversation.
  const xfer = 'bbbbbbbbbb03'
  fs.mkdirSync(path.join(h.home, 'xfers'), { recursive: true })
  fs.mkdirSync(path.join(h.home, 'staging', xfer), { recursive: true })
  fs.writeFileSync(path.join(h.home, 'staging', xfer, 'a.txt'), 'hello\n')
  fs.writeFileSync(path.join(h.home, 'xfers', xfer + '.json'), JSON.stringify({ id: xfer, dir: 'out', peer, conv: convId, kind: 'files', note: 'look', files: [{ path: 'a.txt', size: 6, sha256: crypto.createHash('sha256').update('hello\n').digest('hex') }], total: 6, state: 'queued', created: iso(), attempts: 0, sends: 0 }))
  fs.mkdirSync(path.join(h.home, 'requests'), { recursive: true })
  const src = path.join(h.home, 'src.txt'); fs.writeFileSync(src, 'hello\n')
  fs.writeFileSync(path.join(h.home, 'requests', '1-replay.json'), JSON.stringify({ type: 'handoff', peer: 'ben', kind: 'files', note: 'look', files: [{ rel: 'a.txt', abs: src, sha256: crypto.createHash('sha256').update('hello\n').digest('hex') }], convId }))
  const d = await startDaemon(h)
  await until(() => d.requestsLeft() === 0, 5000, 'the replayed request handled')
  const c = d.conv(convId)
  assert.equal(c.status, 'closed')
  assert.match(c.report, /^Not sent: Tincan stopped while preparing these files/)
  const outs = fs.readdirSync(path.join(h.home, 'xfers')).filter(n => /^[a-f0-9]{12}\.json$/.test(n)).map(n => readJSON(path.join(h.home, 'xfers', n)))
  assert.equal(outs.length, 1, 'nothing was staged again')
  assert.equal(outs[0].state, 'failed')
  assert.match(fs.readFileSync(path.join(h.home, 'tincan.log'), 'utf8'), /skipped a request that already ran/)

  // A normal handoff now: saved as open with its attachment once the files are staged; a file name
  // with a never-share value is refused before anything is staged.
  fs.writeFileSync(path.join(h.home, 'profile.md'), '# Brief\n## Never share\n- code word: ORANGE-77\n')
  const sha = crypto.createHash('sha256').update('hello\n').digest('hex')
  d.request({ type: 'handoff', peer: 'ben', kind: 'files', note: 'ok', files: [{ rel: 'b.txt', abs: src, sha256: sha }], convId: 'bbbbbbbbbb04' })
  d.request({ type: 'handoff', peer: 'ben', kind: 'files', note: 'ok', files: [{ rel: 'orange-77.txt', abs: src, sha256: sha }], convId: 'bbbbbbbbbb05' })
  const ok = await until(() => d.conv('bbbbbbbbbb04')?.status === 'open' && d.conv('bbbbbbbbbb04'), 5000, 'staged handoff')
  assert.equal(ok.attachments.length, 1)
  assert.deepEqual(ok.attachments[0].files, ['b.txt'])
  const bad = await until(() => d.conv('bbbbbbbbbb05'), 5000, 'refused handoff')
  assert.equal(bad.status, 'closed')
  assert.match(bad.report, /^Not started: a file name contains something from your never-share list/)
  assert.ok(!bad.report.toLowerCase().includes('orange'))
  await d.stop()
})
