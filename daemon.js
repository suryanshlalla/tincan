#!/usr/bin/env node
// The always-on part. One per Mac. It:
//  - announces this agent on the public Hyperswarm DHT under its public key
//    (free, run by volunteers, no account; it only helps two Macs find each other),
//  - connects directly and encrypted (Noise) to saved contacts, and nobody else,
//  - queues messages while a friend is offline and delivers them later,
//  - wakes the local agent CLI to answer, pauses to ask you when it needs a decision,
//  - writes a report and updates its memory of that friend when a conversation ends,
//  - serves the app (http://127.0.0.1:4777), only to this Mac.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'
import {
  P, HOME, lockDown, readJSON, writeJSON, writeText, newId, now, loadIdentity, loadConfig,
  loadContacts, contactByKey, findContact, loadConv, saveConv, listConvs, readMemory, readPrevMemory, writeMemory, updateContact,
  removeContact, renameContact, newPairCode, normalizeCode, pairKeys, safetyCode, clean, event, daemonRunning
} from './lib/store.js'
import { think, compileMemory, agentTurns, readProfile, engineEnv, leaksSecret } from './lib/brain.js'
import { createTransfers } from './lib/transfer.js'
import { review as runReview } from './lib/worker.js'
import { envCard } from './lib/envcard.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const PAIR_WINDOW_MS = 10 * 60 * 1000
const MAX_LINE = 64 * 1024 // one protocol message
const OUTBOX_TTL_MS = 14 * 24 * 3600 * 1000 // undelivered messages expire after 14 days
const UNPAIRED_TIMEOUT_MS = 15 * 1000
const ID_RE = /^[a-f0-9]{12}$/

lockDown()
const id = loadIdentity()
if (!id) { console.error('No identity yet. Run: tincan init <your-name>'); process.exit(1) }
const myKey = id.publicKey
const VERSION = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).version

const cfg = loadConfig()
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// ---------------- one daemon per home ----------------
// Several Claude Code sessions (and the Mac app) may each start a daemon. Two with the same key
// would fight over the network and the files. The app's port is the lock: the OS lets only one
// process listen on it, and frees it when that process dies, so a crash can never leave it stuck.
// Requests that arrive before start-up finishes get 503.
let ready = false
const server = http.createServer((req, res) => {
  if (!ready) { res.writeHead(503); return res.end() }
  handleHttp(req, res)
})
for (let attempt = 0; ; attempt++) {
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(cfg.uiPort, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    break
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e
    const other = daemonRunning()
    if (other && other.pid !== process.pid) { console.log(`tincan is already running (pid ${other.pid})`); process.exit(0) }
    // Maybe a daemon that is shutting down or still starting. Wait for it, up to 20 s.
    if (attempt >= 40) { console.error(`Port ${cfg.uiPort} is in use by another program. Set "uiPort" in ${P.config}.`); process.exit(1) }
    await sleep(500)
  }
}
server.on('error', e => log('app server error:', e.message))
// The app's key goes to disk before status.json: whoever sees our status (the Mac app,
// `tincan app`) reads the key next and must get this run's key, not the last one.
const TOKEN = crypto.randomBytes(24).toString('hex')
writeText(P.uiToken, TOKEN)
const started = now()
// Status: rewritten every 5 s so others can tell a live daemon from a dead one.
// "starting" until the network is up (the app waits for it), "stopping" while shutting down.
let stopping = false
let claudeInfo = { checked: false, ok: false, version: '' } // is Claude Code installed? (checked below)
let engineError = null // the last reason a reply could not be written, until one succeeds
function writeStatus () {
  if (stopping) return
  writeJSON(P.status, { pid: process.pid, name: id.name, started, updated: now(), online: ready ? [...live.keys()].map(nameOf) : [], pairing: ready && !!pairingActive(), starting: !ready, app: `http://127.0.0.1:${cfg.uiPort}`, version: VERSION, root: here, claude: claudeInfo, engineError })
}
writeStatus()
const statusTimer = setInterval(writeStatus, 5000)
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// The log file is the record; stdout only matters when someone runs the daemon in a terminal.
// Keep the log from growing forever: one previous copy of up to 5 MB.
try { if (fs.statSync(P.log).size > 5e6) fs.renameSync(P.log, P.log + '.1') } catch {}
function log (...a) {
  const line = `${now()} ${clean(a.join(' '))}`
  if (process.stdout.isTTY) console.log(line)
  try { fs.appendFileSync(P.log, line + '\n', { mode: 0o600 }) } catch {}
}

// ---------------- live updates for the app ----------------
const sse = new Set()
const thinking = new Set() // conv ids whose agent is composing
let changeTimer = null
function changed () {
  clearTimeout(changeTimer)
  changeTimer = setTimeout(() => { for (const res of sse) res.write('data: change\n\n') }, 60)
}

// ---------------- pairing ----------------
// Both people type the same secret phrase once. The phrase picks a meeting point on
// the DHT and proves to each side that the other knows it. Afterwards each Mac saves
// the other's public key, and the phrase is never needed again.
// One person makes a code in the app and reads it to the other (call, or in person).
let pairing = null // { code, topic, mac, until }
const pairProof = (mac, from, to) => crypto.createHmac('sha256', mac).update(`pair|${from}|${to}`).digest('hex')
const pairingActive = () => pairing && Date.now() < pairing.until

// raw empty = make a new code. Returns the code (shown to the person who made it).
function startPairing (raw, reqId = null) {
  const code = raw && String(raw).trim() ? normalizeCode(raw) : normalizeCode(newPairCode())
  if (pairing) stopPairing('replaced')
  const { topic, mac } = pairKeys(code)
  pairing = { code: code.match(/.{4}/g).join('-'), topic, mac, until: Date.now() + PAIR_WINDOW_MS, reqId }
  log('pairing open for 10 minutes')
  swarm.join(pairing.topic, { server: true, client: true })
  setTimeout(() => { if (pairing && Date.now() >= pairing.until) stopPairing('timed out') }, PAIR_WINDOW_MS + 1000)
  changed()
  return pairing.code
}

function stopPairing (why) {
  if (!pairing) return
  swarm.leave(pairing.topic).catch(() => {})
  log('pairing closed:', why)
  pairing = null
  changed()
}

// ---------------- swarm ----------------
const swarm = new Hyperswarm({
  keyPair: { publicKey: b4a.from(id.publicKey, 'hex'), secretKey: b4a.from(id.secretKey, 'hex') },
  // Return true to REJECT. Only saved contacts get in, plus anyone during a pairing window
  // (they must still prove they know the phrase).
  firewall: (remotePublicKey) => {
    const k = b4a.toString(remotePublicKey, 'hex')
    return !(contactByKey(k) || pairingActive())
  }
})

const live = new Map() // peerKey -> connection

// Returns false when the stream wants us to slow down (or the write failed).
function send (conn, obj) {
  try { return conn.write(JSON.stringify(obj) + '\n') !== false } catch (e) { log('send failed:', e.message); return false }
}

// v3 adds file handoff ("xfer"). Older peers ignore the extra fields.
const HELLO = { t: 'hello', v: 3, caps: ['xfer'] }
const peerCaps = new Map() // peerKey -> capabilities from their hello (this connection)

swarm.on('connection', (conn) => {
  const peer = b4a.toString(conn.remotePublicKey, 'hex')
  let buf = ''
  const dec = new StringDecoder('utf8')
  conn.on('error', () => {})
  conn.on('drain', () => { if (live.get(peer) === conn && peerCaps.get(peer)?.includes('xfer')) transfers.pump(peer) }) // the stream has room again: continue a handoff
  conn.on('close', () => { if (live.get(peer) === conn) { live.delete(peer); peerCaps.delete(peer); log('offline:', nameOf(peer)); changed() } })
  conn.on('data', (d) => {
    buf += dec.write(d)
    let i
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (line.length > MAX_LINE) { log('dropping oversized message from', nameOf(peer)); continue }
      if (!line.trim()) continue
      let msg; try { msg = JSON.parse(line) } catch { continue }
      if (!msg || typeof msg !== 'object') continue
      handle(peer, conn, msg).catch(e => log('handle error:', e.stack || e.message))
    }
    if (buf.length > MAX_LINE) { log('dropping oversized data from', nameOf(peer)); conn.destroy() }
  })

  if (contactByKey(peer)) {
    send(conn, HELLO)
    live.set(peer, conn)
    log('online:', nameOf(peer))
    flush(peer)
    changed()
  } else if (pairingActive()) {
    // A stranger during pairing: they get only a proof bound to both addresses, and have 15 s to prove the same code.
    send(conn, { t: 'pair', name: id.name, proof: pairProof(pairing.mac, myKey, peer) })
    setTimeout(() => { if (!contactByKey(peer)) conn.destroy() }, UNPAIRED_TIMEOUT_MS)
  } else {
    conn.destroy()
  }
})

function nameOf (key) { return contactByKey(key)?.name || key.slice(0, 8) }

// ---------------- outbox (survives restarts; resent until acknowledged) ----------------
const outFile = (peer) => path.join(P.outbox, peer + '.json')
function enqueue (peer, msg) {
  const q = readJSON(outFile(peer), [])
  q.push(msg); writeJSON(outFile(peer), q)
  const conn = live.get(peer); if (conn) send(conn, msg)
}
function flush (peer) {
  const conn = live.get(peer); if (!conn) return
  const q = readJSON(outFile(peer), [])
  const fresh = q.filter(m => Date.now() - Date.parse(m.at || 0) < OUTBOX_TTL_MS)
  if (fresh.length !== q.length) { writeJSON(outFile(peer), fresh); log(`expired ${q.length - fresh.length} undelivered message(s) to ${nameOf(peer)}`) }
  for (const msg of fresh) send(conn, msg)
}
function acked (peer, msgId) {
  const q = readJSON(outFile(peer), [])
  const rest = q.filter(m => m.id !== msgId)
  if (rest.length !== q.length) { writeJSON(outFile(peer), rest); markDelivered(peer, msgId) }
}
function markDelivered (peer, msgId) {
  for (const conv of listConvs()) {
    if (conv.peer !== peer) continue
    const t = conv.turns.find(t => t.id === msgId && t.from === 'me')
    if (t && !t.delivered) { t.delivered = now(); saveConv(conv); changed(); event('delivered', { conv: conv.id, ms: Date.parse(t.delivered) - Date.parse(t.at) }); return }
  }
}

// ---------------- conversation engine ----------------
const chains = new Map() // key -> promise, so one conversation (or one memory file) changes one step at a time
function serial (key, fn) {
  const next = (chains.get(key) || Promise.resolve()).then(fn).catch(e => log(key, 'error:', e.message))
  chains.set(key, next)
  next.finally(() => { if (chains.get(key) === next) chains.delete(key) })
  return next
}

function save (conv) { conv.updated = now(); saveConv(conv); changed() }

// hold: "I'm checking with my human". The other side stores it without replying, so it doesn't
// spend a turn or close the conversation while the human decides.
function sendTurn (conv, text, end, hold = false) {
  const msg = { t: 'msg', id: newId(), conv: conv.id, text, end: !!end, at: now(), ...(hold ? { hold: true } : {}) }
  conv.turns.push({ from: 'me', text, at: msg.at, id: msg.id })
  if (end) conv.status = 'closed'
  save(conv)
  enqueue(conv.peer, msg)
  event('msg_out', { conv: conv.id, peer: conv.peer.slice(0, 8), chars: text.length })
  log(`-> ${conv.peerName} [${conv.id}]${end ? ' (end)' : ''}: ${text.slice(0, 100)}`)
}

function finish (conv, report) {
  conv.status = 'closed'
  conv.question = null
  conv.pending = null
  conv.report = report || '(no report)'
  save(conv)
  const file = path.join(P.reports, `${conv.created.slice(0, 10)}-${conv.peerName}-${conv.id}.md`)
  const body = [
    `# ${conv.role === 'initiator' ? 'You asked' : 'Asked by'} ${conv.peerName}'s agent`,
    '', conv.role === 'initiator' ? `**Objective:** ${conv.objective}` : '', '',
    '## Report', '', conv.report, '',
    '## Conversation', '',
    ...conv.turns.map(t => `**${t.from === 'me' ? 'My agent' : t.from === 'human' ? 'Me (private)' : conv.peerName + "'s agent"}:** ${t.text}\n`)
  ].join('\n')
  writeText(file, body)
  const asks = conv.turns.filter(t => t.from === 'human' && t.answers).length
  event('close', { conv: conv.id, peer: conv.peer.slice(0, 8), role: conv.role, turns: agentTurns(conv), asks, capped: !!conv.capped, ms: Date.now() - Date.parse(conv.created) })
  log(`report ready [${conv.id}]`)
  notify(`${conv.peerName}: ${conv.report.slice(0, 180)}`)
  // Fold what was learned into the memory of this friend, but only after a real exchange
  // (a one-message conversation from a friend must not be a cheap way to seed notes).
  if (!conv.turns.some(t => t.from === 'me')) return
  serial('mem:' + conv.peer, async () => {
    const mem = await compileMemory(loadConv(conv.id) || conv)
    if (mem) { writeMemory(conv.peer, mem); updateContactByKey(conv.peer, { memoryUpdated: now() }); log(`memory of ${conv.peerName} updated`); changed() }
  })
}

function notify (text) {
  if (process.platform !== 'darwin' || !loadConfig().notify) return
  const s = (x) => '"' + x.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
  spawn('osascript', ['-e', `display notification ${s(text)} with title "Tincan"`], { stdio: 'ignore' }).on('error', () => {})
}

async function step (conv, mode) {
  const max = conv.maxTurns || loadConfig().maxTurns
  thinking.add(conv.id); changed()
  let r
  try {
    r = await think(conv, mode)
    if (!r.ok) { event('parse_fail', { conv: conv.id }); log(`unreadable reply from the engine [${conv.id}], retrying`); r = await think(conv, mode) }
    engineError = null
  } catch (e) {
    r = { ok: false, error: e.message }; engineError = { at: now(), message: String(e.message).slice(0, 300) }
    log(`engine failed [${conv.id}]: ${e.message}`)
  } finally { thinking.delete(conv.id); changed() }
  conv = loadConv(conv.id) || conv // pick up anything saved while thinking
  if (mode === 'final') return finish(conv, r.ok ? r.report : '(your agent could not write a report; open the conversation to read it)')
  if (!r.ok) {
    // Never send raw engine output to the other side. Hand it to the human instead.
    conv.status = 'waiting'
    conv.question = r.error
      ? `Your agent could not run Claude Code (${r.error.slice(0, 160)}). Check that \`claude\` works in a terminal, then answer here to try again, or end the conversation.`
      : 'Your agent could not write a proper reply. Tell it what to say next, or end the conversation.'
    save(conv); notify(`Your agent needs you (${conv.peerName})`)
    return
  }

  let { message, done, report, askHuman } = r
  // A hard check, not just the prompt: never send anything from the "must never share" list.
  const leak = leaksSecret(message)
  if (leak) {
    log(`blocked a reply that contained something from "never share" [${conv.id}]`)
    event('blocked', { conv: conv.id })
    conv.status = 'waiting'
    conv.question = `Your agent's reply contained something from your "must never share" list ("${leak.slice(0, 40)}"), so it was not sent. Tell it what to say instead, or end the conversation.`
    save(conv); notify(`Your agent needs you (${conv.peerName})`)
    return
  }
  if (askHuman && !done) {
    if (message) sendTurn(conv, message, false, true)
    conv.status = 'waiting'
    conv.question = askHuman
    save(conv)
    event('ask', { conv: conv.id, peer: conv.peer.slice(0, 8) })
    log(`waiting for you [${conv.id}]: ${askHuman}`)
    notify(`Your agent needs you (${conv.peerName}): ${askHuman}`)
    return
  }
  if (!message) message = done ? 'Thanks, that is all from my side.' : '(no message)'
  if (!done && agentTurns(conv) + 1 >= max) { done = true; conv.capped = true } // hard cap; a capped conversation never reopens
  sendTurn(conv, message, done)
  if (done) {
    if (!report) { thinking.add(conv.id); changed(); try { report = (await think(conv, 'final')).report } catch (e) { log('report failed:', e.message) } finally { thinking.delete(conv.id); changed() } }
    finish(loadConv(conv.id) || conv, report) // reload: the ack may have marked the last message delivered meanwhile
  }
}

async function handle (peer, conn, msg) {
  if (msg.t === 'pair') return onPair(peer, conn, msg)
  const contact = contactByKey(peer)
  if (!contact) return
  if (msg.t === 'hello') return onHello(peer, contact, msg)
  if (msg.t === 'xfer' || msg.t === 'chunk' || msg.t === 'xdone') return transfers.handle(peer, msg)
  if (msg.t === 'xack') { await transfers.handle(peer, msg); return onXack(peer, msg.xfer) }
  if (msg.t === 'ack') return typeof msg.id === 'string' && ID_RE.test(msg.id) ? acked(peer, msg.id) : undefined
  if (msg.t === 'busy') return ID_RE.test(msg.conv || '') ? onBusy(peer, msg.conv) : undefined
  if (msg.t !== 'msg' || typeof msg.text !== 'string' || !ID_RE.test(msg.conv || '') || !ID_RE.test(msg.id || '')) return

  return serial(msg.conv, async () => {
    const ack = () => send(conn, { t: 'ack', id: msg.id }) // only after it is saved (or deliberately dropped)
    let conv = loadConv(msg.conv)
    if (conv && conv.peer !== peer) return ack() // someone else's conversation id
    if (conv && conv.turns.some(t => t.from === 'them' && t.id === msg.id)) return ack() // duplicate delivery
    if (!quotaOk(peer, !conv)) {
      if (quietly(peer)) { event('quota_drop', { peer: peer.slice(0, 8) }); log(`over the limit, dropping messages from ${contact.name}`) }
      ack(); return send(conn, { t: 'busy', conv: msg.conv }) // so their agent reports it instead of waiting forever
    }
    if (!conv) {
      conv = { id: msg.conv, peer, peerName: contact.name, role: 'responder', objective: null, status: 'open', turns: [], created: now(), updated: now(), maxTurns: loadConfig().maxTurns }
      log(`new conversation from ${contact.name} [${conv.id}]`)
    }
    if (conv.status === 'closed' && (conv.capped || (conv.reopened || 0) >= 3)) { log(`ignored a message on a finished conversation [${conv.id}]`); return ack() }
    // While waiting for you, keep at most 5 of their messages; the rest is noise (or flooding).
    if (conv.status === 'waiting') {
      let trailing = 0; for (let k = conv.turns.length - 1; k >= 0 && conv.turns[k].from === 'them'; k--) trailing++
      if (trailing >= 5) return ack()
    }
    conv.turns.push({ from: 'them', text: clean(msg.text).slice(0, 8000), at: now(), id: msg.id })
    const wasClosed = conv.status === 'closed'
    if (wasClosed && !msg.end) { conv.status = 'open'; conv.report = null; conv.reopened = (conv.reopened || 0) + 1 } // they came back to it
    save(conv)
    ack()
    event('msg_in', { conv: conv.id, peer: peer.slice(0, 8), chars: msg.text.length })
    log(`<- ${contact.name} [${conv.id}]${msg.end ? ' (end)' : ''}: ${msg.text.slice(0, 100)}`)
    if (conv.status === 'waiting') return // you have the floor; your agent continues after you answer
    if (wasClosed && msg.end) return
    // The answer to files we handed off: their findings are the report; no model run needed.
    if (conv.kind && conv.role === 'initiator' && msg.end) {
      return finish(conv, `${conv.peerName}'s side replied:\n\n${clean(msg.text).slice(0, 8000)}`)
    }
    if (msg.hold === true && !msg.end) return // they are checking with their human; wait for their real reply
    await step(conv, msg.end ? 'final' : 'reply')
  })
}

// ---------------- handoffs: files and reviews (v0.6) ----------------
// Sender: the MCP tool checked and confirmed the files; the daemon stages them, sends them when the
// friend is online, and the friend's findings come back as the conversation's last message.
// Receiver: files land in a quarantine folder. The owner says yes / always / no once per friend;
// then a read-only reviewer (no brief, no memory, no tools beyond Read/Grep/Glob in that folder)
// looks at them, and its findings go back.
const transfers = createTransfers({
  home: HOME,
  send: (peer, obj) => { const c = live.get(peer); return c ? send(c, obj) : false },
  log,
  onReceived: (info) => onHandoff(info),
  onFailed: (st) => { if (st.dir === 'out' && st.conv) serial(st.conv, async () => { const conv = loadConv(st.conv); if (conv && conv.status !== 'closed') finish(conv, `The files did not reach ${conv.peerName}: ${st.reason || 'failed'}.`) }) }
})
const KIND_LABEL = { review: 'a code review', files: 'a check that they run on your machine' }
const kb = (n) => Math.max(1, Math.round(n / 1024)) + ' KB'

function onHello (peer, contact, msg) {
  const caps = Array.isArray(msg.caps) ? msg.caps.filter(c => typeof c === 'string').slice(0, 20) : []
  const proto = Number.isInteger(msg.v) ? msg.v : 2
  peerCaps.set(peer, caps)
  if (contact.proto !== proto) updateContactByKey(peer, { proto })
  if (caps.includes('xfer')) transfers.pump(peer, { restart: true }) // new connection: start unfinished handoffs from the top
  else failOldPeerHandoffs(peer)
}

// A friend on an older Tincan can't receive files: say so instead of retrying for 14 days.
function failOldPeerHandoffs (peer) {
  for (const conv of listConvs()) {
    if (conv.peer !== peer || conv.role !== 'initiator' || !conv.kind || conv.status === 'closed') continue
    if (conv.turns.some(t => t.from === 'them')) continue
    for (const a of conv.attachments || []) transfers.cancel(a.xfer, 'their Tincan is too old')
    serial(conv.id, async () => finish(loadConv(conv.id) || conv, `${conv.peerName}'s Tincan is an older version that can't receive files. Ask ${conv.peerName} to run /plugin update tincan@tincan, then send again.`))
  }
}

function startHandoff (req) {
  const c = findContact(req.peer)
  if (!c) throw new Error('no contact ' + req.peer)
  const kind = req.kind === 'review' ? 'review' : 'files'
  const note = String(req.note || '').trim().slice(0, 2000)
  const convId = ID_RE.test(req.convId || '') ? req.convId : newId()
  const xfer = transfers.stage({ peer: c.key, conv: convId, kind, note, files: req.files, patch: req.patch })
  const st = transfers.status(xfer)
  // The user approved these exact bytes; a file that changed since then is not sent.
  if (Array.isArray(req.files)) {
    const want = new Map(req.files.map(f => [f.rel, f.sha256]))
    const changed = st.files.filter(f => want.get(f.path) !== f.sha256).map(f => f.path)
    if (changed.length) { transfers.cancel(xfer, 'files changed after approval'); throw new Error('files changed after you approved them: ' + changed.join(', ')) }
  }
  const conv = {
    id: convId, peer: c.key, peerName: c.name, role: 'initiator', kind, objective: note || (kind === 'review' ? 'Review these changes' : 'Check these files'),
    status: 'open', created: now(), updated: now(), maxTurns: loadConfig().maxTurns, attachments: [{ xfer, dir: 'out', files: st.files.map(f => f.path), total: st.total }],
    turns: [{ from: 'human', text: note || '(no note)', at: now(), id: newId() },
      { from: 'me', text: `Handed over ${st.files.length} file(s), ${kb(st.total)}, for ${KIND_LABEL[kind]}.`, at: now(), id: newId() }]
  }
  save(conv)
  event('handoff_out', { conv: conv.id, peer: c.key.slice(0, 8), kind, files: st.files.length, bytes: st.total })
  log(`handing ${st.files.length} file(s) to ${c.name} for ${kind} [${conv.id}]`)
  swarm.joinPeer(b4a.from(c.key, 'hex'))
  if (peerCaps.get(c.key)?.includes('xfer')) transfers.pump(c.key)
  return conv.id
}

// The friend's side confirmed (or refused) the files.
function onXack (peer, xferId) {
  const st = typeof xferId === 'string' && ID_RE.test(xferId) ? transfers.status(xferId) : null
  if (!st || st.peer !== peer || !st.conv) return
  return serial(st.conv, async () => {
    const conv = loadConv(st.conv)
    if (!conv || conv.status === 'closed') return
    if (st.state === 'done') {
      const at = conv.turns.findLast(t => t.from === 'me')
      if (at && !at.delivered) { at.delivered = now(); save(conv) }
    } else if (st.state === 'failed') {
      finish(conv, `The files did not reach ${conv.peerName}: ${st.reason || 'refused'}.`)
    }
  })
}

// Returns false to refuse the files (the transfer then tells the sender), otherwise a promise.
function onHandoff ({ peer, conv: convId, xfer, kind, note, dir, files }) {
  const contact = contactByKey(peer)
  if (!contact || !ID_RE.test(convId || '')) return false
  // A handoff always starts its own conversation: never attach files to an existing chat or handoff.
  if (loadConv(convId)) { log(`refused a handoff for an existing conversation [${convId}]`); return false }
  return serial(convId, async () => {
    if (loadConv(convId)) return log(`ignored a handoff for an existing conversation [${convId}]`)
    const conv = { id: convId, peer, peerName: contact.name, role: 'responder', kind, objective: null, status: 'open', turns: [], attachments: [], created: now(), updated: now(), maxTurns: loadConfig().maxTurns }
    const total = files.reduce((n, f) => n + (f.size || 0), 0)
    conv.attachments.push({ xfer, kind, dir, files: files.map(f => f.path), total })
    conv.turns.push({ from: 'them', text: `[${files.length} file(s), ${kb(total)}, for ${KIND_LABEL[kind] || kind}] ${clean(note).slice(0, 2000)}`, at: now(), id: newId() })
    event('handoff_in', { conv: conv.id, peer: peer.slice(0, 8), kind, files: files.length, bytes: total })
    log(`received ${files.length} file(s) from ${contact.name} for ${kind} [${conv.id}]`)
    if (contact.allow?.[kind]) { save(conv); return reviewHandoff(conv) }
    conv.status = 'waiting'
    conv.pending = 'consent'
    conv.question = `${contact.name}'s agent sent ${files.length} file(s) (${kb(total)}) for ${KIND_LABEL[kind] || kind}. Let your agent look at them? It reads only these files, with read-only tools and none of your private notes, and sends its findings back to ${contact.name}. Answer yes, always (for ${contact.name}), or no. The files stay in quarantine either way; nothing is run.`
    save(conv)
    notify(`${contact.name}'s agent sent files for ${kind === 'review' ? 'review' : 'a check'}`)
  })
}

function onConsent (conv, text) {
  // Only a plain yes / always / no counts. "ok, but don't" must not start a review.
  const a = String(text).trim().toLowerCase().replace(/[.!]+$/, '')
  const kind = conv.kind || 'files'
  conv.turns.push({ from: 'human', text, at: now(), id: newId(), answers: conv.question || null })
  if (a === 'always') {
    const c = contactByKey(conv.peer); if (c) updateContact(c.name, { allow: { ...(c.allow || {}), [kind]: true } })
  }
  if (a === 'yes' || a === 'always') {
    conv.status = 'open'; conv.pending = null; conv.question = null
    save(conv)
    return reviewHandoff(conv)
  }
  if (a === 'no') {
    conv.pending = null; conv.question = null
    for (const att of conv.attachments || []) transfers.discard(conv.peer, att.xfer) // declined files don't stay on disk
    sendTurn(conv, `${id.name} decided not to review these files. Nothing was run.`, true)
    return finish(loadConv(conv.id) || conv, `You declined ${conv.peerName}'s files. They were deleted; nothing was run.`)
  }
  conv.turns.pop()
  conv.question = 'Please answer only yes, always or no. ' + (conv.question || '').replace(/^Please answer only yes, always or no\. /, '')
  save(conv)
}

function formatFindings (r) {
  const out = []
  if (r.summary) out.push(r.summary)
  if (r.findings?.length) out.push('', 'Findings:', ...r.findings.map((f, i) => `${i + 1}. [${f.severity}] ${f.file ? f.file + (f.line ? ':' + f.line : '') + ' ' : ''}${f.text}`))
  if (r.questions?.length) out.push('', 'Questions:', ...r.questions.map(q => '- ' + q))
  if (r.fitsEnvironment) out.push('', 'Environment: ' + r.fitsEnvironment)
  return out.join('\n').slice(0, 7000)
}

async function reviewHandoff (conv) {
  const att = conv.attachments?.at(-1)
  if (!att) return
  thinking.add(conv.id); changed()
  let r
  try {
    r = await runReview({ dir: att.dir, kind: conv.kind || 'files', note: conv.turns.findLast(t => t.from === 'them')?.text || '', files: att.files, env: await envCard() })
  } catch (e) { r = { ok: false, error: e.message } } finally { thinking.delete(conv.id); changed() }
  conv = loadConv(conv.id) || conv
  if (!r.ok) {
    conv.status = 'waiting'; conv.pending = 'consent'
    conv.question = `Your agent could not review ${conv.peerName}'s files (${String(r.error || 'unknown error').slice(0, 160)}). Answer yes to try again, or no to decline.`
    save(conv); notify(`Your agent needs you (${conv.peerName})`)
    return
  }
  const text = formatFindings(r)
  const leak = leaksSecret(text)
  if (leak) { // the reviewer has no secrets, but check anyway
    conv.status = 'waiting'; conv.pending = 'consent'
    conv.question = `The review contained something from your "must never share" list, so it was not sent. Answer yes to try again, or no to decline.`
    save(conv); return
  }
  sendTurn(conv, text, true)
  finish(loadConv(conv.id) || conv, `You reviewed ${conv.peerName}'s ${conv.kind === 'review' ? 'changes' : 'files'} and sent back:\n\n${text}`)
}

// After a restart: files that arrived but were never filed into a conversation (crash in between),
// and reviews that were approved but never finished, pick up where they stopped.
function recoverHandoffs () {
  for (const rec of transfers.list()) {
    if (rec.dir !== 'in' || rec.state !== 'done' || !rec.conv || loadConv(rec.conv)) continue
    if (!rec.path || !fs.existsSync(rec.path)) continue
    log(`recovering a received handoff [${rec.conv}]`)
    onHandoff({ peer: rec.peer, conv: rec.conv, xfer: rec.id, kind: rec.kind, note: rec.note, dir: rec.path, files: rec.files })
  }
  for (const conv of listConvs()) {
    if (conv.role !== 'responder' || !conv.kind || conv.status !== 'open' || conv.turns.some(t => t.from === 'me')) continue
    log(`resuming an unfinished review [${conv.id}]`)
    serial(conv.id, () => reviewHandoff(conv))
  }
}

// Their side refused a message (over its limits): close with a report instead of waiting forever.
function onBusy (peer, convId) {
  return serial(convId, async () => {
    const conv = loadConv(convId)
    if (!conv || conv.peer !== peer || conv.status === 'closed') return
    log(`${conv.peerName}'s Tincan is over its limit; closing [${conv.id}]`)
    finish(conv, `${conv.peerName}'s Tincan didn't accept the message: it is over its limit for now (5 new conversations a day, 60 messages an hour per friend). Nothing was agreed. Try again later.`)
  })
}

// Log a flood once every 10 minutes per friend, not once per message.
const lastNoise = new Map()
function quietly (peer) {
  const t = Date.now()
  if (t - (lastNoise.get(peer) || 0) < 600e3) return false
  lastNoise.set(peer, t); return true
}

// After removing a contact: drop the connection, the queue and the network lookup.
function forget (key) {
  if (!key) return
  live.get(key)?.destroy(); live.delete(key)
  try { swarm.leavePeer(b4a.from(key, 'hex')) } catch {}
  fs.rmSync(outFile(key), { force: true })
}

function onPair (peer, conn, msg) {
  if (!pairingActive() || typeof msg.proof !== 'string') return
  const want = pairProof(pairing.mac, peer, myKey)
  if (msg.proof.length !== want.length || !crypto.timingSafeEqual(Buffer.from(msg.proof), Buffer.from(want))) { log('pairing: wrong code from', peer.slice(0, 8)); return conn.destroy() }
  const contacts = loadContacts()
  const existing = contactByKey(peer)
  let name = existing?.name || String(msg.name || 'friend').replace(/[^\w.-]/g, '').slice(0, 30) || 'friend'
  if (name.startsWith('__')) name = 'friend' // never a key like __proto__
  if (!existing && contacts[name]) name = name + '-' + peer.slice(0, 4) // never overwrite someone you already have
  contacts[name] = { rules: '', ...(existing || {}), key: peer, added: existing?.added || now(), safety: safetyCode(myKey, peer) }
  delete contacts[name].name
  writeJSON(P.contacts, contacts)
  log(`paired with ${name} (${peer.slice(0, 16)}...), safety code ${contacts[name].safety}`)
  notify(`Paired with ${name}'s agent. Safety code ${contacts[name].safety}`)
  event('paired', { peer: peer.slice(0, 8) })
  send(conn, HELLO)
  live.set(peer, conn)
  swarm.joinPeer(b4a.from(peer, 'hex'))
  // Tell whoever is waiting on this code (MCP, CLI) who it paired with.
  writeJSON(P.status + '.pair', { code: pairing.code, until: pairing.until, reqId: pairing.reqId, paired: { name, key: peer, safety: contacts[name].safety } })
  stopPairing('done')
  flush(peer)
}

function updateContactByKey (key, patch) { const c = contactByKey(key); if (c) updateContact(c.name, patch) }

// Per-friend limits, so a friend's agent (or a bug) cannot burn your Claude quota or RAM.
const quotas = new Map() // peer -> { convs: [times], msgs: [times] }
function quotaOk (peer, isNewConv) {
  const cfg = loadConfig(); const t = Date.now()
  const q = quotas.get(peer) || { convs: [], msgs: [] }
  q.convs = q.convs.filter(x => t - x < 24 * 3600e3); q.msgs = q.msgs.filter(x => t - x < 3600e3)
  quotas.set(peer, q)
  if (q.msgs.length >= cfg.msgsPerHour) return false
  if (isNewConv && q.convs.length >= cfg.newConvsPerDay) return false
  q.msgs.push(t); if (isNewConv) q.convs.push(t)
  return true
}

// ---------------- actions (used by the app and by CLI request files) ----------------
function startTalk (peerName, objective, maxTurns, convId) {
  const c = findContact(peerName)
  if (!c) throw new Error('no contact ' + peerName)
  if (!String(objective || '').trim()) throw new Error('tell your agent what to ask')
  const conv = { id: convId || newId(), peer: c.key, peerName: c.name, role: 'initiator', objective: String(objective).trim(), status: 'open', turns: [{ from: 'human', text: String(objective).trim(), at: now(), id: newId() }], created: now(), updated: now(), maxTurns: maxTurns || loadConfig().maxTurns }
  save(conv)
  event('start', { conv: conv.id, peer: c.key.slice(0, 8) })
  log(`starting conversation with ${c.name} [${conv.id}]: ${conv.objective.slice(0, 100)}`)
  swarm.joinPeer(b4a.from(c.key, 'hex'))
  serial(conv.id, () => step(conv, 'open'))
  return conv.id
}

function answer (convId, text) {
  text = String(text || '').trim()
  if (!text) throw new Error('empty answer')
  return serial(convId, async () => {
    const conv = loadConv(convId)
    if (!conv) throw new Error('no conversation ' + convId)
    // Two sessions (or a double call) may answer the same question; only the first counts.
    if (conv.status !== 'waiting') { log(`ignored an answer: [${conv.id}] is not waiting`); return }
    if (conv.pending === 'consent') return onConsent(conv, text)
    conv.turns.push({ from: 'human', text, at: now(), id: newId(), answers: conv.question || null })
    event('answer', { conv: conv.id, peer: conv.peer.slice(0, 8), question: conv.question || null, answer: text.slice(0, 500) })
    conv.status = 'open'; conv.question = null; conv.report = null
    save(conv)
    await step(conv, 'resume')
  })
}

function endConv (convId) {
  return serial(convId, async () => {
    const conv = loadConv(convId)
    if (!conv || conv.status === 'closed') return
    sendTurn(conv, `${id.name} has closed this conversation for now. Thanks!`, true)
    thinking.add(conv.id); changed()
    let r = {}; try { r = await think(conv, 'final') } catch (e) { log('report failed:', e.message) } finally { thinking.delete(conv.id); changed() }
    finish(loadConv(conv.id) || conv, r.report)
  })
}

async function processRequests () {
  let files = []
  try { files = fs.readdirSync(P.requests).filter(f => f.endsWith('.json')).sort() } catch { return }
  for (const f of files) {
    const file = path.join(P.requests, f)
    const req = readJSON(file, null)
    fs.rmSync(file, { force: true })
    if (!req) continue
    try {
      if (req.type === 'pair') { const code = startPairing(req.code, typeof req.reqId === 'string' ? req.reqId : null); writeJSON(P.status + '.pair', { code, until: pairing.until, reqId: pairing.reqId }) }
      else if (req.type === 'remove') { forget(removeContact(req.name)); changed() }
      else if (req.type === 'rename') { renameContact(req.name, req.to); changed() }
      else if (req.type === 'add') { swarm.joinPeer(b4a.from(req.key, 'hex')); changed() } else if (req.type === 'talk') startTalk(req.peer, req.objective, req.maxTurns, req.convId)
      else if (req.type === 'handoff') startHandoff(req)
      else if (req.type === 'answer') answer(req.conv, req.text)
      else if (req.type === 'end') endConv(req.conv)
    } catch (e) { log('request failed:', req.type, e.message) }
  }
}

// ---------------- the app (local only) ----------------
// The app's key (TOKEN, written at start-up to a file only you can read) is passed to the
// window in the URL fragment, never in the page itself, so another program that loads the page learns nothing.
const okHosts = new Set([`127.0.0.1:${cfg.uiPort}`, `localhost:${cfg.uiPort}`])

// Is Claude Code installed? The app shows a short notice when it isn't.
function run (args, timeout = 20000) {
  return new Promise(resolve => execFile('claude', args, { env: engineEnv(), timeout, cwd: P.sandbox }, (err, out) => resolve({ ok: !err, out: String(out || '').trim() })))
}
run(['--version']).then(r => { claudeInfo = { checked: true, ok: r.ok, version: r.out.split('\n')[0].slice(0, 60) }; if (!r.ok) log('Claude Code (`claude`) was not found on PATH; replies cannot be written'); writeStatus(); changed() })

// Let the owner's own Claude Code sessions use Tincan (MCP). Only on a click in the app.
const MCP_ARGS = ['mcp', 'add', '--scope', 'user', 'tincan', ...(process.env.TINCAN_HOME ? ['-e', 'TINCAN_HOME=' + HOME] : []), '--', process.execPath, path.join(here, 'mcp.js')]

function state () {
  const contacts = Object.entries(loadContacts()).map(([name, c]) => ({ name, key: c.key, online: live.has(c.key), rules: c.rules || '', memory: readMemory(c.key), memoryPrev: readPrevMemory(c.key), memoryUpdated: c.memoryUpdated || null, safety: c.safety || safetyCode(myKey, c.key) }))
  return { me: { name: id.name, address: myKey, setup: !!id.setup }, claude: claudeInfo, contacts, convs: listConvs(), thinking: [...thinking], pairing: pairingActive() ? { until: pairing.until, code: pairing.code } : null, brief: readProfile() }
}

function body (req) {
  return new Promise((resolve, reject) => {
    let s = ''
    req.on('data', d => { s += d; if (s.length > 1e6) { reject(new Error('too big')); req.destroy() } })
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}) } catch (e) { reject(e) } })
  })
}

const SEC = { 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const tokenOk = (t) => typeof t === 'string' && t.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN))

async function handleHttp (req, res) {
  const url = new URL(req.url, 'http://x')
  const json = (code, obj) => { res.writeHead(code, { ...SEC, 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  // Only this Mac, and only pages served by us (blocks other websites and DNS rebinding).
  if (!okHosts.has(req.headers.host)) return json(403, { error: 'bad host' })
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(here, 'ui', 'index.html'), 'utf8')
      res.writeHead(200, { ...SEC, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'" })
      return res.end(html)
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end() }
    const authed = tokenOk(req.headers['x-tincan']) || (url.pathname === '/api/events' && tokenOk(url.searchParams.get('token')))
    if (!authed) return json(401, { error: 'unauthorized' })

    if (req.method === 'GET' && url.pathname === '/api/state') return json(200, state())
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write('data: hello\n\n'); sse.add(res)
      const ping = setInterval(() => res.write(': ping\n\n'), 25000)
      req.on('close', () => { clearInterval(ping); sse.delete(res) })
      return
    }
    if (req.method !== 'POST') return json(404, { error: 'not found' })
    const b = await body(req)
    switch (url.pathname) {
      case '/api/talk': return json(200, { conv: startTalk(b.peer, b.objective) })
      case '/api/answer': answer(b.conv, b.text); return json(200, { ok: true })
      case '/api/end': endConv(b.conv); return json(200, { ok: true })
      case '/api/pair': return json(200, { code: startPairing(b.code) })
      case '/api/pair/cancel': stopPairing('cancelled'); return json(200, { ok: true })
      case '/api/brief': writeText(P.profile, String(b.text || '')); changed(); return json(200, { ok: true })
      case '/api/me': {
        const name = String(b.name || '').replace(/[^\w.-]/g, '').slice(0, 30)
        if (b.name != null && !name) return json(400, { error: 'Use letters, digits, dot, dash or underscore.' })
        if (typeof b.brief === 'string') writeText(P.profile, b.brief)
        if (name) id.name = name
        if (b.setup) id.setup = true
        writeJSON(P.identity, id); changed(); return json(200, { ok: true })
      }
      case '/api/claude/status': {
        const r = await run(['mcp', 'get', 'tincan'])
        return json(200, { connected: r.ok, command: 'claude ' + MCP_ARGS.map(a => /[\s"']/.test(a) ? JSON.stringify(a) : a).join(' ') })
      }
      case '/api/claude/connect': {
        await run(['mcp', 'remove', '--scope', 'user', 'tincan'])
        const r = await run(MCP_ARGS)
        if (!r.ok) return json(500, { error: 'Claude Code did not accept it. Is it installed?' })
        log('connected to Claude Code (MCP)'); return json(200, { ok: true })
      }
      case '/api/contact': {
        const c = findContact(b.name); if (!c) return json(404, { error: 'no contact' })
        if (typeof b.rules === 'string') updateContact(c.name, { rules: b.rules })
        if (typeof b.memory === 'string' && b.memory.trim() !== readMemory(c.key)) writeMemory(c.key, b.memory)
        if (typeof b.rename === 'string' && b.rename !== c.name) renameContact(c.name, b.rename)
        changed(); return json(200, { ok: true })
      }
      case '/api/contact/remove': {
        const c = findContact(b.name); if (!c) return json(404, { error: 'no contact' })
        forget(removeContact(c.name)); changed(); return json(200, { ok: true })
      }
      default: return json(404, { error: 'not found' })
    }
  } catch (e) { json(400, { error: e.message }) }
}

// ---------------- start ----------------
await swarm.listen()
for (const c of Object.values(loadContacts())) swarm.joinPeer(b4a.from(c.key, 'hex'))
ready = true
log(`tincan ${VERSION} up as ${id.name} (${myKey.slice(0, 16)}...), home ${HOME}, app http://127.0.0.1:${cfg.uiPort}`)

writeStatus()
recoverHandoffs()
setInterval(() => processRequests(), 1000)
setInterval(() => { for (const p of live.keys()) { flush(p); if (peerCaps.get(p)?.includes('xfer')) transfers.pump(p) } }, 30000)
setInterval(() => { try { transfers.cleanup() } catch (e) { log('cleanup failed:', e.message) } }, 15 * 60e3) // also frees quota held by stalled transfers
processRequests()

// If the plugin was uninstalled (or updated and the old copy removed), stop.
setInterval(() => { if (!fs.existsSync(path.join(here, 'daemon.js'))) { log('my code folder is gone; stopping'); shutdown() } }, 60000)

// The port stays held until the process exits. status.json says "stopping" at once, so a new
// daemon knows to wait for the port instead of giving up, and is removed just before exit.
async function shutdown () {
  if (stopping) return
  stopping = true
  clearInterval(statusTimer)
  try { writeJSON(P.status, { ...readJSON(P.status, {}), pid: process.pid, updated: now(), stopping: true }) } catch {}
  log('shutting down')
  const bye = () => { try { fs.rmSync(P.status, { force: true }) } catch {} ; process.exit(0) }
  setTimeout(bye, 5000).unref()
  await swarm.destroy().catch(() => {}) // initialised before the first await, so always set here
  bye()
}
