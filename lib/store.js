// Everything Tincan keeps lives in one folder: ~/.tincan (or $TINCAN_HOME).
// Only the daemon writes conversations and the outbox; the CLI and the MCP plugin
// drop "request" files that the daemon picks up. One writer means no races.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

export const HOME = process.env.TINCAN_HOME || path.join(os.homedir(), '.tincan')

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
  seen: path.join(HOME, 'seen.json')
}

// Everything here is private to this macOS user: folders 0700, files 0600, re-applied on every start.
export function ensureDirs () {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  for (const d of [P.convs, P.outbox, P.requests, P.reports, P.memory, P.sandbox]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
}

export function lockDown () {
  ensureDirs()
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name)
      try {
        // Files are 0600, except the launcher in bin/, which must stay executable for launchd.
        if (e.isDirectory()) { fs.chmodSync(f, 0o700); walk(f) } else if (e.isFile()) fs.chmodSync(f, path.basename(dir) === 'bin' ? 0o700 : 0o600)
      } catch {}
    }
  }
  fs.chmodSync(HOME, 0o700); walk(HOME)
}

export function writeText (file, text) {
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// Remove terminal control characters from text that came from another machine.
export const clean = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '')

// Append one line to the local metrics log (never leaves this Mac). See docs/PLAN.md section 6.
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
  if (!all[name]) throw new Error('no contact ' + name)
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
  maxEngines: 2, // agent runs at the same time on this Mac (8 GB Macs: keep it low)
  newConvsPerDay: 5, // conversations one friend's agent may open per day
  msgsPerHour: 60, // messages one friend's agent may send per hour
  startsPerHour: 20 // new conversations this Mac may start per hour (stops a runaway loop)
}

export function loadConfig () { return { ...DEFAULT_CONFIG, ...readJSON(P.config, {}) } }

export function engineCommand (cfg) {
  if (Array.isArray(cfg.engine)) return cfg.engine
  const cmd = ENGINES[cfg.engine]
  if (!cmd) throw new Error(`unknown engine "${cfg.engine}" (use ${Object.keys(ENGINES).join(', ')} or a command array)`)
  return cmd
}

// ---------- contacts: { name: { key, added } } ----------
export function loadContacts () { return readJSON(P.contacts, {}) }

export function findContact (nameOrKey) {
  const contacts = loadContacts()
  const q = String(nameOrKey || '').toLowerCase()
  for (const [name, c] of Object.entries(contacts)) {
    if (name.toLowerCase() === q || c.key === q || (q.length >= 8 && c.key.startsWith(q))) return { name, ...c }
  }
  return null
}

export function removeContact (name) {
  const all = loadContacts()
  if (!all[name]) throw new Error('no contact ' + name)
  const key = all[name].key
  delete all[name]
  writeJSON(P.contacts, all)
  return key
}

export function renameContact (name, to) {
  const all = loadContacts()
  to = String(to || '').replace(/[^\w.-]/g, '').slice(0, 30)
  if (!all[name]) throw new Error('no contact ' + name)
  if (!to || to.startsWith('__')) throw new Error('name must use letters, digits, . _ - (not starting with __)')
  if (all[to] && to !== name) throw new Error(to + ' already exists')
  all[to] = all[name]; if (to !== name) delete all[name]
  writeJSON(P.contacts, all)
  for (const c of listConvs()) if (c.peer === all[to].key && c.peerName !== to) { c.peerName = to; saveConv(c) }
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
const convFile = (id) => path.join(P.convs, id.replace(/[^a-f0-9]/g, '') + '.json')
export const loadConv = (id) => readJSON(convFile(id), null)
export const saveConv = (conv) => writeJSON(convFile(conv.id), conv)

export function listConvs () {
  return fs.readdirSync(P.convs).filter(f => f.endsWith('.json'))
    .map(f => readJSON(path.join(P.convs, f), null)).filter(Boolean)
    .sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))
}

// ---------- requests (CLI / MCP -> daemon) ----------
export function dropRequest (req) {
  ensureDirs()
  const file = path.join(P.requests, `${Date.now()}-${newId()}.json`)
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
  return st
}

export function pidAlive (pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
