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
  P, HOME, CLI, lockDown, readJSON, writeJSON, writeText, newId, now, loadIdentity, loadConfig,
  loadContacts, contactByKey, findContact, loadConv, saveConv, listConvs, listIndex, rebuildIndex, markTurnDelivered, readMemory, readPrevMemory, writeMemory, updateContact,
  removeContact, renameContact, nameTaken, newPairCode, normalizeCode, pairKeys, safetyCode, clean, event, daemonRunning, answerKey, markSeen
} from './lib/store.js'
import { think, compileMemory, agentTurns, recoverAction, roomForMessage, readProfile, engineEnv, neverShareValues, checkOutgoing, stopEngines } from './lib/brain.js'
import { createTransfers } from './lib/transfer.js'
import * as worker from './lib/worker.js'
import { envCard } from './lib/envcard.js'
import { validShares, badShareText, buildSnapshot, pruneSnapshots, revokeFor, removeShare, removeTmp, expandHome } from './lib/share.js'
import { writeLauncher } from './lib/runtime.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const PAIR_WINDOW_MS = 10 * 60 * 1000
// Joining a friend's code: they made it and are already listening, so it connects within seconds
// when the code is right. After this long, no one with that code is there: say so and close it.
// Tests only: TINCAN_JOIN_MS shortens it (it can never make it longer).
const JOIN_WINDOW_MS = Number(process.env.TINCAN_JOIN_MS) > 0 && Number(process.env.TINCAN_JOIN_MS) < 90000 ? Number(process.env.TINCAN_JOIN_MS) : 90 * 1000
const MAX_LINE = 64 * 1024 // one protocol message
const OUTBOX_TTL_MS = 14 * 24 * 3600 * 1000 // undelivered messages expire after 14 days
// Tests only: TINCAN_UNPAIRED_MS shortens the stranger timeout (it can never make it longer).
const UNPAIRED_TIMEOUT_MS = Number(process.env.TINCAN_UNPAIRED_MS) > 0 && Number(process.env.TINCAN_UNPAIRED_MS) < 15000 ? Number(process.env.TINCAN_UNPAIRED_MS) : 15 * 1000
const ID_RE = /^[a-f0-9]{12}$/
// Every id from the network (or a request file) must be a string: RegExp.test turns ['aaaaaaaaaaaa']
// into 'aaaaaaaaaaaa' and passes it, and an array id would dodge the duplicate check and the
// per-conversation queue, and get saved as a conversation id.
const isId = (x) => typeof x === 'string' && ID_RE.test(x)

lockDown()
const id = loadIdentity()
if (!id) { console.error('tincan: no identity yet. Run /tincan:setup in Claude Code first.'); process.exit(1) }
// The launcher and the `tincan` command for the user's terminal follow this version's code folder.
try { writeLauncher() } catch (e) { console.error('Could not write the tincan command:', e.message) }
const myKey = id.publicKey
const VERSION = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).version

const cfg = loadConfig()
if (!Number.isInteger(cfg.uiPort) || cfg.uiPort < 1024 || cfg.uiPort > 65535) { console.error(`tincan: "uiPort" in ${P.config} must be a whole number from 1024 to 65535.`); process.exit(1) }
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// ---------------- one daemon per home ----------------
// Several Claude Code sessions (and the Mac app) may each start a daemon. Two with the same key
// would fight over the network and the files. The app's port is the lock: the OS lets only one
// process listen on it, and frees it when that process dies, so a crash can never leave it stuck.
// Requests that arrive before start-up finishes get 503.
let ready = false
const server = http.createServer((req, res) => {
  if (!ready) { res.writeHead(503); return res.end() }
  handleHttp(req, res).catch(e => { log('app request failed:', e.message); try { res.writeHead(500); res.end() } catch {} })
})
for (let attempt = 0; ; attempt++) {
  try {
    await new Promise((resolve, reject) => {
      const onError = (e) => { server.off('listening', onListening); reject(e) }
      const onListening = () => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(cfg.uiPort, '127.0.0.1')
    })
    break
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e
    const other = daemonRunning()
    if (other && other.pid !== process.pid) { console.log(`tincan is already running (pid ${other.pid})`); process.exit(0) }
    // Maybe a daemon that is shutting down or still starting. Wait for it, up to 20 s.
    if (attempt === 0) console.error(`tincan: port ${cfg.uiPort} is in use; waiting up to 20 s for it to be free (if another program uses it, set "uiPort" in ${P.config})`)
    if (attempt >= 40) { console.error(`tincan: port ${cfg.uiPort} is in use by another program. Set "uiPort" in ${P.config}.`); process.exit(1) }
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
let sandboxInfo = null // { ok, reason } when the worker can tell whether its macOS sandbox works (see sandboxCheck)
function writeStatus () {
  if (stopping) return
  try { writeStatusFile() } catch (e) { log('could not write status:', e.message) }
}
function writeStatusFile () {
  writeJSON(P.status, { pid: process.pid, name: id.name, started, updated: now(), online: ready ? [...live.keys()].filter(isOnline).map(nameOf) : [], pairing: ready && !!pairingActive(), starting: !ready, app: `http://127.0.0.1:${cfg.uiPort}`, version: VERSION, root: here, claude: claudeInfo, engineError, sandbox: sandboxInfo, net: ready ? netState() : null })
}
// Can this machine be reached? Cheap getters on the DHT node. Never the IP address or port.
function netState () {
  const d = swarm.dht
  return { online: !!d.online, degraded: !!d.degraded, firewalled: !!d.firewalled, randomized: !!d.randomized }
}
writeStatus()
const statusTimer = setInterval(writeStatus, 5000)
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
// A bug or a full disk in one handler must not take the whole daemon down: log it and carry on.
process.on('uncaughtException', e => log('uncaught:', e?.stack || e))
process.on('unhandledRejection', e => log('unhandled:', e?.stack || e))

// The log file is the record; stdout only matters when someone runs the daemon in a terminal.
// Keep the log from growing forever: one previous copy of up to 5 MB.
// Checked at start, every 500 log lines and every 15 minutes, so a flood can't fill the disk.
const rotate = (file) => { try { if (fs.statSync(file).size > 5e6) fs.renameSync(file, file + '.1') } catch {} }
rotate(P.log); rotate(P.events)
let logLines = 0
function log (...a) {
  const line = `${now()} ${clean(a.join(' '))}`
  if (process.stdout.isTTY) console.log(line)
  if (++logLines % 500 === 0) rotate(P.log)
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

// Constant-time compare of two secrets. Both are hashed first, so the lengths always match:
// a wrong length or multibyte input is a plain "no", never an exception.
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest()
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(sha(a), sha(b))

// A short fingerprint of a code's DHT topic (public anyway), kept on the contact it paired with, so
// joining that code again says who it was instead of waiting for no one.
const codeTag = (topic) => crypto.createHash('sha256').update(topic).digest('hex').slice(0, 16)

// raw empty = make a new code. Returns the code (shown to the person who made it).
function startPairing (raw, reqId = null) {
  const joining = !!(raw && String(raw).trim())
  const code = joining ? normalizeCode(raw) : normalizeCode(newPairCode())
  const { topic, mac } = pairKeys(code)
  const used = joining && Object.entries(loadContacts()).find(([, c]) => c.pairCode === codeTag(topic))
  if (used) throw new Error(`already paired with ${used[0]} using this code. Nothing was changed. To pair again, one of you makes a new code`)
  if (pairing) stopPairing('replaced')
  const ms = joining ? JOIN_WINDOW_MS : PAIR_WINDOW_MS
  pairing = { code: code.match(/.{4}/g).join('-'), topic, mac, until: Date.now() + ms, reqId, joining }
  unban() // e.g. a friend removed earlier, who now pairs again
  log(joining ? `joining a pairing code for ${Math.round(ms / 1000)} seconds` : 'pairing open for 10 minutes')
  swarm.join(pairing.topic, { server: true, client: true })
  setTimeout(() => { if (pairing && Date.now() >= pairing.until) stopPairing('timed out') }, ms + 1000)
  changed()
  return pairing.code
}

// Hyperswarm remembers every key our firewall refused, and never asks the firewall about it again
// while this process runs. A pairing window, or a contact added by hand, gives it a fresh chance.
function unban (key = null) {
  for (const [k, info] of swarm.peers) if (info.banned && (!key || k === key)) info.ban(false)
}

function stopPairing (why) {
  if (!pairing) return
  swarm.leave(pairing.topic).catch(() => {})
  log('pairing closed:', why)
  // Whoever joined this code (MCP, CLI) learns that it failed, instead of "still trying".
  if (why === 'timed out' && pairing.joining) writeJSON(P.status + '.pair', { code: pairing.code, until: pairing.until, reqId: pairing.reqId, failed: `no one with that code answered within ${Math.round(JOIN_WINDOW_MS / 1000)} seconds, so nothing was paired and the code was closed. Check the code with your friend: it must be one their Tincan made in the last 10 minutes, and their Tincan must be running. Then join it again` })
  pairing = null
  changed()
}

// ---------------- swarm ----------------
const swarm = new Hyperswarm({
  // Tests only: TINCAN_BOOTSTRAP="host:port,..." points at a local test DHT instead of the public one.
  ...(process.env.TINCAN_BOOTSTRAP ? { bootstrap: process.env.TINCAN_BOOTSTRAP.split(',') } : {}),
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

// v3 adds file handoff ("xfer"); 0.7 adds questions about shared code ("ask") and the version.
// Older peers ignore the extra fields.
const HELLO = { t: 'hello', v: 3, caps: ['xfer', 'ask'], agent: 'tincan/' + VERSION }
const peerCaps = new Map() // peerKey -> capabilities from their hello (this connection)

swarm.on('connection', (conn) => {
  const peer = b4a.toString(conn.remotePublicKey, 'hex')
  let buf = ''
  const dec = new StringDecoder('utf8')
  conn.on('error', () => {})
  conn.on('drain', () => { if (live.get(peer) === conn && peerCaps.get(peer)?.includes('xfer')) transfers.pump(peer) }) // the stream has room again: continue a handoff
  conn.on('close', () => {
    if (!stopping && !helloed.has(conn) && contactByKey(peer)) { // (shutdown closes every connection)
      const n = (noHello.get(peer) || 0) + 1
      noHello.set(peer, n)
      if (n >= 3) markRefused(peer, 'it closed the connection 3 times in a row before saying hello')
    }
    if (live.get(peer) === conn) { live.delete(peer); peerCaps.delete(peer); updateContactByKey(peer, { lastSeen: now() }); log('offline:', nameOf(peer)); writeStatus(); changed() }
  })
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
    updateContactByKey(peer, { lastSeen: now() })
    log('online:', nameOf(peer))
    flush(peer)
    writeStatus()
    changed()
  } else if (pairingActive()) {
    // A stranger during pairing: they get only a proof bound to both addresses (as "p1", without our
    // name; see onPair), and have 15 s to prove the same code.
    send(conn, { t: 'pair', p1: pairProof(pairing.mac, myKey, peer) })
    setTimeout(() => {
      if (contactByKey(peer) || conn.destroyed) return
      log(saidHello.has(conn)
        ? `pairing: ${peer.slice(0, 8)} still has you as a contact but did not finish pairing. If their Tincan is older than 0.7.1, ask them to update it, or to remove you and pair again.`
        : `pairing: ${peer.slice(0, 8)} did not prove the code in time`)
      conn.destroy()
    }, UNPAIRED_TIMEOUT_MS)
  } else {
    conn.destroy()
  }
})

function nameOf (key) { return contactByKey(key)?.name || key.slice(0, 8) }

// Online means their Tincan said hello on this connection: a friend whose Tincan no longer has us
// (they removed us) never does, so it never shows as online.
const helloed = new WeakSet() // connections whose peer said hello
const isOnline = (key) => live.has(key) && helloed.has(live.get(key))

// What we can tell when a friend's Tincan turns ours away. Usually we can't: their firewall drops
// us without a word, which looks just like being offline. But when a contact asks us to pair (only
// a Tincan that doesn't have us does that), or closes 3 connections in a row before saying hello,
// they don't accept us any more. Marked on the contact (contacts, status) until they say hello again
// or we pair again; talk, ask and send refuse to start meanwhile.
const noHello = new Map() // contact key -> connections in a row that closed before their hello
function markRefused (peer, why) {
  const c = contactByKey(peer)
  if (!c || c.refused) return
  updateContact(c.name, { refused: now() })
  log(`${c.name}'s Tincan is not accepting this one (${why}); they may have removed you`)
  writeStatus(); changed()
}

// ---------------- outbox (survives restarts; resent until acknowledged) ----------------
const outFile = (peer) => path.join(P.outbox, peer + '.json')
function enqueue (peer, msg) {
  const q = readJSON(outFile(peer), [])
  q.push(msg); writeJSON(outFile(peer), q)
  const conn = live.get(peer); if (conn) send(conn, msg)
}
function flush (peer) {
  const conn = live.get(peer); if (!conn) return
  for (const msg of readJSON(outFile(peer), [])) if (Date.now() - Date.parse(msg.at || 0) < OUTBOX_TTL_MS) send(conn, msg)
}
// Every 30 s, online or not: messages a friend never took in 14 days are dropped, and their
// conversation closes with a report instead of staying open forever.
function expireOutbox () {
  let files
  try { files = fs.readdirSync(P.outbox).filter(f => /^[a-f0-9]{64}\.json$/.test(f)) } catch { return }
  for (const f of files) {
    const peer = f.slice(0, 64)
    const q = readJSON(outFile(peer), [])
    const old = q.filter(m => !(Date.now() - Date.parse(m.at || 0) < OUTBOX_TTL_MS))
    if (!old.length) continue
    writeJSON(outFile(peer), q.filter(m => !old.includes(m)))
    log(`expired ${old.length} undelivered message(s) to ${nameOf(peer)}`)
    for (const convId of new Set(old.map(m => m.conv).filter(c => isId(c)))) {
      serial(convId, async () => {
        const conv = loadConv(convId)
        if (conv && conv.peer === peer && conv.status !== 'closed') finish(conv, `Not delivered: ${conv.peerName} was not online for 14 days, so the message expired. Nothing was agreed.`)
      })
    }
  }
}
// Open conversations with no news for 14 days (delivered, never answered) close with a report.
function closeIdle () {
  for (const row of listIndex()) {
    if (row.status !== 'open' || Date.now() - Date.parse(row.updated || 0) < OUTBOX_TTL_MS) continue
    serial(row.id, async () => {
      const conv = loadConv(row.id)
      if (conv && conv.status === 'open' && !(Date.now() - Date.parse(conv.updated || 0) < OUTBOX_TTL_MS)) finish(conv, `Closed: no reply from ${conv.peerName} in 14 days. Nothing was agreed.`)
    })
  }
}
function acked (peer, msgId) {
  const q = readJSON(outFile(peer), [])
  const msg = q.find(m => m.id === msgId)
  if (!msg) return
  writeJSON(outFile(peer), q.filter(m => m.id !== msgId))
  markDelivered(peer, msg)
}
// In the conversation's queue, so it can't be overwritten by a step that is still running.
function markDelivered (peer, msg) {
  if (!isId(msg.conv)) return
  return serial(msg.conv, async () => {
    const t = markTurnDelivered(peer, msg)
    if (t) { changed(); event('delivered', { conv: msg.conv, ms: Date.parse(t.delivered) - Date.parse(t.at) }) }
  })
}

// ---------------- conversation engine ----------------
const chains = new Map() // key -> promise, so one conversation (or one memory file) changes one step at a time
function serial (key, fn) {
  const next = (chains.get(key) || Promise.resolve()).then(fn).catch(e => log(key, 'error:', e.message))
  chains.set(key, next)
  next.finally(() => { if (chains.get(key) === next) chains.delete(key) })
  return next
}

function save (conv) {
  conv.updated = now()
  // When it starts waiting on a new question, note when: an answer without a key (an older
  // Tincan's) that was made before then was for an earlier question (see answer).
  const k = answerKey(conv)
  if (k && conv.askedKey !== k) { conv.askedKey = k; conv.askedAt = conv.updated }
  saveConv(conv); changed()
}

// Every text that goes to a friend passes checkOutgoing (brain.js): anything that looks like a key
// or token, and anything from the brief's "must never share" list. It names the kind, never the value.
const WITHHELD = '(Tincan withheld this message because it looked like it contained something private.)'

// extra.hold: "I'm checking with my human". The other side stores it without replying, so it
// doesn't spend a turn or close the conversation while the human decides.
// extra.kind: 'ask' opens a question about their code; 'answer' / 'no-answer' replies to one.
function sendTurn (conv, text, end, extra = {}) {
  // Callers check what they send and handle a hit themselves; this is the last line of defence
  // (e.g. a fixed message that contains the owner's name, and the name is on the never-share list).
  const problem = checkOutgoing(text)
  if (problem) { log(`withheld a message that contained ${problem} [${conv.id}]`); event('blocked', { conv: conv.id }); text = WITHHELD }
  const msg = { t: 'msg', id: newId(), conv: conv.id, text, end: !!end, at: now(), ...extra }
  conv.turns.push({ from: 'me', text, at: msg.at, id: msg.id })
  if (end) conv.status = 'closed'
  save(conv)
  if (!contactByKey(conv.peer)) return log(`not sent: ${conv.peerName} is no longer a contact [${conv.id}]`) // removed meanwhile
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
  // Fold what was learned into the memory of this friend, but only after a real chat
  // (a one-message conversation from a friend must not be a cheap way to seed notes). Questions
  // and handoffs never update notes: no model run the owner didn't approve, and a friend's
  // question text never lands in them.
  if (conv.kind || !conv.turns.some(t => t.from === 'me') || !contactByKey(conv.peer)) return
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
  // A hard check, not just the prompt: never send anything from the "must never share" list,
  // or anything that looks like a key or token (the same patterns as files).
  const hit = checkOutgoing(message)
  if (hit) {
    log(`blocked a reply that contained ${hit} [${conv.id}]`)
    event('blocked', { conv: conv.id })
    conv.status = 'waiting'
    conv.question = `Your agent's reply contained ${hit}, so it was not sent. Tell it what to say instead, or end the conversation.`
    save(conv); notify(`Your agent needs you (${conv.peerName})`)
    return
  }
  if (askHuman && !done) {
    if (message) sendTurn(conv, message, false, { hold: true })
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

const MAX_QUEUED = 20
const queuedMsgs = new Map() // peer -> messages waiting in conversation queues

const pairAsked = new WeakSet() // connections whose pair request already marked the friend
async function handle (peer, conn, msg) {
  if (msg.t === 'pair') {
    // Once per connection: pair and hello in turns would otherwise rewrite contacts.json and the
    // log as fast as a friend can send.
    if (!pairingActive() && contactByKey(peer) && !pairAsked.has(conn)) { pairAsked.add(conn); markRefused(peer, 'it asked to pair again') }
    return onPair(peer, conn, msg)
  }
  const contact = contactByKey(peer)
  if (!contact) return msg.t === 'hello' ? onStrangerHello(peer, conn) : undefined
  if (msg.t === 'hello') {
    helloed.add(conn); noHello.delete(peer)
    if (live.get(peer) === conn) { writeStatus(); changed() }
    return onHello(peer, contact, msg)
  }
  if (msg.t === 'xfer' || msg.t === 'chunk' || msg.t === 'xdone') return transfers.handle(peer, msg)
  if (msg.t === 'xack') { await transfers.handle(peer, msg); return onXack(peer, msg.xfer) }
  if (msg.t === 'ack') return isId(msg.id) ? acked(peer, msg.id) : undefined
  if (msg.t === 'busy') return isId(msg.conv) ? onBusy(peer, msg.conv) : undefined
  if (msg.t !== 'msg' || typeof msg.text !== 'string' || !isId(msg.conv) || !isId(msg.id)) return
  // At most 20 of a friend's messages wait in conversation queues (e.g. behind a slow reply).
  // More are dropped unsaved and unacked; their outbox sends them again later.
  const waiting = queuedMsgs.get(peer) || 0
  if (waiting >= MAX_QUEUED) { if (quietly(peer)) log(`too many messages waiting from ${contact.name}; dropping some for now`); return }
  queuedMsgs.set(peer, waiting + 1)
  return serial(msg.conv, () => onMsg(peer, conn, contact, msg)).finally(() => {
    const n = (queuedMsgs.get(peer) || 1) - 1
    if (n > 0) queuedMsgs.set(peer, n); else queuedMsgs.delete(peer)
  })
}
async function onMsg (peer, conn, contact, msg) {
  const ack = () => send(conn, { t: 'ack', id: msg.id }) // only after it is saved (or deliberately dropped)
  let conv = loadConv(msg.conv)
  if (conv && conv.peer !== peer) return ack() // someone else's conversation id
  if (conv && conv.turns.some(t => t.from === 'them' && t.id === msg.id)) return ack() // duplicate delivery
  // A question about our code. Only a message that opens a new conversation can be one:
  // an existing chat can't be switched into an ask.
  const isAsk = !conv && msg.kind === 'ask'
  if (!quotaOk(peer, !conv, isAsk)) {
    if (quietly(peer)) { event('quota_drop', { peer: peer.slice(0, 8) }); log(`over the limit, dropping messages from ${contact.name}`) }
    ack(); return send(conn, { t: 'busy', conv: msg.conv }) // so their agent reports it instead of waiting forever
  }
  if (!conv) {
    conv = { id: msg.conv, peer, peerName: contact.name, role: 'responder', ...(isAsk ? { kind: 'ask' } : {}), objective: null, status: 'open', turns: [], created: now(), updated: now(), maxTurns: loadConfig().maxTurns }
    log(`new ${isAsk ? 'question' : 'conversation'} from ${contact.name} [${conv.id}]`)
  }
  // A finished handoff or ask never reopens (nothing would answer it).
  if (conv.status === 'closed' && (conv.capped || conv.kind || (conv.reopened || 0) >= 3)) { log(`ignored a message on a finished conversation [${conv.id}]`); return ack() }
  // In any state: at most 5 of their messages in a row (hold notes included), and at most twice
  // the turn cap in all. The rest is noise (or flooding).
  if (!roomForMessage(conv, conv.maxTurns || loadConfig().maxTurns)) { if (quietly(peer)) log(`ignoring extra messages from ${contact.name} [${conv.id}]`); return ack() }
  // end, hold and kind are kept so a restart knows what this message still needs (recoverAction).
  const replyKind = msg.kind === 'answer' || msg.kind === 'no-answer' ? { kind: msg.kind, ...(msg.noShares === true ? { noShares: true } : {}) } : {}
  conv.turns.push({ from: 'them', text: clean(msg.text).slice(0, isAsk ? 2000 : 8000), at: now(), id: msg.id, ...(msg.end ? { end: true } : {}), ...(msg.hold === true ? { hold: true } : {}), ...replyKind })
  const wasClosed = conv.status === 'closed'
  if (wasClosed && !msg.end) { conv.status = 'open'; conv.report = null; conv.reopened = (conv.reopened || 0) + 1 } // they came back to it
  save(conv)
  ack()
  event('msg_in', { conv: conv.id, peer: peer.slice(0, 8), chars: msg.text.length })
  log(`<- ${contact.name} [${conv.id}]${msg.end ? ' (end)' : ''}: ${msg.text.slice(0, 100)}`)
  // They ended a handoff or question that still waits for your yes: close it, nothing runs.
  if (msg.end && conv.role === 'responder' && conv.kind && conv.pending === 'consent') return withdrawn(conv)
  if (conv.status === 'waiting') return // you have the floor; your agent continues after you answer
  if (wasClosed && msg.end) return
  if (isAsk) return onAsk(conv, contact)
  // Handoffs and asks are answered by the worker, never by the replying agent.
  if (conv.kind && conv.role === 'responder') return
  if (conv.kind && onKindReply(conv, conv.turns.at(-1))) return
  if (msg.hold === true && !msg.end) return // they are checking with their human; wait for their real reply
  await step(conv, msg.end ? 'final' : 'reply')
}

function withdrawn (conv) {
  if (conv.kind === 'ask') return finish(conv, `${conv.peerName} withdrew this question before you answered. Nothing was read or sent.`)
  for (const att of conv.attachments || []) transfers.discard(conv.peer, att.xfer)
  return finish(conv, `${conv.peerName} withdrew these files before you answered. They were deleted; nothing was run.`)
}

// Their reply to our question or handoff (a saved turn). Returns true when it was handled here.
function onKindReply (conv, turn) {
  if (conv.kind === 'ask') return onAskReply(conv, turn) ?? true
  // The answer to files we handed off: their findings are the report; no model run needed.
  if (turn.end) { finish(conv, `${conv.peerName}'s side replied:\n\n${turn.text}`); return true }
  return false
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

// Caps and version are saved on the contact, so tools can tell what an offline friend supports.
function onHello (peer, contact, msg) {
  const caps = Array.isArray(msg.caps) ? msg.caps.filter(c => typeof c === 'string' && /^[\w-]{1,20}$/.test(c)).slice(0, 20) : []
  const proto = Number.isInteger(msg.v) ? msg.v : 2
  const agent = typeof msg.agent === 'string' && /^[\w./-]{1,40}$/.test(msg.agent) ? msg.agent : null
  peerCaps.set(peer, caps)
  const patch = {}
  if (contact.proto !== proto) patch.proto = proto
  if (JSON.stringify(contact.caps) !== JSON.stringify(caps)) patch.caps = caps
  if ((contact.agent || null) !== agent) patch.agent = agent
  if (contact.refused) { patch.refused = undefined; log(`${contact.name}'s Tincan accepts this one again`) } // JSON leaves undefined out
  if (Object.keys(patch).length) updateContactByKey(peer, patch)
  if (caps.includes('xfer')) transfers.pump(peer, { restart: true }) // new connection: start unfinished handoffs from the top
  else failOldPeerHandoffs(peer)
}

// A friend on an older Tincan can't receive files: say so instead of retrying for 14 days.
function failOldPeerHandoffs (peer) {
  for (const row of listIndex()) {
    if (row.peer !== peer || row.role !== 'initiator' || !row.kind || row.kind === 'ask' || row.status === 'closed') continue
    const conv = loadConv(row.id)
    if (!conv || conv.turns.some(t => t.from === 'them')) continue
    for (const a of conv.attachments || []) transfers.cancel(a.xfer, 'their Tincan is too old')
    serial(conv.id, async () => finish(loadConv(conv.id) || conv, `${conv.peerName}'s Tincan is an older version that can't receive files. Ask ${conv.peerName} to run /plugin update tincan@tincan, then send again.`))
  }
}

// The tools check this first (actions.js refusedError); this covers the app and a race.
function checkReachable (c) {
  if (c.refused) throw new Error(`${c.name}'s Tincan is not accepting yours (they may have removed you). To connect again, pair again`)
}

function startHandoff (req) {
  const c = findContact(req.peer)
  if (!c) throw new Error('no contact ' + req.peer)
  checkReachable(c)
  const kind = req.kind === 'review' ? 'review' : 'files'
  const note = String(req.note || '').trim().slice(0, 2000)
  // The note goes to the friend as it is (the handoff tool checks it too).
  const noteProblem = checkOutgoing(note)
  if (noteProblem) throw new Error(`the note contains ${noteProblem}`)
  // File names travel to the friend too (the send tool checks them as well). Never names the value.
  const names = Array.isArray(req.files) ? req.files.map(f => String(f?.rel ?? '')) : [String(req.patch?.name ?? '')]
  const nameProblem = names.map(n => checkOutgoing(n)).find(Boolean)
  if (nameProblem) throw new Error(`a file name contains ${nameProblem}`)
  const convId = isId(req.convId) ? req.convId : newId()
  // Saved before anything is staged (status 'staging'): if Tincan stops in between, the request
  // runs again at the next start, finds this conversation and is skipped instead of staging the
  // files twice (the friend would refuse the second copy). recoverHandoffs closes it.
  const conv = {
    id: convId, peer: c.key, peerName: c.name, role: 'initiator', kind, objective: note || (kind === 'review' ? 'Review these changes' : 'Check these files'),
    status: 'staging', created: now(), updated: now(), maxTurns: loadConfig().maxTurns, attachments: [],
    turns: [{ from: 'human', text: note || '(no note)', at: now(), id: newId() }]
  }
  save(conv)
  let xfer, st
  try {
    xfer = transfers.stage({ peer: c.key, conv: convId, kind, note, files: req.files, patch: req.patch })
    st = transfers.status(xfer)
    // The user approved these exact bytes; a file that changed since then is not sent.
    if (Array.isArray(req.files)) {
      const want = new Map(req.files.map(f => [f.rel, f.sha256]))
      const changed = st.files.filter(f => want.get(f.path) !== f.sha256).map(f => f.path)
      if (changed.length) { transfers.cancel(xfer, 'files changed after approval'); throw new Error('files changed after you approved them: ' + changed.join(', ')) }
    }
  } catch (e) {
    finish(conv, `Not started: ${String(e.message).slice(0, 300)}. Nothing was sent.`)
    throw e
  }
  conv.status = 'open'
  conv.attachments = [{ xfer, dir: 'out', files: st.files.map(f => f.path), total: st.total }]
  conv.turns.push({ from: 'me', text: `Handed over ${st.files.length} file(s), ${kb(st.total)}, for ${KIND_LABEL[kind]}.`, at: now(), id: newId() })
  save(conv)
  event('handoff_out', { conv: conv.id, peer: c.key.slice(0, 8), kind, files: st.files.length, bytes: st.total })
  log(`handing ${st.files.length} file(s) to ${c.name} for ${kind} [${conv.id}]`)
  swarm.joinPeer(b4a.from(c.key, 'hex'))
  if (peerCaps.get(c.key)?.includes('xfer')) transfers.pump(c.key)
  return conv.id
}

// The friend's side confirmed (or refused) the files.
function onXack (peer, xferId) {
  const st = isId(xferId) ? transfers.status(xferId) : null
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
  if (!contact || !isId(convId)) return false
  // A handoff always starts its own conversation: never attach files to an existing chat or handoff.
  if (loadConv(convId)) { log(`refused a handoff for an existing conversation [${convId}]`); return false }
  return serial(convId, async () => {
    // It may have been saved meanwhile (e.g. their closing message came first). The files were
    // already acked, so delete them: they belong to no conversation and would only use quota.
    if (loadConv(convId)) { transfers.discard(peer, xfer); return log(`deleted a handoff for an existing conversation [${convId}]`) }
    const conv = { id: convId, peer, peerName: contact.name, role: 'responder', kind, objective: null, status: 'open', turns: [], attachments: [], created: now(), updated: now(), maxTurns: loadConfig().maxTurns }
    const total = files.reduce((n, f) => n + (f.size || 0), 0)
    // The note is kept with the files: it is what the reviewer gets, not whatever they said last.
    conv.attachments.push({ xfer, kind, dir, files: files.map(f => f.path), total, note: clean(note).slice(0, 2000) })
    conv.turns.push({ from: 'them', text: `[${files.length} file(s), ${kb(total)}, for ${KIND_LABEL[kind] || kind}] ${clean(note).slice(0, 2000)}`, at: now(), id: newId() })
    event('handoff_in', { conv: conv.id, peer: peer.slice(0, 8), kind, files: files.length, bytes: total })
    log(`received ${files.length} file(s) from ${contact.name} for ${kind} [${conv.id}]`)
    return handoffConsent(conv, contact)
  })
}

// Review now if the owner said "always" for this kind; otherwise ask them yes / always / no.
function handoffConsent (conv, contact) {
  const att = conv.attachments?.at(-1) || { files: [], total: 0 }
  if (!filesHere(att)) return filesGone(conv) // e.g. after a restart: they were taken out meanwhile
  if (contact.allow?.[conv.kind]) { conv.status = 'open'; conv.consented = true; save(conv); return reviewHandoff(conv) }
  conv.status = 'waiting'
  conv.pending = 'consent'
  conv.question = `${contact.name}'s agent sent ${att.files.length} file(s) (${kb(att.total || 0)}) for ${KIND_LABEL[conv.kind] || conv.kind}. Let your agent look at them? It reads only these files, with read-only tools and none of your private notes, and sends its findings back to ${contact.name}. Answer yes, always (for ${contact.name}), or no. If you say no, the files are deleted; nothing is run.`
  save(conv)
  notify(`${contact.name}'s agent sent files for ${conv.kind === 'review' ? 'review' : 'a check'}`)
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
    // The only places a worker run is approved: here, and "always" (handoffConsent, onAsk).
    conv.status = 'open'; conv.pending = null; conv.question = null; conv.consented = true
    save(conv)
    return runWorkerFor(conv)
  }
  if (a === 'no') {
    conv.pending = null; conv.question = null
    if (kind === 'ask') {
      sendTurn(conv, `${id.name} decided not to answer this question.`, true, { kind: 'no-answer' })
      return finish(loadConv(conv.id) || conv, `You declined ${conv.peerName}'s question. Nothing was read or sent.`)
    }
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

// Are all of a handoff's files still in quarantine? The owner may have taken them out (accept)
// before answering, or the 14-day cleanup may have deleted them.
function filesHere (att) {
  return !!att?.dir && Array.isArray(att.files) && att.files.every(f => { try { return fs.lstatSync(path.join(att.dir, f)).isFile() } catch { return false } })
}

// Files gone before a review: close with a fixed message instead of reviewing an empty folder
// (which would tell the friend their files were missing). Files nobody answered for 14 days are
// deleted by the cleanup together with their transfer record: those were never taken.
function filesGone (conv) {
  const att = conv.attachments?.at(-1)
  const expired = !(Date.now() - Date.parse(conv.created) < OUTBOX_TTL_MS) && !(att?.xfer && transfers.status(att.xfer, conv.peer))
  if (expired) {
    sendTurn(conv, `${id.name} didn't get to these files within 14 days, so they expired and were deleted unread. Nothing was run.`, true)
    return finish(loadConv(conv.id) || conv, `${conv.peerName}'s files waited 14 days for your answer, so they expired and were deleted unread. Nothing was run. ${conv.peerName} was told.`)
  }
  sendTurn(conv, `${id.name} took the files without an agent review.`, true)
  return finish(loadConv(conv.id) || conv, `${conv.peerName}'s files are no longer in quarantine (moved or deleted), so your agent did not review them. ${conv.peerName} was told you took them without an agent review.`)
}

// At start and every 15 minutes (after the quarantine cleanup): a handoff still waiting for your
// yes whose files are gone closes, instead of waiting for an answer that can no longer do anything.
function closeGoneHandoffs () {
  for (const row of listIndex()) {
    if (row.status !== 'waiting' || row.role !== 'responder' || (row.kind !== 'files' && row.kind !== 'review')) continue
    serial(row.id, async () => {
      const conv = loadConv(row.id)
      if (conv?.status === 'waiting' && conv.pending === 'consent' && !filesHere(conv.attachments?.at(-1))) filesGone(conv)
    })
  }
}

async function reviewHandoff (conv) {
  const att = conv.attachments?.at(-1)
  if (!att) return
  if (!filesHere(att)) return filesGone(conv) // a reviewer never runs on what is left of them
  // The handoff's own note (the worker fences it as the friend's words). Conversations saved before
  // the note was kept with the files: the handoff turn, which is the friend's first message.
  const note = att.note ?? conv.turns.find(t => t.from === 'them')?.text ?? ''
  thinking.add(conv.id); changed()
  let r
  try {
    r = await worker.review({ dir: att.dir, kind: conv.kind || 'files', note, files: att.files, env: await envCard() })
  } catch (e) { r = { ok: false, error: e.message } } finally { thinking.delete(conv.id); changed() }
  conv = loadConv(conv.id) || conv
  if (conv.status === 'closed') return // e.g. the friend was removed while the reviewer ran
  if (!r.ok && r.retry === false) {
    // It would fail the same way again (e.g. the files include .claude/): finish instead of offering "try again".
    const why = String(r.error || 'unknown error').slice(0, 300)
    sendTurn(conv, `${id.name}'s agent couldn't review these files: ${why}`, true)
    return finish(loadConv(conv.id) || conv, `Your agent could not review ${conv.peerName}'s files: ${why} ${conv.peerName} was told. The files stay in quarantine; nothing was run.`)
  }
  if (!r.ok) {
    conv.status = 'waiting'; conv.pending = 'consent'
    conv.question = `Your agent could not review ${conv.peerName}'s files (${String(r.error || 'unknown error').slice(0, 160)}). Answer yes to try again, or no to decline.`
    save(conv); notify(`Your agent needs you (${conv.peerName})`)
    return
  }
  const text = formatFindings(r)
  const hit = checkOutgoing(text) // the reviewer has no secrets, but the files may hold keys: check anyway
  if (hit) {
    log(`blocked review findings that contained ${hit} [${conv.id}]`)
    event('blocked', { conv: conv.id })
    conv.status = 'waiting'; conv.pending = 'consent'
    conv.question = `The review contained ${hit}, so it was not sent. Answer yes to try again, or no to decline.`
    save(conv); notify(`Your agent needs you (${conv.peerName})`)
    return
  }
  sendTurn(conv, text, true)
  finish(loadConv(conv.id) || conv, `You reviewed ${conv.peerName}'s ${conv.kind === 'review' ? 'changes' : 'files'} and sent back:\n\n${text}`)
}

// After a restart: a handoff that stopped while its files were being staged (startHandoff). Its
// files were never checked against the approved hashes, so whatever was staged is cancelled, not
// sent. Runs before the network starts, so nothing staged can have gone out.
function recoverStaging () {
  for (const row of listIndex()) {
    if (row.status !== 'staging') continue
    const conv = loadConv(row.id)
    if (!conv || conv.status !== 'staging') continue
    for (const rec of transfers.list()) if (rec.dir === 'out' && rec.conv === conv.id) transfers.cancel(rec.id, 'Tincan stopped while preparing it')
    log(`closing a handoff that stopped while its files were being prepared [${conv.id}]`)
    finish(conv, `Not sent: Tincan stopped while preparing these files for ${conv.peerName}. Nothing was sent; send them again.`)
  }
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
  // Conversations that still owe a step (see recoverAction). Older than the outbox expiry: those
  // are closed by expireOutbox and closeIdle instead.
  for (const row of listIndex()) {
    if (row.status === 'waiting' || (row.status === 'closed' && row.reportKey) || Date.now() - Date.parse(row.updated || 0) > OUTBOX_TTL_MS) continue
    const conv = loadConv(row.id)
    const contact = conv && contactByKey(conv.peer)
    const act = recoverAction(conv, contact)
    if (!act) continue
    log(`resuming ${conv.kind || 'a conversation'} [${conv.id}] (${act})`)
    serial(conv.id, () => {
      if (act === 'worker') return runWorkerFor(conv)
      if (act === 'consent') return conv.kind === 'ask' ? onAsk(conv, contact) : handoffConsent(conv, contact)
      if (act === 'theirs') return onKindReply(conv, conv.turns.at(-1))
      if (act === 'report' && conv.kind) return finish(conv, `(Tincan stopped before this report was written.) The last message:\n\n${conv.turns.findLast(t => t.from !== 'human')?.text || '(none)'}`)
      return step(conv, act === 'report' ? 'final' : act)
    })
  }
}

// Who answers an approved handoff or question. Never without the owner's yes (or "always").
function runWorkerFor (conv) {
  if (!conv.consented) { log(`not running the worker without consent [${conv.id}]`); return }
  return conv.kind === 'ask' ? answerAsk(conv) : reviewHandoff(conv)
}

// ---------------- questions about shared code (v0.7) ----------------
// Asker: the question goes out as a msg with kind 'ask'; the answer comes back with end.
// Answerer: only from folders the owner listed for this friend in shares.json, after the owner
// said yes (or always) once. The worker reads a snapshot of committed files only.
function startAsk (req) {
  const c = findContact(req.peer)
  if (!c) throw new Error('no contact ' + req.peer)
  checkReachable(c)
  const question = String(req.question || '').trim().slice(0, 2000)
  if (!question) throw new Error('empty question')
  const problem = checkOutgoing(question) // the ask tool checks it too
  if (problem) throw new Error(`the question contains ${problem}`)
  const convId = isId(req.convId) && !loadConv(req.convId) ? req.convId : newId()
  const conv = { id: convId, peer: c.key, peerName: c.name, role: 'initiator', kind: 'ask', objective: question, status: 'open', turns: [{ from: 'human', text: question, at: now(), id: newId() }], created: now(), updated: now(), maxTurns: loadConfig().maxTurns }
  event('start', { conv: conv.id, peer: c.key.slice(0, 8), kind: 'ask' })
  log(`asking ${c.name}'s code [${conv.id}]: ${question.slice(0, 100)}`)
  swarm.joinPeer(b4a.from(c.key, 'hex'))
  sendTurn(conv, question, false, { kind: 'ask' })
  return conv.id
}

// Their answer (or an older Tincan's chat reply) is the report. No model run on this side.
function onAskReply (conv, msg) {
  if (msg.hold === true && !msg.end) return // they are asking their human first
  const label = msg.kind === 'answer' ? `${conv.peerName}'s code answered:`
    : msg.kind === 'no-answer' ? `${conv.peerName}'s side replied:`
      : `${conv.peerName}'s agent replied (from their brief, not their code):`
  // An older Tincan treats the question as a chat and doesn't end it: end it for them.
  if (!msg.end) sendTurn(conv, 'Thanks, that is all from my side.', true)
  return finish(loadConv(conv.id) || conv, `${label}\n\n${clean(msg.text).slice(0, 8000)}`)
}

const askedText = (conv) => conv.turns.find(t => t.from === 'them')?.text || ''
const folderNames = (folders) => folders.map(f => path.basename(expandHome(f))).join(', ')

// bad: shares.json entries for this friend that can't be shared (validShares), named by number.
function noShares (conv, bad = []) {
  sendTurn(conv, `${id.name} doesn't share code with you through Tincan. Ask in a normal conversation (talk) instead.`, true, { kind: 'no-answer', noShares: true })
  const why = bad.length ? `shares.json lists folders for ${conv.peerName}, but none can be shared: ${badShareText(bad)}` : `You share no folders with ${conv.peerName}`
  return finish(loadConv(conv.id) || conv, `${conv.peerName}'s agent asked about your code: "${askedText(conv).slice(0, 300)}". ${why}, so it got a polite no. To share: /tincan:share.`)
}

function onAsk (conv, contact) {
  const { folders, bad } = validShares(contact.name)
  event('ask_in', { conv: conv.id, peer: conv.peer.slice(0, 8), shared: folders.length })
  if (!folders.length) return noShares(conv, bad) // no model run
  if (contact.allow?.ask) { conv.status = 'open'; conv.consented = true; save(conv); return answerAsk(conv) }
  conv.status = 'waiting'
  conv.pending = 'consent'
  const f = 'QUESTION-' + crypto.randomBytes(4).toString('hex') // the question is the friend's words: fenced, in full
  conv.question = `${contact.name}'s agent asks about your code (their words, between the ${f} markers):\n<${f}>\n${askedText(conv)}\n</${f}>\nLet your agent answer from the folders you share with ${contact.name} (${folderNames(folders)})? It reads only committed files in those folders, with read-only tools and none of your private notes, and sends the answer to ${contact.name}. Answer yes, always (for ${contact.name}), or no.`
  save(conv)
  notify(`${contact.name}'s agent asks about your code`)
}

// One question per friend at a time: their snapshot is rebuilt or swapped only between answers.
function answerAsk (conv) { return serial('ask:' + conv.peer, () => runAsk(conv.id)) }

async function runAsk (convId) {
  let conv = loadConv(convId)
  if (!conv || conv.status !== 'open' || !conv.consented) return
  const contact = contactByKey(conv.peer)
  const { folders, bad } = contact ? validShares(contact.name) : { folders: [], bad: [] }
  if (!folders.length) return noShares(conv, bad) // the share was removed after they asked
  const q = askedText(conv)
  // Never retried in a loop: on any failure the friend hears "couldn't answer" once, and the
  // owner's report has the real reason.
  const cantAnswer = (why) => {
    log(`could not answer ${conv.peerName}'s question [${conv.id}]: ${why}`)
    sendTurn(conv, `${id.name}'s agent couldn't answer this one right now.`, true, { kind: 'no-answer' })
    return finish(loadConv(conv.id) || conv, `${conv.peerName}'s agent asked: "${q.slice(0, 300)}". Your agent could not answer: ${why}. ${conv.peerName} was told it couldn't answer right now.`)
  }
  const neverShare = neverShareValues()
  thinking.add(conv.id); changed()
  let snap, r
  try {
    snap = await buildSnapshot(conv.peer, folders, { neverShare })
    r = await worker.review({ dir: snap.dir, kind: 'ask', note: q, files: snap.list, env: null })
  } catch (e) { r = { ok: false, error: e.message } } finally { thinking.delete(conv.id); changed() }
  conv = loadConv(conv.id) || conv
  if (conv.status !== 'open') return // ended while the worker ran
  // The friend may have been removed, or the share or "always" revoked, while the worker ran.
  const still = contactByKey(conv.peer)
  if (!still) return finish(conv, `${conv.peerName} was removed while your agent was answering their question. Nothing was sent.`)
  if (!validShares(still.name).folders.length) return noShares(conv)
  if (!r.ok) return cantAnswer(String(r.error || 'unknown error').slice(0, 300))
  const text = worker.formatAnswer(r)
  // The snapshot was scanned, but check what actually leaves too. Name the kind of hit, never the value.
  const hit = checkOutgoing(text, neverShare)
  if (hit) return cantAnswer(`the answer contained ${hit}, so it was not sent`)
  conv.share = { folders: snap.folders, files: snap.files, skipped: snap.skipped }
  sendTurn(conv, text, true, { kind: 'answer' })
  finish(loadConv(conv.id) || conv, `${conv.peerName}'s agent asked: "${q}". Your agent answered from ${snap.folders.join(', ')} (${snap.files} files):\n\n${text}`)
}

// Undo "always" for a friend (one kind or all), and/or stop sharing folders with them. Narrowing only.
function revoke ({ name, what }) {
  const done = revokeFor(name, what)
  log(`revoked for ${name}: ${done.length ? done.join(', ') : 'nothing was allowed'}`)
}

// Every 15 minutes: hook state older than a week, and snapshots of friends who no longer have shares.
function cleanupLocal () {
  const weekAgo = Date.now() - 7 * 24 * 3600e3
  try {
    for (const f of fs.readdirSync(P.hooks)) {
      const file = path.join(P.hooks, f)
      if (fs.statSync(file).mtimeMs < weekAgo) fs.rmSync(file, { force: true })
    }
  } catch {}
  try { pruneSnapshots(Object.entries(loadContacts()).filter(([name]) => validShares(name).folders.length).map(([, c]) => c.key)) } catch (e) { log('snapshot cleanup failed:', e.message) }
}

// Their side refused a message (over its limits): close with a report instead of waiting forever.
function onBusy (peer, convId) {
  return serial(convId, async () => {
    const conv = loadConv(convId)
    if (!conv || conv.peer !== peer || conv.status === 'closed') return
    // "busy" answers a message we sent. Never let it close a conversation waiting for the owner
    // (consent, or our agent's ask_human question after a hold note), or one where we have said
    // nothing since their last message.
    if (conv.status === 'waiting' || conv.pending === 'consent' || conv.turns.findLast(t => t.from !== 'human')?.from !== 'me') return
    log(`${conv.peerName}'s Tincan is over its limit; closing [${conv.id}]`)
    finish(conv, conv.kind === 'ask'
      ? `${conv.peerName}'s Tincan didn't accept the question: it is over its limit for now (questions per day or messages per hour per friend). Try again later.`
      : `${conv.peerName}'s Tincan didn't accept the message: it is over its limit for now (5 new conversations a day, 60 messages an hour per friend). Nothing was agreed. Try again later.`)
  })
}

// Log a flood once every 10 minutes per friend, not once per message.
const lastNoise = new Map()
function quietly (peer) {
  const t = Date.now()
  if (t - (lastNoise.get(peer) || 0) < 600e3) return false
  lastNoise.set(peer, t); return true
}

// After removing a contact: drop the connection, the queue and the network lookup. Their
// conversations still going close with a report (nothing more is sent or received in them), files
// we were still sending them are cancelled, and files they sent that are still in quarantine go.
function forget (key, name) {
  if (!key) return
  live.get(key)?.destroy(); live.delete(key)
  try { swarm.leavePeer(b4a.from(key, 'hex')) } catch {}
  fs.rmSync(outFile(key), { force: true })
  fs.rmSync(path.join(P.snapshots, key.slice(0, 16)), { recursive: true, force: true })
  for (const row of listIndex()) {
    if (row.peer !== key || row.status === 'closed') continue
    serial(row.id, async () => {
      const conv = loadConv(row.id)
      if (!conv || conv.status === 'closed') return
      const files = conv.kind === 'files' || conv.kind === 'review' ? (conv.role === 'responder' ? ' Their files were deleted from quarantine.' : ' Files not yet delivered were not sent.') : ''
      log(`closing [${conv.id}]: ${name} was removed`)
      finish(conv, `Closed: you removed ${name} from your friends, so nothing more was sent or received.${files}`)
    })
  }
  // After the conversations are queued to close, so their reports say why (not "did not reach").
  for (const rec of transfers.list()) {
    if (rec.peer !== key) continue
    if (rec.dir === 'out') transfers.cancel(rec.id, 'you removed this friend')
    else transfers.discard(key, rec.id)
  }
}

// Pairing on the wire. Each side first sends { t:'pair', p1: proof }: a proof without a name.
// Once the other side's proof checks out (they know the code), we send { t:'pair', name, proof },
// and save them when their own named message arrives. So nobody learns our name without the code.
// Tincan 0.7.0 and older send the named message at once and ignore "p1"; they get our named
// message after their proof checks out, so they still save us under our name.
const namedTo = new WeakSet() // connections that have proven the code and been told our name

// One more case: we removed a friend who still has us. Their side treats us as a contact and only
// says hello, and 0.7.0 ignores "p1" (it waits for a message with "proof"), so both would wait until
// the timeout. A hello from a stranger during a pairing window means exactly that, so they get the
// same proof in the old form: { t:'pair', proof } with no name. It tells them nothing "p1" did not.
// They answer with their own proof (0.7.0 also sends its name), and only then (onPair) do we send
// ours. Without a pairing window a stranger never gets this far (the firewall).
const saidHello = new WeakSet() // stranger connections that said hello (for the timeout's log)
function onStrangerHello (peer, conn) {
  if (!pairingActive() || saidHello.has(conn)) return
  saidHello.add(conn)
  send(conn, { t: 'pair', proof: pairProof(pairing.mac, myKey, peer) })
}

function onPair (peer, conn, msg) {
  if (!pairingActive()) return
  const proof = typeof msg.proof === 'string' ? msg.proof : typeof msg.p1 === 'string' ? msg.p1 : null
  if (proof === null) return
  if (!sameSecret(proof, pairProof(pairing.mac, peer, myKey))) { log('pairing: wrong code from', peer.slice(0, 8)); return conn.destroy() }
  // Also when we still have them as a contact: they may have removed us and need our proof again.
  if (!namedTo.has(conn)) { namedTo.add(conn); send(conn, { t: 'pair', name: id.name, proof: pairProof(pairing.mac, myKey, peer) }) }
  if (typeof msg.proof !== 'string') return // their name comes in their next message
  const contacts = loadContacts()
  const existing = contactByKey(peer)
  let name = existing?.name || (typeof msg.name === 'string' ? msg.name : '').replace(/[^\w.-]/g, '').slice(0, 30) || 'friend'
  if (name.startsWith('__')) name = 'friend' // never a key like __proto__
  // Never overwrite someone you already have, and never a second "Bob" next to "bob".
  if (!existing && nameTaken(contacts, name)) { const base = name.slice(0, 24) + '-' + peer.slice(0, 4); name = base; for (let i = 2; nameTaken(contacts, name); i++) name = base + i }
  if (!existing) removeShare(name) // a new friend never inherits folders listed for an old contact of that name
  contacts[name] = { rules: '', ...(existing || {}), key: peer, added: existing?.added || now(), safety: safetyCode(myKey, peer), lastSeen: now(), pairCode: codeTag(pairing.topic) }
  delete contacts[name].name
  delete contacts[name].refused // paired again: they have us now
  writeJSON(P.contacts, contacts)
  log(`paired with ${name} (${peer.slice(0, 16)}...), safety code ${contacts[name].safety}`)
  notify(`Paired with ${name}'s agent. Safety code ${contacts[name].safety}`)
  event('paired', { peer: peer.slice(0, 8) })
  send(conn, HELLO)
  live.set(peer, conn)
  writeStatus()
  swarm.joinPeer(b4a.from(peer, 'hex'))
  // Tell whoever is waiting on this code (MCP, CLI) who it paired with.
  writeJSON(P.status + '.pair', { code: pairing.code, until: pairing.until, reqId: pairing.reqId, paired: { name, key: peer, safety: contacts[name].safety } })
  stopPairing('done')
  flush(peer)
}

function removeFriend (name) {
  const c = findContact(name)
  if (!c) throw new Error('no contact ' + name)
  forget(removeContact(c.name), c.name); removeShare(c.name); changed()
}

function updateContactByKey (key, patch) { const c = contactByKey(key); if (c) updateContact(c.name, patch) }

// Per-friend limits, so a friend's agent (or a bug) cannot burn your Claude quota or RAM.
// Questions about your code have their own daily limit, so they don't use up a friend's chats.
// Kept in quotas.json, so a restart doesn't reset them; only the last day's times are kept.
const DAY_MS = 24 * 3600e3
const times = (a, t, ms) => Array.isArray(a) ? a.filter(x => Number.isFinite(x) && x <= t && t - x < ms) : []
const pruneQuota = (q, t) => ({ convs: times(q?.convs, t, DAY_MS), asks: times(q?.asks, t, DAY_MS), msgs: times(q?.msgs, t, 3600e3) })
const quotas = new Map() // peer -> { convs: [times], asks: [times], msgs: [times] }
{
  const saved = readJSON(P.quotas, {})
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) for (const [k, q] of Object.entries(saved)) if (/^[a-f0-9]{64}$/.test(k)) quotas.set(k, pruneQuota(q, Date.now()))
}
function saveQuotas (t) {
  const out = {}
  for (const [k, q] of quotas) { const p = pruneQuota(q, t); if (p.convs.length || p.asks.length || p.msgs.length) out[k] = p }
  try { writeJSON(P.quotas, out) } catch (e) { log('could not save the limits:', e.message) }
}
function quotaOk (peer, isNewConv, isAsk = false) {
  const cfg = loadConfig(); const t = Date.now()
  const q = pruneQuota(quotas.get(peer), t)
  quotas.set(peer, q)
  const daily = isAsk ? q.asks : q.convs
  if (q.msgs.length >= cfg.msgsPerHour) return false
  if (isNewConv && daily.length >= (isAsk ? cfg.asksPerDay : cfg.newConvsPerDay)) return false
  q.msgs.push(t); if (isNewConv) daily.push(t)
  saveQuotas(t)
  return true
}

// ---------------- actions (used by the app and by CLI request files) ----------------
function startTalk (peerName, objective, maxTurns, convId) {
  const c = findContact(peerName)
  if (!c) throw new Error('no contact ' + peerName)
  checkReachable(c)
  if (!String(objective || '').trim()) throw new Error('tell your agent what to ask')
  const conv = { id: isId(convId) ? convId : newId(), peer: c.key, peerName: c.name, role: 'initiator', objective: String(objective).trim(), status: 'open', turns: [{ from: 'human', text: String(objective).trim(), at: now(), id: newId() }], created: now(), updated: now(), maxTurns: maxTurns || loadConfig().maxTurns }
  save(conv)
  event('start', { conv: conv.id, peer: c.key.slice(0, 8) })
  log(`starting conversation with ${c.name} [${conv.id}]: ${conv.objective.slice(0, 100)}`)
  swarm.joinPeer(b4a.from(c.key, 'hex'))
  serial(conv.id, () => step(conv, 'open'))
  return conv.id
}

// key: the answerKey (store.js) of the question the owner answered. An answer for any other
// question is ignored: a double call, two sessions answering at once, or a request file run again
// after a restart must never answer the next question. No key (an older Tincan's request): it is
// ignored if it was made (at) before the current question was asked.
// saved() runs once the answer is saved (or ignored): its request file can go then, before a reply
// that may take minutes, so a restart can't run it again.
function answer (convId, text, key = null, saved = () => {}, at = null) {
  text = String(text || '').trim()
  if (!text) throw new Error('empty answer')
  return serial(convId, async () => {
    const conv = loadConv(convId)
    if (!conv) { saved(); throw new Error('no conversation ' + convId) }
    const stale = key == null && typeof at === 'string' && typeof conv.askedAt === 'string' && at < conv.askedAt
    if (conv.status !== 'waiting' || stale || (key != null && key !== answerKey(conv))) { saved(); log(`ignored an answer: [${conv.id}] is not waiting for that question`); return }
    if (conv.pending === 'consent') { const next = onConsent(conv, text); saved(); return next } // its answer is saved before it returns
    conv.turns.push({ from: 'human', text, at: now(), id: newId(), answers: conv.question || null })
    event('answer', { conv: conv.id, peer: conv.peer.slice(0, 8), chars: text.length }) // counts only: the log keeps no words
    conv.status = 'open'; conv.question = null; conv.report = null
    save(conv)
    saved()
    await step(conv, 'resume')
  })
}

function endConv (convId) {
  return serial(convId, async () => {
    const conv = loadConv(convId)
    if (!conv || conv.status === 'closed') return
    if (conv.kind === 'ask') { // no replying agent involved: just close it
      sendTurn(conv, `${id.name} closed this question without an answer.`, true, conv.role === 'responder' ? { kind: 'no-answer' } : {})
      return finish(loadConv(conv.id) || conv, 'You closed this question without an answer.')
    }
    if (conv.kind) return endHandoff(conv)
    sendTurn(conv, `${id.name} has closed this conversation for now. Thanks!`, true)
    thinking.add(conv.id); changed()
    let r = {}; try { r = await think(conv, 'final') } catch (e) { log('report failed:', e.message) } finally { thinking.delete(conv.id); changed() }
    finish(loadConv(conv.id) || conv, r.report)
  })
}

// Ending a file handoff: stop what has not gone out, delete what was not reviewed, and close with a
// fixed report. No model run: a handoff never runs the replying agent.
function endHandoff (conv) {
  if (conv.role === 'initiator') {
    const recs = transfers.list().filter(r => r.dir === 'out' && r.conv === conv.id)
    // 'sent': every byte went out and only their answer is missing, so they may have the files.
    const reached = recs.some(r => r.state === 'done' || r.state === 'sent')
    for (const r of recs) transfers.cancel(r.id, 'you ended the handoff') // its onFailed then finds the conversation closed
    // Nothing reached them: they have no conversation to close, and a lone closing message would
    // start a new chat on their side. So nothing is sent at all.
    if (!reached) return finish(conv, `You cancelled this handoff before the files reached ${conv.peerName}. Nothing was sent.`)
    sendTurn(conv, `${id.name} withdrew these files. No review needed.`, true)
    return finish(loadConv(conv.id) || conv, `You closed this handoff before ${conv.peerName} replied. ${conv.peerName} may have the files already; their side was told they are withdrawn.`)
  }
  // Receiver: files never approved for a review are deleted; reviewed ones stay their 14 days.
  if (!conv.consented) for (const att of conv.attachments || []) transfers.discard(conv.peer, att.xfer)
  sendTurn(conv, `${id.name} closed this without an agent review. Nothing was run.`, true)
  return finish(loadConv(conv.id) || conv, conv.consented
    ? `You closed ${conv.peerName}'s handoff. Nothing more was sent.`
    : `You closed ${conv.peerName}'s handoff without a review. The files were deleted; nothing was run.`)
}

const runningReqs = new Set() // request files whose step (answer, end) is still queued or running
async function processRequests () {
  let files
  try { files = fs.readdirSync(P.requests).filter(f => f.endsWith('.json')).sort() } catch { return }
  for (const f of files) {
    if (runningReqs.has(f)) continue
    const file = path.join(P.requests, f)
    const req = readJSON(file, null)
    // Deleted only once handled: until its conversation is saved, `show` sees the request as queued,
    // and a crash in between leaves it to run at the next start. An answer or end may wait behind a
    // reply that takes minutes. An end's file goes after its step (run again after a restart, it
    // ignores a closed conversation); an answer's goes once the answer is saved, and an answer run
    // again only counts for the question it was given for (see answer).
    let running = null
    const drop = () => fs.rmSync(file, { force: true })
    try { if (req) running = runRequest(req, drop) } finally {
      if (running) { runningReqs.add(f); running.finally(() => { drop(); runningReqs.delete(f) }) } else drop()
    }
  }
}

// Returns the step's promise for answer and end (see processRequests), otherwise nothing.
// drop deletes the request file early (an answer, once it is saved).
function runRequest (req, drop = () => {}) {
  // Its conversation exists already: it ran before a crash, but the file was never deleted.
  if (['talk', 'handoff', 'ask'].includes(req.type) && isId(req.convId) && loadConv(req.convId)) return log(`skipped a request that already ran [${req.convId}]`)
  try {
    if (req.type === 'pair') {
      const reqId = typeof req.reqId === 'string' ? req.reqId : null
      let code
      try { code = startPairing(req.code, reqId) } catch (e) { writeJSON(P.status + '.pair', { reqId, failed: e.message }); throw e }
      writeJSON(P.status + '.pair', { code, until: pairing.until, reqId: pairing.reqId })
    }
    // The terminal that opened this pairing window was closed or stopped: close the window too.
    // Only that request's window: a newer one (the app, another session) stays open.
    else if (req.type === 'pair-cancel') { if (pairing && typeof req.reqId === 'string' && pairing.reqId === req.reqId) stopPairing('cancelled from the terminal') }
    else if (req.type === 'remove') removeFriend(req.name)
    else if (req.type === 'rename') { renameContact(req.name, req.to); changed() }
    else if (req.type === 'add') { unban(req.key); swarm.joinPeer(b4a.from(req.key, 'hex')); changed() } else if (req.type === 'talk') startTalk(req.peer, req.objective, req.maxTurns, req.convId)
    else if (req.type === 'handoff') startHandoff(req)
    else if (req.type === 'ask') startAsk(req)
    else if (req.type === 'revoke') { revoke(req); changed() }
    else if (req.type === 'answer') return answer(req.conv, req.text, typeof req.key === 'string' ? req.key : null, drop, req.at)
    else if (req.type === 'end') return endConv(req.conv)
  } catch (e) {
    log('request failed:', req.type, e.message)
    startFailed(req, e)
  }
}

// The tool already told the user "started as <id>": leave a closed conversation with the reason,
// so show and inbox explain it instead of waiting for a conversation that never existed.
function startFailed (req, e) {
  if (!['talk', 'handoff', 'ask'].includes(req.type) || !isId(req.convId) || loadConv(req.convId)) return
  const c = findContact(req.peer)
  const what = req.type === 'ask' ? String(req.question || '') : String(req.objective || req.note || '')
  try {
    finish({
      id: req.convId, peer: c?.key || '', peerName: c?.name || String(req.peer || '').replace(/[^\w.-]/g, '').slice(0, 30) || 'unknown', role: 'initiator',
      ...(req.type === 'talk' ? {} : { kind: req.type === 'ask' ? 'ask' : req.kind === 'review' ? 'review' : 'files' }),
      objective: what.slice(0, 2000) || null, status: 'closed', created: now(), updated: now(), turns: []
    }, `Not started: ${String(e.message).slice(0, 300)}. Nothing was sent.`)
  } catch (e2) { log('could not record the failed request:', e2.message) }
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

function state () {
  const contacts = Object.entries(loadContacts()).map(([name, c]) => ({ name, key: c.key, online: isOnline(c.key), refused: !!c.refused, rules: c.rules || '', memory: readMemory(c.key), memoryPrev: readPrevMemory(c.key), memoryUpdated: c.memoryUpdated || null, safety: c.safety || safetyCode(myKey, c.key) }))
  return { me: { name: id.name, address: myKey, setup: !!id.setup }, cli: CLI, claude: claudeInfo, contacts, convs: listConvs().map(c => c.status === 'waiting' ? { ...c, answerKey: answerKey(c) } : c), thinking: [...thinking], pairing: pairingActive() ? { until: pairing.until, code: pairing.code } : null, brief: readProfile(), sandbox: sandboxInfo }
}

// Can the worker box itself in on this Mac? If not, it refuses to review or answer, and the owner
// should see why. Checked at start and every 15 minutes.
async function sandboxCheck () {
  let st
  try { st = await worker.sandboxState() } catch (e) { st = { ok: false, reason: e.message } }
  const next = st && typeof st === 'object' ? { ok: st.ok !== false, reason: st.reason ? String(st.reason).slice(0, 300) : null } : null
  if (JSON.stringify(next) === JSON.stringify(sandboxInfo)) return
  sandboxInfo = next
  if (next && !next.ok) log(`reviews and questions about your code are off: ${next.reason || 'the sandbox does not work here'}`)
  writeStatus(); changed()
}

function body (req) {
  return new Promise((resolve, reject) => {
    // Bytes first, decoded once at the end: a character split across two chunks stays whole.
    const chunks = []; let size = 0
    req.on('data', d => { size += d.length; if (size > 1e6) { reject(new Error('too big')); req.destroy() } else chunks.push(d) })
    // Not JSON, or not an object: a plain "bad request", not the parser's message.
    req.on('end', () => {
      let v = {}
      try { const s = Buffer.concat(chunks).toString('utf8'); if (s) v = JSON.parse(s) } catch { v = null }
      if (v && typeof v === 'object' && !Array.isArray(v)) resolve(v); else reject(new Error('bad request'))
    })
  })
}

const SEC = { 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const tokenOk = (t) => sameSecret(t, TOKEN)

async function handleHttp (req, res) {
  const json = (code, obj) => { res.writeHead(code, { ...SEC, 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  // Only this Mac, and only pages served by us (blocks other websites and DNS rebinding).
  if (!okHosts.has(req.headers.host)) return json(403, { error: 'bad host' })
  try {
    const url = new URL(req.url, 'http://x') // throws on some paths, e.g. "//"
    // HEAD like GET (node sends no body for it).
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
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
      case '/api/answer': {
        const conv = isId(b.conv) ? loadConv(b.conv) : null
        if (!conv) return json(404, { error: 'No such conversation.' })
        if (conv.status === 'closed') return json(409, { error: 'This conversation has ended; there is nothing to answer.' })
        const key = answerKey(conv)
        if (!key || (b.key != null && b.key !== key)) return json(409, { error: 'This question was already answered, or it has changed. Nothing was sent.' })
        answer(conv.id, b.text, key); return json(200, { ok: true })
      }
      case '/api/end': {
        const conv = isId(b.conv) ? loadConv(b.conv) : null
        if (!conv) return json(404, { error: 'No such conversation.' })
        if (conv.status === 'closed') return json(409, { error: 'This conversation has already ended.' })
        endConv(conv.id); return json(200, { ok: true })
      }
      // The app showed these reports: they are read (like show in the plugin or the CLI).
      case '/api/seen': {
        for (const cid of (Array.isArray(b.convs) ? b.convs : []).slice(0, 500)) if (isId(cid)) markSeen(loadConv(cid))
        return json(200, { ok: true })
      }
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
      case '/api/contact': {
        const c = findContact(b.name); if (!c) return json(404, { error: 'no contact' })
        if (typeof b.rules === 'string') updateContact(c.name, { rules: b.rules })
        if (typeof b.memory === 'string' && b.memory.trim() !== readMemory(c.key)) writeMemory(c.key, b.memory)
        if (typeof b.rename === 'string' && b.rename !== c.name) renameContact(c.name, b.rename)
        changed(); return json(200, { ok: true })
      }
      case '/api/contact/remove': {
        const c = findContact(b.name); if (!c) return json(404, { error: 'no contact' })
        removeFriend(c.name); return json(200, { ok: true })
      }
      default: return json(404, { error: 'not found' })
    }
  } catch (e) { json(400, { error: e.message }) }
}

// ---------------- start ----------------
rebuildIndex() // the index follows the conversation files, even after a crash between the two writes
recoverStaging() // before the network: a half-staged handoff must not go out
await swarm.listen()
for (const c of Object.values(loadContacts())) swarm.joinPeer(b4a.from(c.key, 'hex'))
ready = true
log(`tincan ${VERSION} up as ${id.name} (${myKey.slice(0, 16)}...), home ${HOME}, app http://127.0.0.1:${cfg.uiPort}`)

writeStatus()
recoverHandoffs()
closeGoneHandoffs()
expireOutbox()
closeIdle()
removeTmp() // half-built snapshots from a run that stopped
cleanupLocal()
sandboxCheck().catch(e => log('sandbox check failed:', e.message))
// Timers never throw: a full disk or a bug in one round must not stop the daemon.
const every = (ms, fn) => setInterval(() => { try { fn() } catch (e) { log('timer failed:', e.message) } }, ms)
every(1000, () => processRequests().catch(e => log('requests failed:', e.message)))
every(30000, () => { expireOutbox(); for (const p of live.keys()) { flush(p); if (peerCaps.get(p)?.includes('xfer')) transfers.pump(p) } })
every(15 * 60e3, () => { try { transfers.cleanup() } catch (e) { log('cleanup failed:', e.message) } closeGoneHandoffs(); closeIdle(); cleanupLocal(); rotate(P.events); sandboxCheck().catch(e => log('sandbox check failed:', e.message)) }) // also frees quota held by stalled transfers
processRequests().catch(e => log('requests failed:', e.message))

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
  // Agent runs (replies, reviews, answers) stop with the daemon instead of running on, orphaned;
  // their steps run again at the next start.
  await Promise.all([stopEngines(), swarm.destroy().catch(() => {})]) // swarm: initialised before the first await, so always set here
  bye()
}
