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
export const AGENT_CONFIG = /(^|\/)(\.claude|\.claude-plugin|\.codex|\.gemini|\.cursor|\.windsurf|\.continue|\.aider[^/]*|\.vscode|\.idea|\.husky|\.github|\.githooks|\.devcontainer)(\/|$)|(^|\/)(CLAUDE(\.local)?\.md|AGENTS\.md|GEMINI\.md|\.mcp\.json|\.cursorrules|\.windsurfrules|\.envrc|\.tool-versions|\.npmrc|\.yarnrc(\.yml)?)$/i
// The same check after Unicode folding: on a case-insensitive disk (macOS) ".mcp.jſon" or a
// Kelvin sign "K" can name the same file as the ASCII spelling.
const fold = (s) => String(s).normalize('NFKC').toUpperCase().toLowerCase()
export const isAgentConfig = (rel) => AGENT_CONFIG.test(rel) || AGENT_CONFIG.test(fold(rel))

// Names that should never be sent, matched case-insensitively against each path segment.
// Folders that hold credentials, anywhere in a file's real path.
const SENSITIVE_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.config/gcloud'])
export function sensitiveFolder (abs) {
  const p = String(abs).toLowerCase().split(path.sep).join('/')
  for (const d of SENSITIVE_DIRS) if (p.includes('/' + d + '/')) return `sensitive folder (${d}/)`
  return null
}

export function nameRefusal (rel) {
  const segs = rel.toLowerCase().split('/')
  for (const s of segs) if (['.aws', '.ssh', '.gnupg', '.kube', '.docker', '.azure'].includes(s)) return `sensitive folder (${s}/)`
  const b = segs[segs.length - 1]
  if (b.startsWith('.env')) return 'sensitive file name (.env*)'
  if (/\.(pem|key|p12|pfx|keystore)$/.test(b)) return 'sensitive file name (key or certificate)'
  if (/^id_(rsa|ed25519|ecdsa)/.test(b)) return 'sensitive file name (ssh key)'
  if (['.npmrc', '.pypirc', '.netrc', '.git-credentials', '.pgpass', 'kubeconfig'].includes(b)) return `sensitive file name (${b})`
  if (b.startsWith('credentials')) return 'sensitive file name (credentials*)'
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

// Does lowercased text contain a never-share value? Short values (under 6 characters, like a PIN)
// count only as a whole word, so "4821" is caught but not inside "148210".
export function hasValue (lower, value) {
  const v = String(value).trim().toLowerCase()
  if (!v) return false
  if (v.length >= 6) return lower.includes(v)
  return new RegExp('(^|[^\\p{L}\\p{N}])' + v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\p{L}\\p{N}])', 'u').test(lower)
}

// Returns a reason string (never the secret itself) or null. Used for files, patches and messages.
export function scanText (text, { neverShare = [] } = {}) {
  // Invisible characters can split a key so a pattern misses it; drop them before matching.
  const s = (typeof text === 'string' ? text : String(text ?? '')).replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
  for (const [kind, re] of SECRET_PATTERNS) if (re.test(s)) return kind
  if (urlPassword(s)) return 'a URL with a password'
  const values = (Array.isArray(neverShare) ? neverShare : []).filter(v => typeof v === 'string' && v.trim())
  if (values.length) {
    const lower = s.toLowerCase()
    if (values.some(v => hasValue(lower, v))) return 'a value you marked as never share'
  }
  return null
}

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
    const got = typeof f.abs === 'string' ? readForScan(f.abs) : { reason: 'missing file location' }
    if (got.reason) { refused.push({ rel: safe, reason: got.reason }); continue }
    // Binary-looking files are scanned too: as UTF-16 (a common way to hide text from simple scans)
    // and as raw bytes read as text.
    const views = looksBinary(got.buf) ? [got.buf.toString('utf16le'), got.buf.toString('latin1')] : [got.buf.toString('utf8')]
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

const EXCLUDES = [
  '**/.env*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.keystore',
  '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/.npmrc', '**/.pypirc', '**/.netrc',
  '**/credentials*', '**/.aws/**', '**/.ssh/**'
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
    names = (await git(top, ['diff', '--name-only', '-z', '--no-renames', mergeBase, ...spec])).split('\0').filter(Boolean)
    // `git diff` ignores untracked files, which are usually the new work; add each as a new-file diff.
    const untracked = (await git(top, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0')
      .filter(f => f && !nameRefusal(f))
    for (const f of untracked) {
      let ls
      try { ls = fs.lstatSync(path.join(top, f)) } catch { continue }
      if (!ls.isFile()) continue // symlinks and the like are not sent
      if (ls.size > LIMITS.totalBytes) throw new Error(`${f} is larger than ${LIMITS.totalBytes / 1048576} MB`)
      patch += await git(top, [...diffArgs, '--no-index', '--', '/dev/null', f], { okCodes: [0, 1] })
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
