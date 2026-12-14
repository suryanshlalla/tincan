// Everything Tincan keeps lives in one folder: ~/.tincan (or $TINCAN_HOME).
// Only the daemon writes conversations and the outbox; the CLI and the MCP plugin
// drop "request" files that the daemon picks up. One writer means no races.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

// Absolute: the `tincan` script bakes it in, and is run from any folder.
export const HOME = process.env.TINCAN_HOME ? path.resolve(process.env.TINCAN_HOME) : path.join(os.homedir(), '.tincan')

// The `tincan` command for the user's own terminal: a small script kept in Tincan's folder
// (lib/runtime.js writes it), since the plugin's own copy is only on Claude Code's PATH. Messages
// that ask the user to run a command name it like this, with ~ for the home folder.
export const CLI_PATH = path.join(HOME, 'bin', 'tincan')
export function shownPath (p, home = os.homedir()) {
  const t = p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p
  return /^[\w~./-]+$/.test(t) ? t : "'" + p.replace(/'/g, "'\\''") + "'"
}
export const CLI = shownPath(CLI_PATH)

export const P = {
  identity: path.join(HOME, 'identity.json'),
  config: path.join(HOME, 'config.json'),
  contacts: path.join(HOME, 'contacts.json'),
  profile: path.join(HOME, 'profile.md'),
  status: path.join(HOME, 'status.json'),
  log: path.join(HOME, 'tincan.log'),
  convs: path.join(HOME, 'convs'),
  outbox: path.join(HOME, 'outbox'),
  requests: path.join(HOME, 'requests'),
  reports: path.join(HOME, 'reports'),
  memory: path.join(HOME, 'memory'),
  sandbox: path.join(HOME, 'sandbox'),
  uiToken: path.join(HOME, 'ui-token'),
  events: path.join(HOME, 'events.jsonl'),
  seen: path.join(HOME, 'seen.json'),
  quotas: path.join(HOME, 'quotas.json'), // per-friend limits used today (daemon-written)
  index: path.join(HOME, 'index.json'), // one small row per conversation (daemon-written)
  shares: path.join(HOME, 'shares.json'), // folders shared with each friend (user-edited)
  snapshots: path.join(HOME, 'shares'), // committed-file snapshots of those folders, per friend
  hooks: path.join(HOME, 'hooks'), // what the prompt hook last told each session
  trustSeen: path.join(HOME, 'trust-seen.json') // friends, "always" and shares the user was last told about
}

// Everything here is private to this macOS user: folders 0700, files 0600, re-applied on every start.
export function ensureDirs () {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  for (const d of [P.convs, P.outbox, P.requests, P.reports, P.memory, P.sandbox]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
}

// Only what Tincan itself keeps there: if TINCAN_HOME points at a folder with other things in
// it (say, by mistake, your home folder), those are left exactly as they are.
const OWN_DIRS = new Set(['convs', 'outbox', 'requests', 'reports', 'memory', 'sandbox', 'shares', 'hooks', 'bin', 'quarantine', 'staging', 'incoming', 'xfers', 'review'])
const OWN_FILE = /^(identity\.json|config\.json|contacts\.json|shares\.json|profile\.md|status\.json(\.pair)?|ui-token|seen\.json|quotas\.json|trust-seen\.json|index\.json|agent\.out|tincan\.log(\.1)?|events\.jsonl(\.1)?)$/
// A TINCAN_HOME that is the home folder itself or a folder above it (a typo, an empty variable
// joined to a path) holds the user's own files: folders named bin/ or shares/ there are not
// Tincan's, so nothing is changed at all.
export function unsafeHome (home = HOME, userHome = os.homedir()) {
  const real = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
  const h = real(home); const u = real(userHome)
  const r = path.relative(h, u)
  return h === path.parse(h).root || r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
}
export function lockDown () {
  ensureDirs()
  if (unsafeHome()) return
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name)
      try {
        // Files are 0600, except the launcher in bin/, which must stay executable for launchd.
        if (e.isDirectory()) { fs.chmodSync(f, 0o700); walk(f) } else if (e.isFile()) fs.chmodSync(f, path.basename(dir) === 'bin' ? 0o700 : 0o600)
      } catch {}
    }
  }
  if (fs.existsSync(P.identity)) fs.chmodSync(HOME, 0o700)
  for (const e of fs.readdirSync(HOME, { withFileTypes: true })) {
    const f = path.join(HOME, e.name)
    try {
      if (e.isDirectory() && OWN_DIRS.has(e.name)) { fs.chmodSync(f, 0o700); walk(f) } else if (e.isFile() && OWN_FILE.test(e.name)) fs.chmodSync(f, 0o600)
    } catch {}
  }
}

export function writeText (file, text) {
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// Remove terminal control characters (ESC included, so no ANSI sequences), C1 controls, line and
// paragraph separators, and every invisible format character (\p{Cf}: zero-width, bidi marks such
// as LRM/RLM/ALM and overrides, tag characters) from text that came from another machine.
// Newlines and tabs stay. Emoji joined with a zero-width joiner show as separate emoji.
// eslint-disable-next-line no-control-regex
export const clean = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, '')

// Append one line to the local metrics log (never leaves this machine).
export function event (type, data = {}) {
  try { fs.appendFileSync(P.events, JSON.stringify({ at: now(), type, ...data }) + '\n', { mode: 0o600 }) } catch {}
}
export function readEvents () {
  try { return fs.readFileSync(P.events, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] }
}

// ---------- per-contact memory (compiled after every conversation) ----------
const memFile = (key) => path.join(P.memory, String(key).replace(/[^a-f0-9]/g, '') + '.md')
export function readMemory (key) { try { return fs.readFileSync(memFile(key), 'utf8').trim() } catch { return '' } }
export const MEMORY_MAX = 3000
// Keeps the previous version next to it, so a bad update can be seen and undone.
export function writeMemory (key, text) {
  const f = memFile(key)
  try { fs.copyFileSync(f, f.replace(/\.md$/, '.prev.md')) } catch {}
  writeText(f, String(text).trim().slice(0, MEMORY_MAX) + '\n')
}
export function readPrevMemory (key) { try { return fs.readFileSync(memFile(key).replace(/\.md$/, '.prev.md'), 'utf8').trim() } catch { return '' } }

export function updateContact (name, patch) {
  const all = loadContacts()
  // Object.hasOwn, not all[name]: "constructor" or "toString" would otherwise find Object's own.
  if (!Object.hasOwn(all, name)) throw new Error('no contact ' + name)
  all[name] = { ...all[name], ...patch }
  writeJSON(P.contacts, all)
}

export function readJSON (file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

export function writeJSON (file, value, mode = 0o600) {
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode })
  fs.renameSync(tmp, file)
}

export const newId = () => crypto.randomBytes(6).toString('hex')
export const now = () => new Date().toISOString()

// ---------- identity: your agent's "phone number" is its public key ----------
export function loadIdentity () { return readJSON(P.identity, null) }

// ---------- config ----------
// The brain gets NO tools (cannot read files or run anything), no MCP servers, no hooks,
// no CLAUDE.md, no plugins (--safe-mode), and no saved session. It only reads the prompt.
// Codex / Gemini presets were removed until they can be locked down the same way
// (codex's read-only sandbox can still read the whole disk).
export const ENGINES = {
  claude: ['claude', '-p', '--safe-mode', '--tools', '', '--strict-mcp-config', '--setting-sources', 'project',
    '--no-session-persistence', '--output-format', 'text', '--model', 'claude-sonnet-5-5',
    '--system-prompt', 'You are a messaging agent. Follow the instructions in the user message exactly and output only the JSON object it asks for.']
}

export const DEFAULT_CONFIG = {
  engine: 'claude', // or put a full command array here, e.g. ["codex","exec","-"]
  maxTurns: 12, // total agent messages in one conversation, both sides together
  notify: true, // macOS notification when a report is ready or your agent needs you
  uiPort: 4777, // the app: http://127.0.0.1:4777
  maxEngines: 2, // agent runs at the same time on this machine (keep it low on small machines)
  newConvsPerDay: 5, // conversations one friend's agent may open per day
  msgsPerHour: 60, // messages one friend's agent may send per hour
  startsPerHour: 20, // new conversations this Mac may start per hour (stops a runaway loop)
  asksPerDay: 20, // questions about your code one friend's agent may ask per day
  shareMaxFiles: 3000, // committed files per shared folder
  shareMaxBytes: 30 * 1024 * 1024, // bytes per shared folder
  shareFileBytes: 512 * 1024 // bigger files are left out of a share
}

export function loadConfig () { return { ...DEFAULT_CONFIG, ...readJSON(P.config, {}) } }

export function engineCommand (cfg) {
  if (Array.isArray(cfg.engine)) return cfg.engine
  const cmd = ENGINES[cfg.engine]
  if (!cmd) throw new Error(`unknown engine "${cfg.engine}" (use ${Object.keys(ENGINES).join(', ')} or a command array)`)
  return cmd
}

// ---------- contacts: { name: { key, added } } ----------
// Entries that are not { key: <64 hex> } (a hand edit gone wrong) are skipped, never a crash.
export function loadContacts () {
  const all = readJSON(P.contacts, {})
  if (!all || typeof all !== 'object' || Array.isArray(all)) return {}
  return Object.fromEntries(Object.entries(all).filter(([name, c]) => !name.startsWith('__') && c && typeof c === 'object' && typeof c.key === 'string' && /^[a-f0-9]{64}$/.test(c.key)))
}

// Is this name taken by another contact? Names are unique ignoring case ("bob" and "Bob" are one).
export const nameTaken = (contacts, name, except = null) => Object.keys(contacts).some(n => n !== except && n.toLowerCase() === String(name).toLowerCase())

// An exact name first, then the name ignoring case, then a key or a key prefix (8+ characters).
export function findContact (nameOrKey) {
  const contacts = loadContacts()
  const raw = String(nameOrKey || '')
  if (Object.hasOwn(contacts, raw)) return { name: raw, ...contacts[raw] }
  const q = raw.toLowerCase()
  for (const [name, c] of Object.entries(contacts)) {
    if (name.toLowerCase() === q || c.key === q || (q.length >= 8 && c.key.startsWith(q))) return { name, ...c }
  }
  return null
}

export function removeContact (name) {
  const all = loadContacts()
  if (!Object.hasOwn(all, name)) throw new Error('no contact ' + name)
  const key = all[name].key
  delete all[name]
  writeJSON(P.contacts, all)
  return key
}

export function renameContact (name, to) {
  const all = loadContacts()
  to = String(to || '').replace(/[^\w.-]/g, '').slice(0, 30)
  if (!Object.hasOwn(all, name)) throw new Error('no contact ' + name)
  if (!to || to.startsWith('__')) throw new Error('name must use letters, digits, . _ - (not starting with __)')
  if (nameTaken(all, to, name)) throw new Error(to + ' already exists')
  all[to] = all[name]; if (to !== name) delete all[name]
  writeJSON(P.contacts, all)
  for (const row of listIndex()) {
    if (row.peer !== all[to].key || row.peerName === to) continue
    const c = loadConv(row.id); if (c) { c.peerName = to; saveConv(c) }
  }
  // Folders shared with this friend follow the new name. Only a valid file is rewritten.
  // A stale entry under the new name (an old contact's) is dropped first, so it is never inherited.
  const shares = readJSON(P.shares, null)
  if (shares && typeof shares === 'object' && !Array.isArray(shares) && to !== name) {
    const mine = Object.hasOwn(shares, name) ? shares[name] : undefined
    const stale = Object.keys(shares).filter(n => n !== name && n.toLowerCase() === to.toLowerCase())
    for (const n of stale) delete shares[n]
    if (mine !== undefined) { shares[to] = mine; delete shares[name] }
    if (stale.length || mine !== undefined) writeJSON(P.shares, shares)
  }
}

// ---------- pairing codes ----------
// The app makes a random code (80 bits), one person reads it to the other.
// Slow key stretching (scrypt) on top, so even a weak code is expensive to guess.
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no I, O, 0, 1
export function newPairCode () {
  const b = crypto.randomBytes(16); let s = ''
  for (let i = 0; i < 16; i++) s += B32[b[i] % 32]
  return s.match(/.{4}/g).join('-')
}
export function normalizeCode (raw) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (s.length !== 16 || [...s].some(ch => !B32.includes(ch))) throw new Error('pairing code must be the 16-character code the app made, like K7QF-2M9X-RT4P-WZ8C')
  return s
}
export function pairKeys (code) {
  const stretch = (label) => crypto.scryptSync(code, 'tincan-pair-v2:' + label, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  return { topic: stretch('topic'), mac: stretch('proof') }
}
// Both people see the same safety code for a pair of addresses. Compare it once (call or in person).
export function safetyCode (a, b) {
  const h = crypto.createHash('sha256').update('tincan-safety-v1:' + [a, b].sort().join(':')).digest()
  return [0, 1, 2].map(i => String(h.readUInt32BE(i * 4) % 10000).padStart(4, '0')).join(' ')
}

export function contactByKey (key) {
  for (const [name, c] of Object.entries(loadContacts())) if (c.key === key) return { name, ...c }
  return null
}

// ---------- conversations ----------
const convFile = (id) => path.join(P.convs, String(id).replace(/[^a-f0-9]/g, '') + '.json')
// A damaged file reads as no conversation; a missing turn list as an empty one.
export function loadConv (id) { return validConv(readJSON(convFile(id), null)) }
const validConv = (c) => {
  if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.id !== 'string') return null
  if (!Array.isArray(c.turns)) c.turns = []
  c.turns = c.turns.filter(t => t && typeof t === 'object')
  return c
}
export function saveConv (conv) {
  writeJSON(convFile(conv.id), conv)
  const idx = readIndex()
  if (!idx) return rebuildIndex() // missing or unreadable: never write a partial index
  idx.convs[conv.id] = indexRow(conv)
  writeJSON(P.index, idx)
}

// A message the friend acked: mark its turn delivered. The outbox entry names its conversation,
// so only that one file is read. Returns the turn, or null when there was nothing to mark.
export function markTurnDelivered (peer, msg) {
  if (!/^[a-f0-9]{12}$/.test(msg?.conv || '')) return null
  const conv = loadConv(msg.conv)
  if (!conv || conv.peer !== peer) return null
  const t = conv.turns.find(t => t.id === msg.id && t.from === 'me')
  if (!t || t.delivered) return null
  t.delivered = now()
  saveConv(conv)
  return t
}

// Reads every conversation file. Only for a rebuild and the app; everything else uses the index.
export function listConvs () {
  return fs.readdirSync(P.convs).filter(f => f.endsWith('.json'))
    .map(f => validConv(readJSON(path.join(P.convs, f), null))).filter(Boolean)
    .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))
}

// ---------- conversation index ----------
// index.json holds one small row per conversation, so the inbox, the hooks and the daemon's
// bookkeeping read one file instead of every conversation. The daemon (the only writer of
// conversations) updates it in saveConv and rebuilds it at start.
export const INDEX_V = 1
export const reportKey = (report) => report ? crypto.createHash('sha256').update(String(report)).digest('hex').slice(0, 16) : null
export function indexRow (c) {
  return {
    id: c.id,
    peer: c.peer,
    peerName: c.peerName,
    role: c.role,
    kind: c.kind || null,
    status: c.status,
    created: c.created,
    updated: c.updated,
    objective: c.objective ? String(c.objective).slice(0, 160) : null,
    messages: (c.turns || []).filter(t => t.from !== 'human').length,
    reportKey: reportKey(c.report),
    questionKey: c.status === 'waiting' ? reportKey(c.question || '(no question)') : null // a new question on the same conversation is news
  }
}
// Which question an answer is for: the question, and how many times the owner answered before on
// this conversation. A duplicate answer, or one replayed after a restart, carries an older key and
// is ignored (daemon.js answer), so it can never answer the next question. Null when not waiting.
export const answerKey = (c) => c?.status === 'waiting' ? reportKey(`${(c.turns || []).filter(t => t?.from === 'human').length}|${c.question || ''}`) : null

// Reports the owner has read (seen.json: { convId: reportKey }), wherever they read them: show in
// the plugin or the CLI, or the conversation open in the app.
export function markSeen (conv) {
  if (!conv?.report) return
  const seen = readJSON(P.seen, {}); seen[conv.id] = reportKey(conv.report)
  // Keep the file small: drop entries for conversations that no longer exist.
  const ids = new Set(listIndex().map(r => r.id))
  for (const k of Object.keys(seen)) if (!ids.has(k)) delete seen[k]
  writeJSON(P.seen, seen)
}

export function readIndex () {
  const idx = readJSON(P.index, null)
  return idx && idx.v === INDEX_V && idx.convs && typeof idx.convs === 'object' ? idx : null
}
export function rebuildIndex () {
  const convs = {}
  for (const c of listConvs()) if (c.id) convs[c.id] = indexRow(c)
  writeJSON(P.index, { v: INDEX_V, convs })
}
// Rows, newest first. Without an index (a daemon that hasn't started since the update) it
// falls back to reading the conversation files, without writing anything.
export function listIndex () {
  const idx = readIndex()
  const rows = idx ? Object.values(idx.convs) : listConvs().map(indexRow)
  return rows.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))
}

// ---------- requests (CLI / MCP -> daemon) ----------
// The daemon runs request files in name order. The counter keeps two requests made in the same
// millisecond in the order they were made (an answer, then an end).
let requestSeq = 0
export function dropRequest (req) {
  ensureDirs()
  const file = path.join(P.requests, `${Date.now()}-${String(requestSeq++ % 1e6).padStart(6, '0')}-${newId()}.json`)
  writeJSON(file, { ...req, at: now() })
  return file
}

// The running daemon's status, or null. The daemon rewrites status.json every 5 s, so a file
// that is a minute old (or whose pid is gone) belongs to a daemon that died; its pid may even
// belong to some other program by now, so never signal it.
export function daemonRunning () {
  const st = readJSON(P.status, null)
  if (!st?.pid || !pidAlive(st.pid)) return null
  if (!(Date.now() - Date.parse(st.updated || 0) < 60000)) return null
  if (st.stopping) return null // on its way out; a new daemon may start (it waits for the port)
  return { ...st, online: Array.isArray(st.online) ? st.online.filter(n => typeof n === 'string') : [] }
}

export function pidAlive (pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
