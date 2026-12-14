// File handoffs between two agents, over the same one-JSON-object-per-line wire as messages.
// The daemon owns the network; this module owns the bytes on disk.
//
//   sender:   stage() copies files into staging/<id>/, pump() streams
//             { t:'xfer' } header, { t:'chunk' } pieces, { t:'xdone' }, then waits for { t:'xack' }.
//   receiver: handle() validates everything, writes chunks into incoming/<peer>-<id>/,
//             verifies sizes + sha256 on xdone, moves the folder to quarantine/<peer>/<id>/, acks.
//
// The other side controls every byte it sends us, so every field is checked, chunks must arrive
// in order (anything else is ignored and shows up as "incomplete"), nothing is ever buffered whole,
// disk use is capped per friend before anything is written, and a failure deletes the partial folder.
// No partial resume: at 5 MB a whole resend is cheap and much simpler to get right.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { readJSON, writeJSON, newId } from './store.js'
import { safeRelPath, hasGitData, LIMITS } from './scan.js'

export const CHUNK = 36 * 1024 // raw bytes per chunk; base64 is ~48 KB, under the 64 KB line limit
export const MAX_LINE = 64 * 1024
export const DEFAULT_QUOTA = { perDay: 5, bytes: 50 * 1024 * 1024 }
export const KINDS = ['review', 'files']
export const NOTE_MAX = 2000
const EXPIRE_MS = 14 * 24 * 3600 * 1000 // staging, incoming and finished records
const IDLE_MS = 60 * 60 * 1000 // an incoming transfer with no progress for an hour is dropped
const ACK_WAIT_MS = 2 * 60 * 1000 // xdone sent but no xack: resend the whole transfer on the next pump
const MAX_ATTEMPTS = 3 // resends after the receiver said ok:false (for reasons worth retrying)
const MAX_SENDS = 20 // total whole-transfer sends (reconnects included) before giving up
const DAY_MS = 24 * 3600 * 1000

const ID_RE = /^[a-f0-9]{12}$/
const SHA_RE = /^[a-f0-9]{64}$/
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const isId = (x) => typeof x === 'string' && ID_RE.test(x)
const isCount = (x) => Number.isSafeInteger(x) && x >= 0 // rejects floats, negatives, strings, NaN
const isPlain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)

// Fixed refusal reasons: never echo the peer's own strings back to it.
export const REASONS = {
  badHeader: 'bad header',
  badPath: 'bad path',
  tooBig: 'too big',
  tooMany: 'too many files',
  daily: 'daily limit reached',
  quota: 'quarantine quota exceeded',
  badChunk: 'bad chunk',
  incomplete: 'incomplete',
  checksum: 'checksum mismatch',
  unknown: 'unknown transfer',
  disk: 'write error',
  duplicate: 'already received',
  gitData: 'contains git repository data',
  refused: 'refused by the receiver'
}
// Worth a resend: the bytes went missing or got mangled, not a policy refusal.
const RETRYABLE = new Set([REASONS.incomplete, REASONS.checksum, REASONS.unknown, REASONS.disk])

// Case- and Unicode-folded key: macOS file systems treat "A.js"/"a.js" (and NFC/NFD forms) as the same file.
const foldKey = (p) => p.normalize('NFC').toLowerCase()

// Rejects duplicate paths and a file that is also another file's folder ("a" and "a/b").
export function checkNoCollisions (paths) {
  const files = new Set(paths.map(foldKey))
  if (files.size !== paths.length) throw new Error('duplicate path')
  for (const p of files) {
    const parts = p.split('/')
    for (let k = 1; k < parts.length; k++) if (files.has(parts.slice(0, k).join('/'))) throw new Error('path is both a file and a folder')
  }
}

function sha256File (file) {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const buf = Buffer.alloc(64 * 1024); let n
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  } finally { fs.closeSync(fd) }
  return h.digest('hex')
}

// Folder sizes for the quota. Only counts regular files; never follows links.
function duBytes (dir) {
  let total = 0
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    const f = path.join(dir, e.name)
    if (e.isDirectory()) total += duBytes(f)
    else if (e.isFile()) { try { total += fs.lstatSync(f).size } catch {} }
  }
  return total
}

const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true }) } catch {} }
const mkdir = (d) => fs.mkdirSync(d, { recursive: true, mode: 0o700 })

// Checks a header from the network. Returns a clean copy or throws with a REASONS value.
export function validateHeader (msg) {
  if (!isPlain(msg) || !isId(msg.id)) throw new Error(REASONS.badHeader)
  if (msg.conv != null && !isId(msg.conv)) throw new Error(REASONS.badHeader)
  if (typeof msg.kind !== 'string' || !KINDS.includes(msg.kind)) throw new Error(REASONS.badHeader)
  if (msg.note != null && (typeof msg.note !== 'string' || msg.note.length > NOTE_MAX)) throw new Error(REASONS.badHeader)
  if (!Array.isArray(msg.files) || msg.files.length === 0) throw new Error(REASONS.badHeader)
  if (msg.files.length > LIMITS.files) throw new Error(REASONS.tooMany)
  if (!isCount(msg.total) || msg.total > LIMITS.totalBytes) throw new Error(REASONS.tooBig)
  const files = []
  let sum = 0
  for (const f of msg.files) {
    if (!isPlain(f) || typeof f.path !== 'string' || !isCount(f.size) || typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256)) throw new Error(REASONS.badHeader)
    if (f.size > LIMITS.fileBytes) throw new Error(REASONS.tooBig)
    let rel; try { rel = safeRelPath(f.path) } catch { throw new Error(REASONS.badPath) }
    if (rel !== f.path) throw new Error(REASONS.badPath) // only already-normal paths: what we verify is what they named
    sum += f.size
    files.push({ path: rel, size: f.size, sha256: f.sha256 })
  }
  if (sum !== msg.total || sum > LIMITS.totalBytes) throw new Error(REASONS.tooBig)
  try { checkNoCollisions(files.map(f => f.path)) } catch { throw new Error(REASONS.badPath) }
  // A folder laid out like git's own data runs commands from its config when git is used in it.
  if (hasGitData(files.map(f => f.path))) throw new Error(REASONS.gitData)
  return { id: msg.id, conv: msg.conv ?? null, kind: msg.kind, note: msg.note ?? '', files, total: sum }
}

export function createTransfers ({ home, send, log = () => {}, onReceived = () => {}, onFailed = () => {}, quota = {}, clock = Date.now }) {
  if (!home || typeof send !== 'function') throw new Error('createTransfers needs home and send')
  const Q = { ...DEFAULT_QUOTA, ...quota }
  const D = {
    staging: path.join(home, 'staging'),
    incoming: path.join(home, 'incoming'),
    quarantine: path.join(home, 'quarantine'),
    xfers: path.join(home, 'xfers')
  }
  for (const d of Object.values(D)) mkdir(d)

  const peerShort = (peer) => {
    if (typeof peer !== 'string' || !/^[a-f0-9]{16,}$/.test(peer)) throw new Error('bad peer key')
    return peer.slice(0, 16)
  }
  const outFile = (id) => path.join(D.xfers, id + '.json')
  const inFile = (peer, id) => path.join(D.xfers, `in-${peerShort(peer)}-${id}.json`)
  const inDir = (peer, id) => path.join(D.incoming, `${peerShort(peer)}-${id}`)
  const quarDir = (peer, id) => path.join(D.quarantine, peerShort(peer), id)
  const iso = () => new Date(clock()).toISOString()
  const trySend = (peer, obj) => { try { return send(peer, obj) !== false } catch (e) { log('transfer send failed:', e.message); return false } }

  const cursors = new Map() // outgoing id -> { file, off, header, done, at }
  const incoming = new Map() // `${peerShort}:${id}` -> { peer, h, dir, file, off, created, at }
  const inKey = (peer, id) => peerShort(peer) + ':' + id

  // ------------------------------------------------------------------ sender
  function stage ({ peer, conv = null, kind, note = '', files, patch }) {
    peerShort(peer)
    if (conv != null && !isId(conv)) throw new Error('bad conversation id')
    if (!KINDS.includes(kind)) throw new Error('kind must be review or files')
    if (typeof note !== 'string' || note.length > NOTE_MAX) throw new Error(`note must be at most ${NOTE_MAX} characters`)
    const list = patch ? [{ rel: patch.name || 'changes.patch', text: patch.text }] : files
    if (!Array.isArray(list) || list.length === 0) throw new Error('nothing to send')
    if (list.length > LIMITS.files) throw new Error(`too many files (max ${LIMITS.files})`)
    const rels = list.map(f => safeRelPath(f.rel))
    checkNoCollisions(rels)

    const id = newId()
    const dir = path.join(D.staging, id)
    mkdir(dir)
    try {
      const out = []; let total = 0
      list.forEach((f, k) => {
        const dest = path.join(dir, rels[k])
        mkdir(path.dirname(dest))
        const r = f.text != null ? writeBytes(dest, Buffer.from(String(f.text), 'utf8')) : copyFile(f.abs, dest)
        total += r.size
        if (total > LIMITS.totalBytes) throw new Error(`total size over ${LIMITS.totalBytes} bytes`)
        out.push({ path: rels[k], size: r.size, sha256: r.sha256 })
      })
      const st = { id, dir: 'out', peer, conv, kind, note, files: out, total, state: 'queued', created: iso(), attempts: 0, sends: 0 }
      if (JSON.stringify(headerOf(st)).length > MAX_LINE - 1024) throw new Error('too many or too long file names for one handoff')
      writeJSON(outFile(id), st)
      log(`staged ${out.length} file(s), ${total} bytes [${id}]`)
      return id
    } catch (e) { rm(dir); throw e }
  }

  function writeBytes (dest, buf) {
    if (buf.length > LIMITS.fileBytes) throw new Error(`file over ${LIMITS.fileBytes} bytes`)
    fs.writeFileSync(dest, buf, { mode: 0o600, flag: 'wx' })
    return { size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') }
  }

  // Copies, sizes and hashes in one pass, refusing links and anything over the size limit.
  function copyFile (abs, dest) {
    if (typeof abs !== 'string' || !path.isAbsolute(abs)) throw new Error('file path must be absolute')
    const src = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      if (!fs.fstatSync(src).isFile()) throw new Error('not a regular file: ' + path.basename(abs))
      const dst = fs.openSync(dest, 'wx', 0o600)
      const h = crypto.createHash('sha256'); const buf = Buffer.alloc(64 * 1024); let n; let size = 0
      try {
        while ((n = fs.readSync(src, buf, 0, buf.length, null)) > 0) {
          size += n
          if (size > LIMITS.fileBytes) throw new Error(`file over ${LIMITS.fileBytes} bytes: ` + path.basename(abs))
          fs.writeSync(dst, buf, 0, n)
          h.update(buf.subarray(0, n))
        }
      } finally { fs.closeSync(dst) }
      return { size, sha256: h.digest('hex') }
    } finally { fs.closeSync(src) }
  }

  const headerOf = (st) => ({ t: 'xfer', id: st.id, conv: st.conv, kind: st.kind, note: st.note, files: st.files, total: st.total })
  const readOut = (id) => isId(id) ? readJSON(outFile(id), null) : null
  const saveOut = (st) => writeJSON(outFile(st.id), st)

  function fail (st, reason) {
    st.state = 'failed'; st.reason = reason; st.finished = iso()
    saveOut(st); cursors.delete(st.id); rm(path.join(D.staging, st.id))
    log(`handoff ${st.id} failed: ${reason}`)
    try { onFailed(st) } catch (e) { log('onFailed failed:', e.message) } // so the conversation can say so
  }

  function outgoingTo (peer) {
    const list = []
    for (const f of fs.readdirSync(D.xfers)) {
      if (!/^[a-f0-9]{12}\.json$/.test(f)) continue
      const st = readJSON(path.join(D.xfers, f), null)
      if (st && st.dir === 'out' && st.peer === peer && ['queued', 'sending', 'sent'].includes(st.state)) list.push(st)
    }
    return list.sort((a, b) => a.created.localeCompare(b.created))
  }

  // Sends what can be sent now. restart: true resends every unfinished transfer to this peer from the
  // header (call it when the peer (re)connects: anything written to a dead connection was lost).
  // When send returns false, the message is taken as buffered (like stream.write) and we stop until
  // the next pump (the daemon calls it on 'drain' and every 30 s).
  function pump (peer, { restart = false } = {}) {
    peerShort(peer)
    for (const st of outgoingTo(peer)) {
      let cur = cursors.get(st.id)
      if (restart || (cur?.done && clock() - cur.at > ACK_WAIT_MS)) cur = null
      if (cur?.done) continue // waiting for its xack
      if (!cur) {
        if (st.sends >= MAX_SENDS) { fail(st, 'no answer from their side'); continue }
        st.sends++; st.state = 'sending'; saveOut(st)
        cur = { header: false, file: 0, off: 0, done: false, at: clock() }
        cursors.set(st.id, cur)
      }
      if (!streamOut(st, cur)) return
    }
  }

  // Returns false when we must stop (backpressure, or the transfer changed under us).
  function streamOut (st, cur) {
    const live = () => cursors.get(st.id) === cur // an xack may arrive while we are inside send()
    if (!cur.header) {
      cur.header = true; cur.at = clock()
      if (!trySend(st.peer, headerOf(st))) return false
      if (!live()) return true
    }
    const buf = Buffer.alloc(CHUNK)
    while (cur.file < st.files.length) {
      const f = st.files[cur.file]
      if (cur.off >= f.size) { cur.file++; cur.off = 0; continue }
      let n
      try {
        const fd = fs.openSync(path.join(D.staging, st.id, f.path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        try { n = fs.readSync(fd, buf, 0, Math.min(CHUNK, f.size - cur.off), cur.off) } finally { fs.closeSync(fd) }
      } catch { fail(st, 'staged copy is missing'); return true }
      if (n <= 0) { fail(st, 'staged copy changed'); return true }
      const msg = { t: 'chunk', xfer: st.id, i: cur.file, off: cur.off, data: buf.subarray(0, n).toString('base64') }
      cur.off += n; cur.at = clock()
      if (!trySend(st.peer, msg)) return false
      if (!live()) return true
    }
    // Mark it sent before xdone goes out, so a synchronous xack cannot be overwritten afterwards.
    cur.done = true; cur.at = clock()
    st.state = 'sent'; saveOut(st)
    return trySend(st.peer, { t: 'xdone', xfer: st.id })
  }

  function onAck (peer, msg) {
    if (!isId(msg.xfer)) return
    const st = readOut(msg.xfer)
    if (!st || st.peer !== peer || !['queued', 'sending', 'sent'].includes(st.state)) return
    if (msg.ok === true) {
      st.state = 'done'; st.finished = iso(); delete st.reason
      saveOut(st); cursors.delete(st.id); rm(path.join(D.staging, st.id))
      log(`handoff ${st.id} delivered`)
      return
    }
    const reason = typeof msg.reason === 'string' ? msg.reason.replace(/[^\x20-\x7e]/g, '').slice(0, 200) : 'refused'
    st.attempts = (st.attempts || 0) + 1
    if (RETRYABLE.has(reason) && st.attempts < MAX_ATTEMPTS) {
      st.state = 'queued'; st.reason = reason; saveOut(st); cursors.delete(st.id) // next pump resends it whole
      log(`handoff ${st.id} will be resent: ${reason}`)
    } else fail(st, reason)
  }

  // ------------------------------------------------------------------ receiver
  const ack = (peer, id, ok, reason) => trySend(peer, ok ? { t: 'xack', xfer: id, ok: true } : { t: 'xack', xfer: id, ok: false, reason })
  const readDone = (peer, id) => { const r = readJSON(inFile(peer, id), null); return r?.state === 'done' ? r : null }
  // A record of a handoff refused after it arrived: its reason (always one of REASONS), else null.
  const readFailed = (peer, id) => { const r = readJSON(inFile(peer, id), null); return r?.state === 'failed' ? (Object.values(REASONS).includes(r.reason) ? r.reason : REASONS.refused) : null }

  function dropIncoming (key) {
    const cur = incoming.get(key)
    if (cur) { incoming.delete(key); rm(cur.dir) }
  }

  function refuse (peer, id, reason) {
    dropIncoming(inKey(peer, id))
    log(`refused a handoff from ${peerShort(peer).slice(0, 8)} [${id}]: ${reason}`)
    ack(peer, id, false, reason)
  }

  // Every finished record from this peer, received or refused after it arrived: each one is a file
  // in xfers/, so a refused one counts toward the daily cap too.
  function inRecords (peer) {
    const prefix = `in-${peerShort(peer)}-`; const out = []
    for (const f of fs.readdirSync(D.xfers)) {
      if (!f.startsWith(prefix) || !f.endsWith('.json')) continue
      const r = readJSON(path.join(D.xfers, f), null)
      if (r?.state === 'done' || r?.state === 'failed') out.push(r)
    }
    return out
  }

  // Throws with a REASONS value when this peer may not start another transfer of `total` bytes.
  function checkQuota (peer, id, total) {
    const short = peerShort(peer)
    const others = [...incoming.values()].filter(c => peerShort(c.peer) === short && c.h.id !== id)
    const today = inRecords(peer).filter(r => !(clock() - Date.parse(r.completed) >= DAY_MS)).length
    if (today + others.length >= Q.perDay) throw new Error(REASONS.daily)
    const used = duBytes(path.join(D.quarantine, short)) + others.reduce((s, c) => s + c.h.total, 0)
    if (used + total > Q.bytes) throw new Error(REASONS.quota)
  }

  function onHeader (peer, msg) {
    if (!isPlain(msg) || !isId(msg.id)) return // nothing we could even answer
    const id = msg.id; const key = inKey(peer, id)
    if (readDone(peer, id)) { dropIncoming(key); return ack(peer, id, true) } // already have it: same answer, no second onReceived
    const failed = readFailed(peer, id) // refused once: the same answer again, without taking the bytes or asking again
    if (failed) { dropIncoming(key); return ack(peer, id, false, failed) }
    dropIncoming(key) // a new header for an in-progress id restarts it
    let h
    try { h = validateHeader(msg); checkQuota(peer, id, h.total) } catch (e) { return refuse(peer, id, e.message) }
    const dir = inDir(peer, id)
    try {
      rm(dir); mkdir(dir)
      for (const f of h.files) {
        const dest = path.join(dir, f.path)
        if (!dest.startsWith(dir + path.sep)) throw new Error('escape') // safeRelPath already guarantees this
        mkdir(path.dirname(dest))
        fs.closeSync(fs.openSync(dest, 'wx', 0o600))
      }
    } catch (e) { rm(dir); log('handoff setup failed:', e.message); return ack(peer, id, false, REASONS.disk) }
    const cur = { peer, h, dir, file: 0, off: 0, created: clock(), at: clock() }
    skipEmpty(cur)
    incoming.set(key, cur)
  }

  const skipEmpty = (cur) => { while (cur.file < cur.h.files.length && cur.off >= cur.h.files[cur.file].size) { cur.file++; cur.off = 0 } }

  function onChunk (peer, msg) {
    if (!isId(msg.xfer)) return
    const key = inKey(peer, msg.xfer)
    const cur = incoming.get(key)
    if (!cur) return // unknown, refused or finished: ignore
    const { i, off, data } = msg
    if (!isCount(i) || !isCount(off) || typeof data !== 'string') return refuse(peer, msg.xfer, REASONS.badChunk)
    if (i >= cur.h.files.length || data.length === 0 || data.length > Math.ceil(CHUNK / 3) * 4 || data.length % 4 !== 0 || !B64_RE.test(data)) return refuse(peer, msg.xfer, REASONS.badChunk)
    const buf = Buffer.from(data, 'base64')
    if (buf.toString('base64') !== data || buf.length === 0 || buf.length > CHUNK) return refuse(peer, msg.xfer, REASONS.badChunk)
    if (off + buf.length > cur.h.files[i].size) return refuse(peer, msg.xfer, REASONS.badChunk)
    if (i !== cur.file || off !== cur.off) return // duplicate or out of order: ignored; a gap shows up as "incomplete"
    try {
      const fd = fs.openSync(path.join(cur.dir, cur.h.files[i].path), fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW)
      try { fs.writeSync(fd, buf, 0, buf.length, off) } finally { fs.closeSync(fd) }
    } catch (e) { log('handoff write failed:', e.message); return refuse(peer, msg.xfer, REASONS.disk) }
    cur.off += buf.length; cur.at = clock()
    skipEmpty(cur)
  }

  function onDone (peer, msg) {
    if (!isId(msg.xfer)) return
    const id = msg.xfer; const key = inKey(peer, id)
    const cur = incoming.get(key)
    if (!cur) return readDone(peer, id) ? ack(peer, id, true) : ack(peer, id, false, REASONS.unknown)
    if (cur.file < cur.h.files.length) return refuse(peer, id, REASONS.incomplete)
    for (const f of cur.h.files) {
      let ok = false
      try {
        const file = path.join(cur.dir, f.path)
        const s = fs.lstatSync(file)
        ok = s.isFile() && s.size === f.size && sha256File(file) === f.sha256
      } catch {}
      if (!ok) return refuse(peer, id, REASONS.checksum)
    }
    const dest = quarDir(peer, id)
    try {
      mkdir(path.dirname(dest))
      // Never replace files that were already received under this id: they may have been reviewed,
      // and new bytes under an old id would reach the owner unreviewed. A folder without a record
      // was never handed on (a crash between the move and the record): replace it with this copy.
      if (fs.existsSync(dest) && !fs.existsSync(inFile(peer, id))) { log(`replacing an unrecorded quarantine folder [${id}]`); rm(dest) }
      if (fs.existsSync(dest)) { incoming.delete(key); rm(cur.dir); return refuse(peer, id, REASONS.duplicate) }
      fs.renameSync(cur.dir, dest)
    } catch (e) { log('handoff move failed:', e.message); return refuse(peer, id, REASONS.disk) }
    incoming.delete(key)
    const rec = { id, dir: 'in', peer, conv: cur.h.conv, kind: cur.h.kind, note: cur.h.note, files: cur.h.files, total: cur.h.total, state: 'done', created: new Date(cur.created).toISOString(), completed: iso(), path: dest }
    writeJSON(inFile(peer, id), rec)
    log(`received ${rec.files.length} file(s) from ${peerShort(peer).slice(0, 8)} [${id}]`)
    let r
    try {
      r = onReceived({ peer, conv: rec.conv, xfer: id, kind: rec.kind, note: rec.note, dir: dest, files: rec.files })
      if (r && typeof r.catch === 'function') r.catch(e => log('onReceived failed:', e.message))
    } catch (e) { log('onReceived failed:', e.message) }
    // onReceived returns false to refuse (e.g. it reuses an existing conversation): say so, keep nothing.
    if (r === false) { rm(dest); rec.state = 'failed'; rec.reason = REASONS.refused; writeJSON(inFile(peer, id), rec); return ack(peer, id, false, REASONS.refused) }
    ack(peer, id, true)
  }

  // Synchronous on purpose: messages from one peer are processed strictly in arrival order.
  function handle (peer, msg) {
    if (!isPlain(msg)) return
    peerShort(peer)
    if (msg.t === 'xfer') return onHeader(peer, msg)
    if (msg.t === 'chunk') return onChunk(peer, msg)
    if (msg.t === 'xdone') return onDone(peer, msg)
    if (msg.t === 'xack') return onAck(peer, msg)
  }

  // ------------------------------------------------------------------ status + housekeeping
  // status(id) finds an outgoing transfer; status(id, peer) also finds one received from that peer.
  function status (id, peer) {
    if (!isId(id)) return null
    if (peer) {
      const cur = incoming.get(inKey(peer, id))
      if (cur) return { id, dir: 'in', peer, conv: cur.h.conv, kind: cur.h.kind, note: cur.h.note, files: cur.h.files, total: cur.h.total, state: 'receiving', received: receivedBytes(cur), created: new Date(cur.created).toISOString() }
      const done = readJSON(inFile(peer, id), null)
      if (done) return done
    }
    return readOut(id)
  }
  const receivedBytes = (cur) => cur.h.files.slice(0, cur.file).reduce((s, f) => s + f.size, 0) + cur.off

  // Every state record, newest first (outgoing and finished incoming).
  function list () {
    return fs.readdirSync(D.xfers).filter(f => /^(in-[a-f0-9]{16}-)?[a-f0-9]{12}\.json$/.test(f))
      .map(f => readJSON(path.join(D.xfers, f), null)).filter(Boolean)
      .sort((a, b) => String(b.created).localeCompare(String(a.created)))
  }

  // Expires staging, incoming and old records after 14 days; drops stalled incoming transfers.
  function cleanup () {
    const t = clock()
    const old = (iso) => !(t - Date.parse(iso) < EXPIRE_MS) // also true for a missing/garbled date
    for (const [key, cur] of incoming) if (t - cur.at > IDLE_MS) { incoming.delete(key); rm(cur.dir) }
    const live = new Set([...incoming.values()].map(c => c.dir))
    for (const name of fs.readdirSync(D.incoming)) { const d = path.join(D.incoming, name); if (!live.has(d)) rm(d) }
    for (const f of fs.readdirSync(D.xfers)) {
      const file = path.join(D.xfers, f)
      if (f.endsWith('.tmp')) { try { if (t - fs.statSync(file).mtimeMs > IDLE_MS) fs.rmSync(file) } catch {} continue }
      const st = readJSON(file, null)
      if (!st) continue
      const final = st.state === 'done' || st.state === 'failed'
      if (final && old(st.finished || st.completed || st.created)) {
        if (st.dir === 'in' && typeof st.path === 'string' && st.path.startsWith(D.quarantine + path.sep)) rm(st.path) // received files expire with their record
        try { fs.rmSync(file) } catch {}
        continue
      }
      if (!final && st.dir === 'out' && old(st.created)) fail(st, 'expired')
    }
    // Quarantine folders without a record (a crash between the move and the record) were never
    // handed on, would count against the friend's quota forever, and are removed.
    for (const short of fs.readdirSync(D.quarantine)) {
      if (!/^[a-f0-9]{16}$/.test(short)) continue
      let ids; try { ids = fs.readdirSync(path.join(D.quarantine, short)) } catch { continue }
      for (const id of ids) if (isId(id) && !fs.existsSync(path.join(D.xfers, `in-${short}-${id}.json`))) rm(path.join(D.quarantine, short, id))
    }
    for (const name of fs.readdirSync(D.staging)) {
      const st = readOut(name)
      if (!st || !['queued', 'sending', 'sent'].includes(st.state)) rm(path.join(D.staging, name))
    }
  }

  // Stop an outgoing handoff (e.g. the friend's Tincan is too old, or the files changed).
  function cancel (id, reason = 'cancelled') {
    const st = readOut(id)
    if (st && st.state !== 'done' && st.state !== 'failed') fail(st, reason)
  }

  // Delete received files (the owner declined them). The record stays, so a resend is refused.
  function discard (peer, id) {
    if (!isId(id)) return
    rm(quarDir(peer, id))
  }

  cleanup() // also clears partial incoming folders left by a previous run (no resume: the sender resends)
  return { stage, pump, handle, status, list, cleanup, cancel, discard }
}
