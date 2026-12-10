// What may leave this Mac in a handoff: path safety, file collection, secret scanning, and git patches.
// Everything here is conservative on purpose: when in doubt, refuse and say why (never echo the secret).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'

export const LIMITS = Object.freeze({
  files: 100,
  totalBytes: 5 * 1024 * 1024,
  fileBytes: 5 * 1024 * 1024,
  pathLen: 200
})

const SKIP_DIRS = new Set(['.git', 'node_modules'])
// O_NOFOLLOW makes open() fail on a symlink, so a file swapped for a link after the walk can't be read.
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0

// ---------- paths ----------

// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/

// A name for a preview or a message: control and invisible characters shown as \uXXXX, and capped.
export const showName = (s, max = 200) => String(s).slice(0, max).replace(new RegExp(UNSAFE_CHARS.source, 'g'), c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

// Normalize a relative path to POSIX form, or throw. Used on our own files and on every path from the network.
export function safeRelPath (p) {
  if (typeof p !== 'string' || !p) throw new Error('path must be a non-empty string')
  if (p.length > LIMITS.pathLen) throw new Error(`path is longer than ${LIMITS.pathLen} characters`)
  // Control, line-separator and bidi characters could fake lines or reorder text in a preview.
  if (UNSAFE_CHARS.test(p)) throw new Error('path contains control or invisible characters')
  if (p.includes('\\')) throw new Error('path contains a backslash')
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new Error('path must be relative')
  // Drop "." segments ("./a" -> "a") but keep everything else strict: empty segments mean "a//b" or a trailing slash.
  const parts = p.split('/').filter((s, i, all) => !(s === '.' && all.length > 1))
  if (parts.some(s => s === '' || s === '.')) throw new Error('path has an empty segment')
  if (parts.includes('..')) throw new Error('path contains ".."')
  if (parts.some(s => s.toLowerCase() === '.git')) throw new Error('path points into .git')
  // A leading "-" could be read as an option by a tool the receiver runs.
  if (parts.some(s => s.startsWith('-'))) throw new Error('path segment starts with "-"')
  const out = parts.join('/')
  if (out.length > LIMITS.pathLen) throw new Error(`path is longer than ${LIMITS.pathLen} characters`)
  return out
}

const isInside = (child, parent) => {
  const r = path.relative(parent, child)
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r))
}
const toPosix = p => p.split(path.sep).join('/')

// ---------- collecting ----------

// Expand files/directories into [{ abs, rel, size }]. Things we deliberately leave out (symlinks, odd file types,
// vanished or unreadable entries, unsafe names) are listed on the non-enumerable `.skipped` property.
// Limits are enforced while walking so a huge directory fails fast instead of being walked to the end.
export function collectFiles (paths, { cwd = process.cwd() } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('no paths given')
  const realCwd = fs.realpathSync(cwd)
  const byRel = new Map()
  const skipped = []
  let total = 0

  const add = (abs, rel, size) => {
    let safe
    try { safe = safeRelPath(rel) } catch (e) { skipped.push({ rel, reason: 'unsafe path: ' + e.message }); return }
    const prev = byRel.get(safe)
    if (prev) {
      if (prev.abs === abs) return // same file named twice (e.g. a file and its folder)
      throw new Error(`two different files would both be sent as "${safe}"`)
    }
    if (size > LIMITS.fileBytes) throw new Error(`${safe} is larger than ${LIMITS.fileBytes / 1048576} MB`)
    if (byRel.size + 1 > LIMITS.files) throw new Error(`more than ${LIMITS.files} files`)
    total += size
    if (total > LIMITS.totalBytes) throw new Error(`total size is over ${LIMITS.totalBytes / 1048576} MB`)
    byRel.set(safe, { abs, rel: safe, size })
  }

  const walk = (dirAbs, dirRel) => {
    let entries
    try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }) } catch (e) {
      skipped.push({ rel: dirRel, reason: 'cannot read folder: ' + (e.code || e.message) }); return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const ent of entries) {
      const abs = path.join(dirAbs, ent.name)
      const rel = dirRel ? dirRel + '/' + ent.name : ent.name
      if (ent.isSymbolicLink()) { skipped.push({ rel, reason: 'symlink' }); continue }
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue
        walk(abs, rel)
      } else if (ent.isFile()) {
        let st
        try { st = fs.lstatSync(abs) } catch { skipped.push({ rel, reason: 'disappeared' }); continue }
        if (!st.isFile()) { skipped.push({ rel, reason: 'not a regular file' }); continue }
        add(abs, rel, st.size)
      } else {
        skipped.push({ rel, reason: 'not a regular file' })
      }
    }
  }

  for (const given of paths) {
    if (typeof given !== 'string' || !given || given.includes('\u0000')) throw new Error('invalid path')
    let lexical = path.resolve(realCwd, given)
    // Canonicalise everything above the folder that holds the target (e.g. /var -> /private/var on macOS)
    // only when it is not itself inside cwd, so a symlink inside the project is still detected below.
    if (!isInside(lexical, realCwd)) { try { lexical = path.join(fs.realpathSync(path.dirname(path.dirname(lexical))), path.basename(path.dirname(lexical)), path.basename(lexical)) } catch {} }
    let st
    try { st = fs.lstatSync(lexical) } catch { throw new Error(`not found: ${given}`) }
    if (st.isSymbolicLink()) { skipped.push({ rel: given, reason: 'symlink' }); continue }
    // A symlinked parent folder could smuggle files from elsewhere in; resolve it and compare.
    const real = path.join(fs.realpathSync(path.dirname(lexical)), path.basename(lexical))
    if (real !== lexical) { skipped.push({ rel: given, reason: 'path goes through a symlink' }); continue }
    // rel is relative to cwd when inside it, otherwise just the name of what was given.
    const base = isInside(real, realCwd) ? realCwd : path.dirname(real)
    const rel = toPosix(path.relative(base, real))
    if (st.isDirectory()) {
      if (rel && SKIP_DIRS.has(path.basename(real))) { skipped.push({ rel, reason: 'excluded folder' }); continue }
      walk(real, rel)
    } else if (st.isFile()) {
      add(real, rel, st.size)
    } else {
      skipped.push({ rel, reason: 'not a regular file' })
    }
  }

  const files = [...byRel.values()]
  Object.defineProperty(files, 'skipped', { value: skipped, enumerable: false })
  return files
}

// ---------- scanning ----------

// Files that would configure an AI agent or a tool (.claude/, CLAUDE.md, .mcp.json, git hooks...).
// Received files like these stay in quarantine; shared folders leave them out.
// Folders (anywhere in the path) and file names (the last part), any case. Folders: Claude Code,
// Codex, Gemini, Cursor, Windsurf, Continue, Aider, Cline, Roo, Zed, Kiro, Amazon Q, Junie, Trae,
// opencode, editors, git hooks, CI, dev containers, Cargo and Yarn (both can run code from their config).
export const AGENT_CONFIG = /(^|\/)(\.claude|\.claude-plugin|\.codex|\.gemini|\.cursor|\.windsurf|\.continue|\.aider[^/]*|\.clinerules|\.roo|\.zed|\.kiro|\.amazonq|\.junie|\.trae|\.opencode|\.vscode|\.idea|\.husky|\.github|\.githooks|\.devcontainer|\.cargo|\.yarn)(\/|$)|(^|\/)(CLAUDE(\.local)?\.md|AGENTS\.md|GEMINI\.md|\.mcp\.json|\.cursorrules|\.windsurfrules|\.roomodes|\.rules|\.goosehints|opencode\.jsonc?|\.envrc|\.tool-versions|\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.c?js|bunfig\.toml|\.pre-commit-config\.ya?ml)$/i
// The same check after Unicode folding: on a case-insensitive disk (macOS) ".mcp.jſon" or a
// Kelvin sign "K" can name the same file as the ASCII spelling.
const fold = (s) => String(s).normalize('NFKC').toUpperCase().toLowerCase()
export const isAgentConfig = (rel) => AGENT_CONFIG.test(rel) || AGENT_CONFIG.test(fold(rel))

// Credential folders and file names that are never sent. ONE list, used by nameRefusal,
// sensitiveFolder and the patch pathspec (EXCLUDES), so the checks cannot drift apart.
const SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.password-store', '.config/gcloud', '.config/gh']
const SECRET_FILES = ['.npmrc', '.pypirc', '.netrc', '.git-credentials', '.pgpass', 'kubeconfig', 'application_default_credentials.json']
const SECRET_PREFIXES = [['.env', '.env*'], ['credentials', 'credentials*'], ['id_rsa', 'ssh key'], ['id_ed25519', 'ssh key'], ['id_ecdsa', 'ssh key']]
const SECRET_SUFFIXES = [['.pem', 'key or certificate'], ['.key', 'key or certificate'], ['.p12', 'key or certificate'], ['.pfx', 'key or certificate'], ['.keystore', 'key or certificate'], ['.env', '*.env']]
// Compressed files can't be content-scanned (a key inside a .zip is invisible to the patterns),
// so they are refused by name here and by their first bytes in compressedRefusal. A plain .tar
// is not compressed: its contents are scanned like any binary file.
const ARCHIVE_SUFFIXES = ['.zip', '.gz', '.tgz', '.bz2', '.tbz', '.tbz2', '.xz', '.txz', '.zst', '.lz', '.lz4', '.lzma', '.z', '.7z', '.rar',
  '.jar', '.war', '.ear', '.apk', '.aab', '.ipa', '.whl', '.nupkg', '.cab', '.dmg']

// Folders that hold credentials, anywhere in a file's real path.
export function sensitiveFolder (abs) {
  const p = String(abs).toLowerCase().split(path.sep).join('/')
  for (const d of SECRET_DIRS) if (p.includes('/' + d + '/')) return `sensitive folder (${d}/)`
  return null
}

// Names that should never be sent, matched case-insensitively against a relative path.
export function nameRefusal (rel) {
  const lower = String(rel).toLowerCase()
  for (const d of SECRET_DIRS) if (('/' + lower + '/').includes('/' + d + '/')) return `sensitive folder (${d}/)`
  const b = lower.split('/').pop()
  if (SECRET_FILES.includes(b)) return `sensitive file name (${b})`
  for (const [pre, label] of SECRET_PREFIXES) if (b.startsWith(pre)) return `sensitive file name (${label})`
  for (const [suf, label] of SECRET_SUFFIXES) if (b.endsWith(suf)) return `sensitive file name (${label})`
  for (const suf of ARCHIVE_SUFFIXES) if (b.endsWith(suf)) return `compressed archive (*${suf}): its contents can't be checked for secrets`
  return null
}

// The same check by content: compressed data hides whatever is inside it from the scan.
const MAGIC = [[[0x50, 0x4b, 0x03, 0x04], 'zip'], [[0x50, 0x4b, 0x05, 0x06], 'zip'], [[0x1f, 0x8b], 'gzip'], [[0x1f, 0x9d], 'compress'],
  [[0x42, 0x5a, 0x68], 'bzip2'], [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], 'xz'], [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], '7z'],
  [[0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], 'rar'], [[0x28, 0xb5, 0x2f, 0xfd], 'zstd'], [[0x04, 0x22, 0x4d, 0x18], 'lz4']]
export function compressedRefusal (buf) {
  for (const [bytes, kind] of MAGIC) {
    if (buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b)) return `compressed data (${kind}): its contents can't be checked for secrets`
  }
  return null
}

const SECRET_PATTERNS = [
  ['a private key block', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['an AWS access key id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['a Stripe live key', /\b[sr]k_live_[A-Za-z0-9]{8,}/],
  ['an API key (sk-...)', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['an AWS secret access key', /aws_secret_access_key["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}/i]
]

// "scheme://user:password@host", unless the password is an obvious placeholder.
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]+:([^\s/@]{3,})@[\w.-]+/gi
const PLACEHOLDER = /^(password|passwd|pass|pwd|secret|changeme|x+|\*+|<[^>]*>|\$\{?\w+\}?|\{\{.*\}\}|\[.*\]|%.*)$/i
const urlPassword = (s) => [...s.matchAll(URL_PASSWORD)].some(m => !PLACEHOLDER.test(m[1]))

// ---------- never-share matching ----------
// A plain substring check is easy to dodge: "4-8-2-1", "48<zero-width>21", fullwidth "\uFF14\uFF18\uFF12\uFF11",
// Cyrillic "\u0430" for Latin "a". So the text and the value are folded the same way first:
// compatibility forms to plain ones (NFKD), invisible format characters and combining accents
// dropped, lowercase, common Cyrillic/Greek lookalikes to Latin, any script's digits to 0-9.

// \p{Cf} covers zero-width, bidi and tag characters; the ranges are combining accents and
// variation selectors; the last four are Hangul fillers that render as blanks.
// eslint-disable-next-line no-misleading-character-class -- combining marks are listed on purpose, to remove them
const INVISIBLE = /[\p{Cf}\u0300-\u036F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE00-\uFE0F\uFE20-\uFE2F\u{e0100}-\u{e01ef}\u115F\u1160\u3164\uFFA0]/gu
const UPPER_LOOKALIKE = {
  \u0410: 'a', \u0412: 'b', \u0415: 'e', \u041A: 'k', \u041C: 'm', \u041D: 'h', \u041E: 'o', \u0420: 'p', \u0421: 'c', \u0422: 't', \u0423: 'y', \u0425: 'x', \u0406: 'i', \u0408: 'j', \u0405: 's',
  \u0391: 'a', \u0392: 'b', \u0395: 'e', \u0396: 'z', \u0397: 'h', \u0399: 'i', \u039A: 'k', \u039C: 'm', \u039D: 'n', \u039F: 'o', \u03A1: 'p', \u03A4: 't', \u03A5: 'y', \u03A7: 'x'
}
const LOWER_LOOKALIKE = {
  \u0430: 'a', \u0432: 'b', \u0435: 'e', \u043A: 'k', \u043C: 'm', \u043D: 'h', \u043E: 'o', \u0440: 'p', \u0441: 'c', \u0442: 't', \u0443: 'y', \u0445: 'x', \u0456: 'i', \u0458: 'j', \u0455: 's',
  \u0501: 'd', \u04BB: 'h', \u04CF: 'l', \u051B: 'q', \u051D: 'w', \u03B1: 'a', \u03B5: 'e', \u03B9: 'i', \u03BA: 'k', \u03BD: 'v', \u03BF: 'o', \u03C1: 'p', \u03C4: 't', \u03C5: 'u', \u03C7: 'x', \u0131: 'i'
}
// Unicode digits come in runs of ten (0-9) in order, so a digit's value is its distance from the run's start.
const isDigit = (cp) => /\p{Nd}/u.test(String.fromCodePoint(cp))
function digitOf (c) {
  if (c >= '0' && c <= '9') return c
  let cp = c.codePointAt(0)
  if (!isDigit(cp)) return c
  const at = cp
  while (isDigit(cp - 1)) cp--
  return String((at - cp) % 10)
}
const UPPER_RE = new RegExp('[' + Object.keys(UPPER_LOOKALIKE).join('') + ']', 'g')
const LOWER_RE = new RegExp('[' + Object.keys(LOWER_LOOKALIKE).join('') + ']', 'g')
const OTHER_DIGIT = /(?![0-9])\p{Nd}/gu
// Whole-string steps, so a 5 MB file folds quickly. Final sigma is the one letter whose lowercase
// depends on its neighbours; it is mapped to plain sigma so folding one character at a time
// (foldWithMap) gives the same result.
function foldAll (s) {
  return s.normalize('NFKD').replace(INVISIBLE, '')
    .replace(UPPER_RE, c => UPPER_LOOKALIKE[c])
    .toLowerCase().normalize('NFKD').replace(INVISIBLE, '')
    .replace(LOWER_RE, c => LOWER_LOOKALIKE[c])
    .replace(/ς/g, 'σ')
    .replace(OTHER_DIGIT, digitOf)
}
const foldCache = new Map()
function foldChar (ch) {
  let out = foldCache.get(ch)
  if (out === undefined) { out = foldAll(ch); if (foldCache.size < 10000) foldCache.set(ch, out) }
  return out
}
// eslint-disable-next-line no-control-regex
const ASCII = /^[\u0000-\u007f]*$/
export function foldText (text) {
  const s = String(text ?? '')
  return ASCII.test(s) ? s.toLowerCase() : foldAll(s) // ASCII: the common case, and fast for big files
}
// The folded text plus, for each of its UTF-16 units, where it came from in the original,
// so a match in the folded text can be cut out of the original (redactValues).
function foldWithMap (s) {
  let text = ''; const from = []; const to = []; let i = 0
  for (const ch of s) {
    const f = foldChar(ch)
    for (let k = 0; k < f.length; k++) { from.push(i); to.push(i + ch.length) }
    text += f; i += ch.length
  }
  return { text, from, to }
}

const ALNUM = /[\p{L}\p{N}]/u
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// The regex source for one value, or null for a blank one. A value with 4+ letters/digits also
// matches with any separators between its characters ("4 8 2 1", "orange_77"). One with fewer than
// 6 letters/digits must stand alone, so "4821" is caught but not inside "148210". One with under 4
// ("Ana", "48") gets only the folded match: 2-3 characters spread out would turn up everywhere.
function valueSource (value) {
  const v = foldText(String(value ?? '').trim())
  if (!v.trim()) return null
  const chars = [...v].filter(c => ALNUM.test(c))
  const body = chars.length >= 4 ? chars.map(escapeRe).join('[^\\p{L}\\p{N}]*') : escapeRe(v)
  return chars.length >= 6 ? body : '(?<![\\p{L}\\p{N}])' + body + '(?![\\p{L}\\p{N}])'
}
const usable = (values) => (Array.isArray(values) ? values : []).filter(v => typeof v === 'string' && v.trim())

// findValue gives the same answers as valueSource, without a regex per value: a regex with
// separators between every character is slow on a big text full of digits and separators
// (seconds per value). Instead the letters and digits of the folded text are squeezed together
// once, with a mark where each run starts; a value of 4+ letters/digits is then a plain substring
// search in that, and "stands alone" means it starts and ends at a run boundary.
function squeeze (t) {
  const runs = t.match(/[\p{L}\p{N}]+/gu) || []
  const text = runs.join('')
  const start = new Uint8Array(text.length + 1)
  let at = 0
  for (const r of runs) { start[at] = 1; at += r.length }
  start[text.length] = 1
  return { text, start }
}
const matchers = new Map()
function matcher (value) {
  if (matchers.has(value)) return matchers.get(value)
  const v = foldText(String(value ?? '').trim())
  const chars = [...v].filter(c => ALNUM.test(c))
  const m = !v.trim() ? null : chars.length >= 4 ? { body: chars.join(''), squeezed: true, alone: chars.length < 6 } : { body: v, squeezed: false, alone: true }
  if (matchers.size < 1000) matchers.set(value, m)
  return m
}
const alnumAt = (t, i) => i >= 0 && i < t.length && ALNUM.test(String.fromCodePoint(t.codePointAt(i)))
// The character before index i, as a whole code point (a surrogate pair counts as one).
function alnumBefore (t, i) {
  if (i <= 0) return false
  const pair = i > 1 && /[\uDC00-\uDFFF]/.test(t[i - 1]) && /[\uD800-\uDBFF]/.test(t[i - 2])
  return alnumAt(t, pair ? i - 2 : i - 1)
}
function occurs (hay, body, ok) {
  for (let i = hay.indexOf(body); i !== -1; i = hay.indexOf(body, i + 1)) if (ok(i)) return true
  return false
}

// The first never-share value found in the text, or null. Returns the value as given (for the owner only).
export function findValue (text, values) {
  const list = usable(values)
  if (!list.length) return null
  const t = foldText(text)
  let sq = null
  return list.find(v => {
    const m = matcher(v)
    if (!m) return false
    if (!m.squeezed) return occurs(t, m.body, i => !alnumBefore(t, i) && !alnumAt(t, i + m.body.length))
    sq ||= squeeze(t)
    if (!m.alone) return sq.text.includes(m.body)
    return occurs(sq.text, m.body, i => sq.start[i] === 1 && sq.start[i + m.body.length] === 1)
  }) || null
}

// Does the text contain this never-share value? (Kept for older callers; the text need not be lowercased.)
export const hasValue = (text, value) => findValue(text, [value]) !== null

// The text with every never-share value replaced by `mark`, everything else untouched.
// Used on everything that goes into a model prompt: the model cannot leak what it never saw.
export function redactValues (text, values, mark = '[withheld]') {
  const s = String(text ?? '')
  const list = usable(values)
  if (!s || !list.length) return s
  const m = foldWithMap(s)
  const spans = []
  for (const v of list) {
    const src = valueSource(v)
    if (!src) continue
    for (const hit of m.text.matchAll(new RegExp(src, 'gu'))) spans.push([m.from[hit.index], m.to[hit.index + hit[0].length - 1]])
  }
  if (!spans.length) return s
  spans.sort((a, b) => a[0] - b[0])
  let out = ''; let at = 0
  for (const [a, b] of spans) {
    if (b <= at) continue // inside a span already cut
    if (a >= at) out += s.slice(at, a) + mark
    at = b
  }
  return out + s.slice(at)
}

// Returns a reason string (never the secret itself) or null. Used for files, patches and messages.
export function scanText (text, { neverShare = [] } = {}) {
  // Invisible characters can split a key so a pattern misses it; drop them before matching. The
  // NFKC view also catches a key written in fullwidth or other compatibility characters.
  const s = (typeof text === 'string' ? text : String(text ?? '')).replace(INVISIBLE, '')
  const views = ASCII.test(s) ? [s] : [s, s.normalize('NFKC')]
  for (const v of views) {
    for (const [kind, re] of SECRET_PATTERNS) if (re.test(v)) return kind
    if (urlPassword(v)) return 'a URL with a password'
  }
  if (findValue(s, neverShare)) return 'a value you marked as never share'
  return null
}

const NAME_HAS_VALUE = 'name contains a value you marked as never share'
export const looksBinary = buf => buf.subarray(0, 8000).includes(0)

// Read a file we are about to scan without following a swapped-in symlink. Returns { buf } or { reason }.
function readForScan (abs) {
  let fd
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | NOFOLLOW)
    if (!fs.fstatSync(fd).isFile()) return { reason: 'not a regular file' }
    // Read one byte past the limit so a file that grew since collection is caught.
    const buf = Buffer.alloc(LIMITS.fileBytes + 1)
    let n = 0
    while (n < buf.length) {
      const r = fs.readSync(fd, buf, n, buf.length - n, null)
      if (r === 0) break
      n += r
    }
    if (n > LIMITS.fileBytes) return { reason: `larger than ${LIMITS.fileBytes / 1048576} MB` }
    return { buf: buf.subarray(0, n) }
  } catch (e) {
    return { reason: e.code === 'ENOENT' ? 'disappeared' : e.code === 'ELOOP' ? 'symlink' : 'unreadable (' + (e.code || e.message) + ')' }
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}

// Split files into ok and refused. Binary files skip the content scan but still obey the size limit.
export function scanFiles (files, { neverShare = [] } = {}) {
  const ok = []
  const refused = []
  const seen = new Set()
  for (const f of files || []) {
    const rel = f && typeof f.rel === 'string' ? f.rel : String(f && f.rel)
    if (!f || typeof f.rel !== 'string') { refused.push({ rel, reason: 'invalid entry' }); continue }
    let safe
    try { safe = safeRelPath(rel) } catch (e) { refused.push({ rel, reason: 'unsafe path: ' + e.message }); continue }
    if (seen.has(safe)) { refused.push({ rel: safe, reason: 'duplicate path' }); continue }
    seen.add(safe)
    // Check the real location as well: a single file named inside ~/.ssh or ~/.aws has rel "config".
    const byName = nameRefusal(safe) || (typeof f.abs === 'string' ? sensitiveFolder(f.abs) : null)
    if (byName) { refused.push({ rel: safe, reason: byName }); continue }
    // The path is sent too (and shown to the friend): it must not hold a never-share value either.
    if (findValue(safe, neverShare)) { refused.push({ rel: safe, reason: NAME_HAS_VALUE }); continue }
    const got = typeof f.abs === 'string' ? readForScan(f.abs) : { reason: 'missing file location' }
    if (got.reason) { refused.push({ rel: safe, reason: got.reason }); continue }
    // Binary-looking files are scanned too: as UTF-16 (a common way to hide text from simple scans)
    // and as raw bytes read as text.
    const views = looksBinary(got.buf) ? [got.buf.toString('utf16le'), got.buf.toString('latin1')] : [got.buf.toString('utf8')]
    const packed = compressedRefusal(got.buf) // a renamed archive is caught by its first bytes
    if (packed) { refused.push({ rel: safe, reason: packed }); continue }
    const hit = views.map(t => scanText(t, { neverShare })).find(Boolean)
    if (hit) { refused.push({ rel: safe, reason: 'contains ' + hit }); continue }
    // The hash of the bytes that were scanned, so what is sent is exactly what was checked.
    ok.push({ ...f, rel: safe, size: got.buf.length, sha256: crypto.createHash('sha256').update(got.buf).digest('hex') })
  }
  return { ok, refused }
}

// ---------- git patch ----------

function git (cwd, args, { maxBuffer = 16 * 1024 * 1024, okCodes = [0] } = {}) {
  // diff.noprefix/mnemonicPrefix in a user's config would change the a/ b/ prefixes the receiver expects.
  const full = ['-c', 'core.quotepath=off', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false',
    '-c', 'color.ui=false', '-C', cwd, ...args]
  return new Promise((resolve, reject) => {
    execFile('git', full, { encoding: 'utf8', maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err && !okCodes.includes(err.code)) {
        err.stderr = String(stderr || '').trim()
        return reject(err)
      }
      resolve(stdout)
    })
  })
}

// Built from the same lists as nameRefusal, so the patch leaves out exactly what a file send refuses.
const EXCLUDES = [
  ...SECRET_DIRS.map(d => `**/${d}/**`),
  ...SECRET_FILES.map(f => `**/${f}`),
  ...SECRET_PREFIXES.map(([p]) => `**/${p}*`),
  ...[...SECRET_SUFFIXES.map(([s]) => s), ...ARCHIVE_SUFFIXES].map(s => `**/*${s}`)
].map(g => `:(exclude,icase,glob)${g}`)

// Diff of HEAD (plus uncommitted and untracked changes) against the merge-base with `base`.
export async function makePatch (repo, { base = 'main', neverShare = [] } = {}) {
  // eslint-disable-next-line no-control-regex
  if (typeof base !== 'string' || !base || base.startsWith('-') || /[\u0000-\u001f\s]/.test(base)) {
    throw new Error('invalid base branch name')
  }
  let st
  try { st = fs.statSync(repo) } catch { throw new Error(`folder not found: ${repo}`) }
  if (!st.isDirectory()) throw new Error(`not a folder: ${repo}`)

  let top
  try {
    top = (await git(repo, ['rev-parse', '--show-toplevel'])).trim()
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error('git is not installed', { cause: e })
    throw new Error('not a git repository', { cause: e })
  }

  try { await git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) } catch (e) {
    throw new Error('this repository has no commits yet', { cause: e })
  }
  const sha = (await git(top, ['rev-parse', 'HEAD'])).trim()
  const branch = (await git(top, ['symbolic-ref', '--short', '-q', 'HEAD'], { okCodes: [0, 1] })).trim()
  const head = branch || sha // detached HEAD: name the commit instead

  const candidates = [base, 'origin/' + base, 'master'].filter((c, i, a) => a.indexOf(c) === i)
  let baseUsed = null
  for (const c of candidates) {
    try { await git(top, ['rev-parse', '--verify', '--quiet', c + '^{commit}']); baseUsed = c; break } catch {}
  }
  if (!baseUsed) throw new Error(`base branch not found (tried ${candidates.join(', ')})`)

  let mergeBase
  try { mergeBase = (await git(top, ['merge-base', baseUsed, 'HEAD'])).trim() } catch (e) {
    throw new Error(`no common history between ${baseUsed} and HEAD`, { cause: e })
  }

  const spec = ['--', '.', ...EXCLUDES]
  const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U10']
  let patch, names
  try {
    patch = await git(top, [...diffArgs, mergeBase, ...spec])
    let bytes = Buffer.byteLength(patch)
    const tooBig = () => new Error(`patch is larger than ${LIMITS.totalBytes / 1048576} MB`)
    if (bytes > LIMITS.totalBytes) throw tooBig()
    names = (await git(top, ['diff', '--name-only', '-z', '--no-renames', mergeBase, ...spec])).split('\0').filter(Boolean)
    // `git diff` ignores untracked files, which are usually the new work; add each as a new-file diff.
    // One git run per file, so the size and file-count limits are checked as it goes: a folder of
    // thousands of untracked files fails fast instead of running git thousands of times.
    const untracked = (await git(top, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')
      .filter(f => f && !nameRefusal(f))
    for (const f of untracked) {
      let ls
      try { ls = fs.lstatSync(path.join(top, f)) } catch { continue }
      if (!ls.isFile()) continue // symlinks and the like are not sent
      if (ls.size > LIMITS.totalBytes) throw new Error(`${f} is larger than ${LIMITS.totalBytes / 1048576} MB`)
      if (names.length + 1 > LIMITS.files) throw new Error(`more than ${LIMITS.files} files changed`)
      const diff = await git(top, [...diffArgs, '--no-index', '--', '/dev/null', f], { okCodes: [0, 1] })
      bytes += Buffer.byteLength(diff)
      if (bytes > LIMITS.totalBytes) throw tooBig()
      patch += diff
      names.push(f)
    }
  } catch (e) {
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('patch is larger than 5 MB', { cause: e })
    if (e.stderr !== undefined) throw new Error('git failed: ' + (e.stderr || e.message), { cause: e })
    throw e
  }

  if (!patch.trim()) throw new Error(`no changes against ${baseUsed}`)
  if (Buffer.byteLength(patch) > LIMITS.totalBytes) throw new Error(`patch is larger than ${LIMITS.totalBytes / 1048576} MB`)

  const files = []
  for (const n of [...new Set(names)]) {
    try { files.push(safeRelPath(n)) } catch (e) { throw new Error(`unsafe file name in the changes (${JSON.stringify(n)}): ${e.message}`, { cause: e }) }
  }
  if (files.length > LIMITS.files) throw new Error(`more than ${LIMITS.files} files changed`)
  // File names go to the friend in the patch and in the file list: same check as the contents.
  // The reason never names the file, which would show the value.
  if (files.some(n => findValue(n, neverShare))) throw new Error(`a changed file's ${NAME_HAS_VALUE}; rename it or leave it out before sending`)

  // A removed secret still sits in the patch's "-" lines, so scan the whole thing.
  const hit = scanText(patch, { neverShare })
  if (hit) throw new Error(`the changes contain ${hit}; remove it before sending`)

  return { patch, files, base: baseUsed, head }
}

// For reviewing: prefix each kept or added line of a unified diff with its line number in the
// new file, so a reviewer can cite real file:line positions without doing hunk arithmetic.
// Removed lines get blanks. File headers and hunk headers pass through unchanged.
export function annotatePatch (patch) {
  const out = []
  let n = null
  for (const line of String(patch).split('\n')) {
    const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (h) { n = Number(h[1]); out.push(line); continue }
    if (/^(diff --git |index |--- |\+\+\+ |new file|deleted file|similarity|rename |Binary files)/.test(line) || n === null) { if (line.startsWith('diff --git ')) n = null; out.push(line); continue }
    if (line.startsWith('-')) out.push('      ' + line)
    else if (line.startsWith('+') || line.startsWith(' ')) out.push(String(n++).padStart(5) + ' ' + line)
    else out.push(line) // "\ No newline at end of file"
  }
  return out.join('\n')
}
