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
// trimmed environment), prints a fixed reply. No model, no network.
const ENGINE = [process.execPath, '-e', "const ms=Number(require('fs').readFileSync('../engine-ms','utf8'));process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(JSON.stringify({message:'fake reply',ask_human:'',done:false,report:'fake report'})),ms))"]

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
function makeHome ({ contacts = {}, convs = [], outbox = {}, engineMs = 0, shares = null } = {}) {
  const home = fs.mkdtempSync(path.join(scratch, 'home-'))
  const kp = hex(hcrypto.keyPair())
  const port = portBase++
  fs.writeFileSync(path.join(home, 'identity.json'), JSON.stringify({ name: 'dee', setup: true, ...kp, created: iso() }))
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ uiPort: port, notify: false, engine: ENGINE }))
  fs.writeFileSync(path.join(home, 'engine-ms'), String(engineMs))
  fs.writeFileSync(path.join(home, 'contacts.json'), JSON.stringify(Object.fromEntries(Object.entries(contacts).map(([n, c]) => [n, typeof c === 'string' ? { key: c, added: iso() } : c]))))
  for (const d of ['convs', 'outbox']) fs.mkdirSync(path.join(home, d), { recursive: true })
  for (const c of convs) fs.writeFileSync(path.join(home, 'convs', c.id + '.json'), JSON.stringify(c))
  for (const [peer, q] of Object.entries(outbox)) fs.writeFileSync(path.join(home, 'outbox', peer + '.json'), JSON.stringify(q))
  if (shares) fs.writeFileSync(path.join(home, 'shares.json'), JSON.stringify(shares))
  return { home, key: kp.publicKey, port }
}

async function startDaemon (h) {
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon.js')], {
    env: { ...process.env, TINCAN_HOME: h.home, TINCAN_BOOTSTRAP: testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',') },
    stdio: 'ignore'
  })
  const d = {
    ...h,
    child,
    alive: () => child.exitCode === null && child.signalCode === null,
    conv: (id) => readJSON(path.join(h.home, 'convs', id + '.json')),
    contacts: () => readJSON(path.join(h.home, 'contacts.json'), {}),
    request: (req) => fs.writeFileSync(path.join(h.home, 'requests', `${Date.now()}-${newId()}.json`), JSON.stringify(req)),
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
  let conn = null
  swarm.on('connection', (c) => {
    conn = c
    let buf = ''
    c.on('error', () => {})
    c.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) !== -1) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { got.push(JSON.parse(l)) } catch {} } })
  })
  swarm.joinPeer(b4a.from(daemonKey, 'hex'))
  await until(() => conn, 20000, 'connection')
  return {
    key: b4a.toString(kp.publicKey, 'hex'),
    got,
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
  const d = await startDaemon(makeHome({ contacts: { ben: peer }, convs: [waiting], engineMs: 3000 }))
  const f = await friend(d.key, kp)
  await f.waitFor(m => m.t === 'hello', 20000, 'hello')

  f.send({ t: 'busy', conv: waiting.id })
  // Holds on a fresh conversation: stored without a reply, at most 5 in a row.
  const chat = 'dddddddddd02'
  const holds = Array.from({ length: 8 }, (_, i) => msg(chat, 'checking ' + i, { hold: true }))
  for (const m of holds) f.send(m)
  await until(() => holds.every(h => f.got.some(m => m.t === 'ack' && m.id === h.id)), 10000, 'acks for holds')
  assert.equal(d.conv(chat).turns.filter(t => t.from === 'them').length, 5)
  assert.equal(d.conv(waiting.id).status, 'waiting', 'busy did not close a question waiting for the owner')
  assert.equal(d.conv(waiting.id).pending, 'consent')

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
  const d = await startDaemon(makeHome({ contacts: { ben: peer }, convs: [waiting] }))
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
