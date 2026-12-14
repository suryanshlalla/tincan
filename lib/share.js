// Folders a friend's agent may ask questions about ("ask the codebase").
//
// The owner lists folders per friend in shares.json (they edit it; no tool adds to it). When a
// friend asks, the daemon builds a snapshot of those folders with COMMITTED files only (git
// archive HEAD), so uncommitted edits and ignored files (.env, build output) never enter.
// Then it removes links, agent/tool config, binaries, big files, private-looking names and
// anything matching a secret pattern or a never-share value. The worker reads only that copy.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { P, HOME, readJSON, writeJSON, loadConfig, findContact, updateContact } from './store.js'
import { runGit, spawnGit } from './git.js'
import { isAgentConfig, nameRefusal, looksBinary, sensitiveFolder, scanText, compressedRefusal, findValue } from './scan.js'

const SNAP_V = 5 // bump when the snapshot rules change, so old snapshots are rebuilt

// ---------- shares.json: { "ben": ["~/code/api", "/abs/path/sdk"] } ----------

// Returns { shares, error }. A missing file means no shares; a broken one means no shares too,
// plus an error the status tool shows to the owner.
export function loadShares (file = P.shares) {
  if (!fs.existsSync(file)) return { shares: {}, error: null }
  let raw
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { return { shares: {}, error: `${file} is not valid JSON (${e.message.slice(0, 80)})` } }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { shares: {}, error: `${file} must be an object like {"ben": ["~/code/api"]}` }
  const shares = {}
  for (const [name, list] of Object.entries(raw)) {
    if (name.startsWith('__') || !Array.isArray(list)) continue
    const folders = list.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim())
    if (folders.length) shares[name] = folders
  }
  return { shares, error: null }
}

// The folders shared with one friend (by contact name, case-insensitive like findContact).
export function sharesFor (name, file = P.shares) {
  const { shares } = loadShares(file)
  if (Object.hasOwn(shares, name)) return shares[name]
  const k = Object.keys(shares).find(n => n.toLowerCase() === String(name).toLowerCase())
  return k ? shares[k] : []
}

// Stop sharing with one friend: drop their entry from shares.json. Narrowing only.
// Returns false when there was nothing to drop (or the file can't be read; then nothing is shared anyway).
export function removeShare (name, file = P.shares) {
  const raw = readJSON(file, null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const keys = Object.keys(raw).filter(n => n.toLowerCase() === String(name).toLowerCase()) // "ben" and "Ben" alike
  if (!keys.length) return false
  for (const k of keys) delete raw[k]
  writeJSON(file, raw)
  return true
}

// Undo "always" (what: ask, review, files) and/or stop sharing (what: share); 'all' does both.
// Runs in the daemon, the only writer of contacts.json. Returns what changed, for the log.
export function revokeFor (name, what = 'all', { file = P.shares, root = P.snapshots } = {}) {
  const c = findContact(name)
  if (!c) throw new Error('no contact ' + name)
  const w = ['ask', 'review', 'files', 'share', 'all'].includes(what) ? what : 'all'
  const done = []
  if (w === 'share' || w === 'all') {
    if (removeShare(c.name, file)) done.push('shares')
    fs.rmSync(snapRoot(root, c.key), { recursive: true, force: true })
  }
  if (w !== 'share' && c.allow) {
    const allow = { ...c.allow }
    for (const k of w === 'all' ? Object.keys(allow) : [w]) if (allow[k]) { delete allow[k]; done.push('always ' + k) }
    updateContact(c.name, { allow })
  }
  return done
}

export const expandHome = (p, home = os.homedir()) => p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p

// ---------- folder checks ----------

const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)) }
const realOr = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }

// Every git call is hardened (git.js) and has a timeout: a huge or broken repository must not hang the answer.
const git = (args) => runGit(args, { maxBuffer: 64 * 1024 * 1024, timeout: 60000 })

// Why a folder from shares.json can't be shared, or null. Quick and without git (status, contacts
// and every question check it): the reason never repeats the path, so it can name an entry by number.
export function shareProblem (p, { home = os.homedir(), tincanHome = HOME } = {}) {
  const given = expandHome(String(p || ''), home)
  if (!path.isAbsolute(given)) return 'not an absolute path (use an absolute path or one starting with ~/)'
  let real
  try { real = fs.realpathSync(given) } catch { return 'does not exist' }
  if (!fs.statSync(real).isDirectory()) return 'is not a folder'
  const h = realOr(home)
  if (real === path.parse(real).root) return 'the whole disk can\'t be shared'
  if (real === h) return 'the home folder can\'t be shared; share a project folder'
  const tin = realOr(tincanHome)
  if (inside(real, tin) || inside(tin, real)) return 'holds Tincan\'s own data; it can\'t be shared'
  for (const d of ['.claude', '.ssh', '.aws', '.gnupg', '.config']) {
    const bad = path.join(h, d)
    if (inside(real, bad) || inside(bad, real)) return `is or contains ~/${d}; it can't be shared`
  }
  const flagged = sensitiveFolder(real + path.sep)
  if (flagged) return `is in a ${flagged}; it can't be shared`
  // Inside a git work tree (a .git in it or a folder above, as git looks for it). The home folder
  // was refused above; a home kept in git still makes its folders count, as git sees them too.
  for (let d = real; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return null
    if (path.dirname(d) === d) return 'is not inside a git repository (only committed files can be shared)'
  }
}

// The folders shared with one friend that can be shared, and the entries that can't, by number
// (1 is the first in that friend's list) with the reason. Questions use only the good ones.
export function validShares (name, opts = {}) {
  const folders = []; const bad = []
  sharesFor(name, opts.file).forEach((f, i) => {
    const why = shareProblem(f, opts)
    if (why) bad.push({ entry: i + 1, why }); else folders.push(f)
  })
  return { folders, bad }
}

// "entry 3 (the home folder can't be shared; ...)", for the owner.
export const badShareText = (bad) => bad.map(b => `entry ${b.entry} (${b.why})`).join(', ')

// Resolves a folder from shares.json, or throws a reason the owner can act on.
// Returns { real, top, rel }: the real path, its git work tree, and the path inside it.
export async function validateShareFolder (p, { home = os.homedir(), tincanHome = HOME } = {}) {
  const why = shareProblem(p, { home, tincanHome })
  if (why) throw new Error(`"${p}": ${why}`)
  const real = fs.realpathSync(expandHome(String(p), home))
  let top
  try { top = realOr((await git(['-C', real, 'rev-parse', '--show-toplevel'])).trim()) } catch (e) {
    if (e.code === 'ENOENT') throw new Error('git is not installed', { cause: e })
    throw new Error(`"${p}" is not inside a git repository (only committed files can be shared)`, { cause: e })
  }
  if (!fs.existsSync(path.join(top, '.git'))) throw new Error(`"${p}" is not inside a normal git repository (no .git in its top folder)`)
  return { real, top, rel: path.relative(top, real).split(path.sep).join('/') }
}

// ---------- snapshots ----------

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

// The committed files of one folder as they are stored in git: one `git ls-tree` for the list,
// then the raw blobs from `git cat-file --batch`. Unlike `git archive`, this runs no smudge or
// clean filters (git-crypt, LFS) and expands no export-subst placeholders: what is read is exactly
// what was committed. Links (120000) and submodules (160000) are never written; files over the
// per-file cap are counted and skipped before anything is written. Returns the number skipped.
async function extract (f, label, dest, limits) {
  const out = await git(['-C', f.top, 'ls-tree', '-r', '-l', '-z', '--full-tree', f.tree])
  const want = []; let files = 0; let bytes = 0; let skipped = 0
  for (const entry of out.split('\0')) {
    const m = entry.match(/^(\d+) (\w+) ([0-9a-f]+)\s+(\S+)\t(.+)$/s)
    if (!m) continue
    const [, mode, type, oid, sizeText, rel] = m
    if (type !== 'blob' || mode === '120000' || mode === '160000') { skipped++; continue }
    const parts = rel.split('/')
    if (parts.some(p => p === '' || p === '.' || p === '..') || rel.includes('\0')) { skipped++; continue }
    files++ // every file counts toward the cap, also those too big to copy
    const size = Number(sizeText)
    if (!(size <= limits.fileBytes)) { skipped++; continue }
    bytes += size
    want.push({ oid, rel, size })
  }
  // Checked before anything is written, so a huge folder fails fast.
  if (files > limits.maxFiles) throw new Error(`"${label}" has ${files} committed files (the limit is ${limits.maxFiles} per shared folder); share a narrower folder`)
  if (bytes > limits.maxBytes) throw new Error(`"${label}" has ${Math.round(bytes / 1048576)} MB of committed files (the limit is ${Math.round(limits.maxBytes / 1048576)} MB per shared folder); share a narrower folder`)
  if (!want.length) return skipped
  const blobs = await catBlobs(f.top, want.map(w => w.oid), bytes + want.length * 100 + 1024)
  want.forEach((w, i) => {
    const abs = path.join(dest, w.rel)
    if (!abs.startsWith(dest + path.sep) || blobs[i].length !== w.size) throw new Error(`"${label}": unexpected entry in the repository`)
    // On a case-insensitive disk (macOS) "Foo.js" and "foo.js", or a file "a" and a folder "A/",
    // are one name: the second can't be written. Skip it (counted) instead of failing the snapshot;
    // 'wx' means nothing already written is ever overwritten.
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 })
      fs.writeFileSync(abs, blobs[i], { mode: 0o600, flag: 'wx' })
    } catch (e) {
      if (!['EEXIST', 'ENOTDIR', 'EISDIR'].includes(e.code)) throw e
      skipped++
    }
  })
  return skipped
}

// Raw contents of these blobs, in order. Stops at `cap` bytes of output and after 60 s.
function catBlobs (top, oids, cap) {
  return new Promise((resolve, reject) => {
    const g = spawnGit(['-C', top, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const chunks = []; let got = 0; let err = ''; let failed = null
    const timer = setTimeout(() => { failed = 'git took too long'; g.kill('SIGTERM') }, 60000)
    g.stdout.on('data', d => { got += d.length; if (got > cap) { failed = 'more data than expected'; g.kill('SIGTERM') } else chunks.push(d) })
    g.stderr.on('data', d => { err += d })
    g.stdin.on('error', () => {})
    g.on('error', e => { failed = failed || e.message })
    g.on('close', code => {
      clearTimeout(timer)
      if (failed || code !== 0) return reject(new Error('git failed: ' + (failed || err.trim().slice(0, 200) || 'exit ' + code)))
      // Each answer: "<oid> blob <size>\n" + the bytes + "\n".
      const buf = Buffer.concat(chunks); const blobs = []; let at = 0
      for (let i = 0; i < oids.length; i++) {
        const nl = buf.indexOf(10, at)
        const head = buf.subarray(at, nl).toString('utf8').split(' ')
        if (nl === -1 || head[1] !== 'blob') return reject(new Error('git failed: unexpected answer'))
        const size = Number(head[2])
        blobs.push(buf.subarray(nl + 1, nl + 1 + size))
        at = nl + 1 + size + 1
      }
      resolve(blobs)
    })
    g.stdin.end(oids.join('\n') + '\n')
  })
}

// Walk an extracted folder and delete everything that must not be read. Returns the kept files.
// Names are checked by their path inside the repository (repoRel + path), with the same rules as a
// file send (nameRefusal), so a share of "proj/.config" still drops "gcloud/..." credentials.
function prune (root, base, { neverShare, fileBytes, repoRel = '' }) {
  const kept = []; let skipped = 0
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name)
      const r = rel ? rel + '/' + e.name : e.name
      const inRepo = repoRel ? repoRel + '/' + r : r
      const drop = () => { fs.rmSync(abs, { recursive: true, force: true }); skipped++ }
      const st = fs.lstatSync(abs)
      if (st.isSymbolicLink()) { drop(); continue }
      // The reviewer cites paths in its answer: a never-share value in a name is dropped like one inside.
      if (findValue(base + '/' + r, neverShare)) { drop(); continue }
      if (st.isDirectory()) {
        if (isAgentConfig(r) || nameRefusal(inRepo + '/x')) { drop(); continue }
        walk(abs, r); continue
      }
      if (!st.isFile() || isAgentConfig(r) || nameRefusal(inRepo) || st.size > fileBytes) { drop(); continue }
      const buf = fs.readFileSync(abs)
      if (looksBinary(buf) || compressedRefusal(buf) || scanText(buf.toString('utf8'), { neverShare })) { drop(); continue }
      fs.chmodSync(abs, 0o600)
      kept.push({ path: base + '/' + r, size: st.size })
    }
    fs.chmodSync(dir, 0o700)
  }
  walk(root, '')
  return { kept, skipped }
}

const snapRoot = (root, peerKey) => path.join(root, String(peerKey).replace(/[^a-f0-9]/g, '').slice(0, 16))

// Build (or reuse) the snapshot of `folders` for one friend.
// Returns { dir, folders: [names], files, bytes, skipped, list: [{ path, size }] }.
export async function buildSnapshot (peerKey, folders, { neverShare = [], limits = {}, root = P.snapshots, home, tincanHome } = {}) {
  const cfg = loadConfig()
  const L = { maxFiles: cfg.shareMaxFiles, maxBytes: cfg.shareMaxBytes, fileBytes: cfg.shareFileBytes, ...limits }
  if (!Array.isArray(folders) || !folders.length) throw new Error('no folders are shared with this friend')
  const resolved = []
  const names = new Set()
  for (const p of folders) {
    const f = await validateShareFolder(p, { home, tincanHome })
    let head
    try { head = (await git(['-C', f.top, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim() } catch { throw new Error(`"${p}": the repository has no commits yet`) }
    f.tree = f.rel ? `HEAD:${f.rel}` : 'HEAD'
    let type = ''
    try { type = (await git(['-C', f.top, 'cat-file', '-t', f.tree])).trim() } catch {}
    if (type !== 'tree' && type !== 'commit') throw new Error(`"${p}" has no committed files (commit it first)`)
    f.head = head
    // The folder's name in the snapshot: its basename, made safe and unique.
    const base = path.basename(f.real).replace(/[^\w.-]/g, '_').replace(/^\.+/, '') || 'shared'
    let name = base; for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base}-${n}`
    names.add(name.toLowerCase()); f.name = name
    resolved.push(f)
  }
  const key = sha(JSON.stringify([SNAP_V, L, resolved.map(f => [f.real, f.head, f.name]), sha(JSON.stringify([...neverShare].sort()))])).slice(0, 24)
  const peerDir = snapRoot(root, peerKey)
  const dir = path.join(peerDir, key)
  const manifest = path.join(peerDir, key + '.json')
  const cached = readJSON(manifest, null)
  if (cached && fs.existsSync(dir)) return { ...cached, dir }

  fs.mkdirSync(peerDir, { recursive: true, mode: 0o700 })
  removeTmp(root, peerKey) // left by an earlier build for this friend that stopped half way (one build per friend at a time)
  const tmp = path.join(peerDir, 'tmp-' + crypto.randomBytes(6).toString('hex'))
  fs.mkdirSync(tmp, { mode: 0o700 })
  try {
    const list = []; let skipped = 0
    for (const f of resolved) {
      const dest = path.join(tmp, f.name)
      fs.mkdirSync(dest, { mode: 0o700 })
      skipped += await extract(f, f.name, dest, L)
      const r = prune(dest, f.name, { neverShare, fileBytes: L.fileBytes, repoRel: f.rel })
      list.push(...r.kept); skipped += r.skipped
    }
    const info = { folders: resolved.map(f => f.name), files: list.length, bytes: list.reduce((n, f) => n + f.size, 0), skipped, list }
    // Swap in whole: a reader never sees a half-built snapshot. Older snapshots for this friend go.
    for (const e of fs.readdirSync(peerDir)) if (!e.startsWith('tmp-') && e !== key && e !== key + '.json') fs.rmSync(path.join(peerDir, e), { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
    fs.renameSync(tmp, dir)
    writeJSON(manifest, info)
    return { ...info, dir }
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true })
    throw e
  }
}

// Half-built snapshots (tmp-*) of every friend. Called before a build and at daemon start; only
// one build runs per friend at a time, and builds for different friends use different folders.
export function removeTmp (root = P.snapshots, peerKey = null) {
  let peers; try { peers = peerKey ? [snapRoot(root, peerKey)] : fs.readdirSync(root).map(e => path.join(root, e)) } catch { return }
  for (const dir of peers) {
    let entries; try { entries = fs.readdirSync(dir) } catch { continue }
    for (const e of entries) if (e.startsWith('tmp-')) fs.rmSync(path.join(dir, e), { recursive: true, force: true })
  }
}

// Delete snapshots for friends who no longer have shares (shares.json edited, contact removed).
export function pruneSnapshots (keepPeerKeys, root = P.snapshots) {
  const keep = new Set([...keepPeerKeys].map(k => String(k).slice(0, 16)))
  let entries; try { entries = fs.readdirSync(root) } catch { return }
  for (const e of entries) if (!keep.has(e)) fs.rmSync(path.join(root, e), { recursive: true, force: true })
}
