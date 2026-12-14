// lib/scan.js: path safety, file collection, secret scanning, git patches. Temp dirs only.
//   node --test test/scan.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { safeRelPath, collectFiles, scanFiles, scanText, makePatch, LIMITS, isAgentConfig, nameRefusal, showName } from '../lib/scan.js'

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-scan-test-')))
after(() => fs.rmSync(ROOT, { recursive: true, force: true }))

let n = 0
const tmp = () => { const d = path.join(ROOT, 'd' + n++); fs.mkdirSync(d, { recursive: true }); return d }
const write = (dir, rel, data = 'x') => {
  const abs = path.join(dir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, data)
  return abs
}
const rels = files => files.map(f => f.rel).sort()

// ---------- safeRelPath ----------

test('safeRelPath accepts and normalizes good paths', () => {
  assert.equal(safeRelPath('a/b.txt'), 'a/b.txt')
  assert.equal(safeRelPath('./a/b'), 'a/b')
  assert.equal(safeRelPath('a/./b'), 'a/b')
  assert.equal(safeRelPath('naïve/日本語 file.md'), 'naïve/日本語 file.md')
  assert.equal(safeRelPath('.github/x.yml'), '.github/x.yml')
  assert.equal(safeRelPath('a-b/c_d'), 'a-b/c_d')
})

test('safeRelPath rejects unsafe paths', () => {
  const bad = ['', '.', './', '/etc/passwd', 'C:/x', 'c:foo', '../x', 'a/../b', 'a/..', 'a//b', 'a/', 'a\\b', 'a\u0000b',
    'a\nb', 'a\u007fb', '-rf', 'a/-b', '.git/config', 'a/.git/hooks', 'a/.GIT/x', 'x'.repeat(201), null, undefined, 5, {}]
  for (const p of bad) assert.throws(() => safeRelPath(p), undefined, JSON.stringify(p))
  assert.equal(safeRelPath('x'.repeat(200)).length, 200)
  assert.equal(safeRelPath('.gitignore'), '.gitignore') // only a .git *segment* is refused
})

// ---------- collectFiles ----------

test('collectFiles walks directories, skips .git and node_modules, relative to cwd', () => {
  const d = tmp()
  write(d, 'src/a.js'); write(d, 'src/deep/b.js'); write(d, 'README.md')
  write(d, 'src/node_modules/x/i.js'); write(d, 'src/.git/config')
  const files = collectFiles(['src', 'README.md'], { cwd: d })
  assert.deepEqual(rels(files), ['README.md', 'src/a.js', 'src/deep/b.js'])
  for (const f of files) { assert.ok(path.isAbsolute(f.abs)); assert.equal(f.size, 1) }
})

test('collectFiles accepts "." and absolute paths inside cwd', () => {
  const d = tmp()
  write(d, 'a.txt'); write(d, 'sub/b.txt')
  assert.deepEqual(rels(collectFiles(['.'], { cwd: d })), ['a.txt', 'sub/b.txt'])
  assert.deepEqual(rels(collectFiles([path.join(d, 'sub')], { cwd: d })), ['sub/b.txt'])
})

test('collectFiles uses the parent of paths outside cwd', () => {
  const d = tmp(); const other = tmp()
  write(other, 'proj/x.js'); write(other, 'solo.txt')
  assert.deepEqual(rels(collectFiles([path.join(other, 'proj'), path.join(other, 'solo.txt')], { cwd: d })), ['proj/x.js', 'solo.txt'])
})

test('collectFiles dedupes the same file and throws on colliding names', () => {
  const d = tmp(); const other = tmp()
  write(d, 'dir/a.txt'); write(other, 'a.txt'); write(d, 'a.txt')
  assert.equal(collectFiles(['dir', 'dir/a.txt', 'dir'], { cwd: d }).length, 1)
  assert.throws(() => collectFiles(['a.txt', path.join(other, 'a.txt')], { cwd: d }), /both be sent as "a.txt"/)
})

test('collectFiles skips symlinks (file, directory, loop) and reports them', () => {
  const d = tmp(); const secret = tmp()
  write(secret, 'k.txt', 'outside')
  write(d, 'real.txt')
  fs.symlinkSync(path.join(secret, 'k.txt'), path.join(d, 'link.txt'))
  fs.symlinkSync(secret, path.join(d, 'linkdir'))
  fs.mkdirSync(path.join(d, 'loop')); fs.symlinkSync('..', path.join(d, 'loop', 'up'))
  const files = collectFiles(['.'], { cwd: d })
  assert.deepEqual(rels(files), ['real.txt'])
  assert.deepEqual(files.skipped.map(s => s.rel).sort(), ['link.txt', 'linkdir', 'loop/up'])
  assert.ok(files.skipped.every(s => s.reason === 'symlink'))
  // explicitly naming a symlink or going through one is refused too
  const e1 = collectFiles(['link.txt', 'linkdir/k.txt'], { cwd: d })
  assert.equal(e1.length, 0)
  assert.equal(e1.skipped.length, 2)
  // a dangling link is not "not found"
  fs.symlinkSync('/nonexistent-zzz', path.join(d, 'dangling'))
  assert.equal(collectFiles(['dangling'], { cwd: d }).skipped[0].reason, 'symlink')
})

test('collectFiles throws for missing paths and bad input', () => {
  const d = tmp()
  assert.throws(() => collectFiles(['nope'], { cwd: d }), /not found/)
  assert.throws(() => collectFiles([], { cwd: d }), /no paths/)
  assert.throws(() => collectFiles('x', { cwd: d }), /no paths/)
  assert.throws(() => collectFiles([''], { cwd: d }), /invalid path/)
  assert.throws(() => collectFiles(['a\u0000b'], { cwd: d }), /invalid path/)
})

test('collectFiles skips unsafe names instead of failing the whole handoff', () => {
  const d = tmp()
  write(d, 'ok.txt'); write(d, '-dash.txt'); write(d, 'back\\slash.txt'); write(d, 'new\nline.txt'); write(d, 'ünï/çödé 日本.txt')
  const files = collectFiles(['.'], { cwd: d })
  assert.deepEqual(rels(files), ['ok.txt', 'ünï/çödé 日本.txt'])
  assert.equal(files.skipped.length, 3)
})

test('collectFiles enforces file count, total size and single-file size', () => {
  const d = tmp()
  for (let i = 0; i <= LIMITS.files; i++) write(d, `many/f${i}.txt`)
  assert.throws(() => collectFiles(['many'], { cwd: d }), /more than 100 files/)
  const ok = tmp()
  for (let i = 0; i < LIMITS.files; i++) write(ok, `f${i}.txt`)
  assert.equal(collectFiles(['.'], { cwd: ok }).length, LIMITS.files)

  const big = tmp()
  write(big, 'one.bin', Buffer.alloc(LIMITS.fileBytes + 1))
  assert.throws(() => collectFiles(['one.bin'], { cwd: big }), /larger than 5 MB/)
  write(big, 'edge.bin', Buffer.alloc(LIMITS.fileBytes))
  assert.equal(collectFiles(['edge.bin'], { cwd: big }).length, 1)

  const tot = tmp()
  write(tot, 'a.bin', Buffer.alloc(3 * 1024 * 1024)); write(tot, 'b.bin', Buffer.alloc(3 * 1024 * 1024))
  assert.throws(() => collectFiles(['.'], { cwd: tot }), /total size/)
})

test('collectFiles stops early on a huge directory', () => {
  const d = tmp()
  for (let i = 0; i < 150; i++) write(d, `a/f${i}.txt`)
  write(d, 'z/never.txt')
  // z comes after a alphabetically; if it were walked first the error would not be about count
  assert.throws(() => collectFiles(['.'], { cwd: d }), /more than 100 files/)
})

test('collectFiles tolerates entries that disappear or cannot be read', { skip: process.getuid?.() === 0 }, () => {
  const d = tmp()
  write(d, 'a.txt'); write(d, 'locked/x.txt')
  fs.chmodSync(path.join(d, 'locked'), 0o000)
  try {
    const files = collectFiles(['.'], { cwd: d })
    assert.deepEqual(rels(files), ['a.txt'])
    assert.match(files.skipped[0].reason, /cannot read folder/)
  } finally { fs.chmodSync(path.join(d, 'locked'), 0o700) }
})

test('collectFiles skips fifos and sockets', { skip: process.platform === 'win32' }, () => {
  const d = tmp()
  write(d, 'a.txt')
  execFileSync('mkfifo', [path.join(d, 'pipe')])
  const files = collectFiles(['.'], { cwd: d })
  assert.deepEqual(rels(files), ['a.txt'])
  assert.equal(files.skipped[0].reason, 'not a regular file')
})

// ---------- scanFiles: names ----------

const scanNames = (names, opts) => {
  const d = tmp()
  const files = names.map(r => ({ abs: write(d, r, 'hello'), rel: r, size: 5 }))
  return scanFiles(files, opts)
}

test('scanFiles refuses sensitive names, case-insensitively', () => {
  const bad = ['.env', '.env.local', '.ENV', 'app/.Env.production', 'a.pem', 'KEY.PEM', 'server.key', 'x.p12', 'x.pfx', 'id_rsa',
    'id_rsa.pub', 'id_ed25519', 'id_ecdsa', '.npmrc', '.PYPIRC', '.netrc', 'credentials', 'credentials.json', 'Credentials.yml',
    'my.keystore', '.aws/config', 'home/.ssh/known_hosts', '.AWS/x']
  const { ok, refused } = scanNames(bad)
  assert.deepEqual(ok, [])
  assert.equal(refused.length, bad.length)
  assert.ok(refused.every(r => /sensitive/.test(r.reason)))
})

test('scanFiles keeps ordinary files', () => {
  const names = ['README.md', 'src/env.js', 'environment.md', 'keys.md', 'monkey.txt', 'src/awsome.js', 'ssh.md', 'pem.txt']
  const { ok, refused } = scanNames(names)
  assert.deepEqual(refused, [])
  assert.deepEqual(rels(ok), [...names].sort())
})

// ---------- scanFiles: content ----------

const refusedFor = (content, opts) => {
  const d = tmp()
  const abs = write(d, 'f.txt', content)
  return scanFiles([{ abs, rel: 'f.txt', size: Buffer.byteLength(content) }], opts)
}

const SECRETS = {
  'private key': '-----BEGIN RSA ' + 'PRIVATE KEY-----\nabc\n',
  'openssh key': '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----',
  'pgp key': '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----',
  'plain private key': '-----BEGIN ' + 'PRIVATE KEY-----',
  aws: 'key = AKIA' + 'IOSFODNN7EXAMPLE',
  ghp: 'token ghp_' + 'a'.repeat(36),
  gho: 'gho_' + 'B'.repeat(36),
  ghs: 'ghs_' + '1'.repeat(36),
  pat: 'github_pat_' + 'x'.repeat(40),
  slack: 'xoxb-' + '1234567890-abcdefghij',
  google: 'AIza' + 'a'.repeat(35),
  openai: 'sk-proj-' + 'aB3'.repeat(10),
  anthropic: 'sk-ant-api03-' + 'Ab_-'.repeat(10),
  stripe: 'sk_live_' + 'a'.repeat(24)
}

for (const [name, text] of Object.entries(SECRETS)) {
  test(`scanFiles refuses content with a ${name}`, () => {
    const { ok, refused } = refusedFor('line one\n' + text + '\nline three')
    assert.equal(ok.length, 0)
    assert.match(refused[0].reason, /^contains /)
    assert.ok(!refused[0].reason.includes(text.slice(-12)), 'reason must not echo the secret')
    assert.ok(scanText(text))
  })
}

test('scanFiles does not flag lookalikes', () => {
  const fine = ['task-' + 'a'.repeat(30), 'disk-' + 'b'.repeat(30), 'sk-short', 'AKIA123', 'ghp_short', 'sk_test_' + 'a'.repeat(24),
    '-----BEGIN CERTIFICATE-----', 'AIza' + 'a'.repeat(10)]
  for (const t of fine) assert.equal(scanText(t), null, t)
})

test('scanFiles catches a never-share value, case-insensitively, without echoing it', () => {
  const { refused } = refusedFor('my project is Moonshot-Delta ok', { neverShare: ['moonshot-delta'] })
  assert.equal(refused.length, 1)
  assert.ok(!refused[0].reason.toLowerCase().includes('moonshot'))
  assert.equal(refusedFor('nothing here', { neverShare: ['moonshot-delta'] }).ok.length, 1)
})

test('neverShare ignores empty, blank and non-string values', () => {
  assert.equal(scanText('anything at all', { neverShare: ['', '   ', null, 5, undefined] }), null)
  assert.equal(scanText('anything', { neverShare: 'anything' }), null) // not an array
  assert.equal(scanText('a PADDED value', { neverShare: ['  padded value '] }) !== null, true)
})

test('scanFiles scans binary and UTF-16 files too, and keeps size limits', () => {
  const d = tmp()
  const clean = write(d, 'img.bin', Buffer.from([0, 1, 2, 3, 255, 254, 0, 7]))
  assert.equal(scanFiles([{ abs: clean, rel: 'img.bin', size: 8 }]).ok.length, 1)
  const bin = Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.from('AKIA' + 'IOSFODNN7EXAMPLE')])
  const abs = write(d, 'key.bin', bin)
  assert.equal(scanFiles([{ abs, rel: 'key.bin', size: bin.length }]).ok.length, 0, 'a key inside a binary file is found')
  const u16 = write(d, 'notes.txt', Buffer.from('aws AKIA' + 'IOSFODNN7EXAMPLE', 'utf16le'))
  assert.match(scanFiles([{ abs: u16, rel: 'notes.txt', size: 1 }]).refused[0].reason, /AWS/)
  const zw = write(d, 'zw.txt', 'AKIAIOSF\u200BODNN7EXAMPLE')
  assert.equal(scanFiles([{ abs: zw, rel: 'zw.txt', size: 1 }]).ok.length, 0, 'a key split by an invisible character is found')
  const huge = write(d, 'huge.bin', Buffer.alloc(LIMITS.fileBytes + 10))
  const r2 = scanFiles([{ abs: huge, rel: 'huge.bin', size: 1 }]) // the lying size must not matter
  assert.equal(r2.ok.length, 0)
  assert.match(r2.refused[0].reason, /larger than 5 MB/)
})

test('scanFiles handles empty files, vanished files and unreadable files', { skip: process.getuid?.() === 0 }, () => {
  const d = tmp()
  const empty = write(d, 'empty.txt', '')
  const locked = write(d, 'locked.txt', 'hi'); fs.chmodSync(locked, 0o000)
  const r = scanFiles([
    { abs: empty, rel: 'empty.txt', size: 0 },
    { abs: path.join(d, 'gone.txt'), rel: 'gone.txt', size: 1 },
    { abs: locked, rel: 'locked.txt', size: 2 }
  ])
  fs.chmodSync(locked, 0o600)
  assert.deepEqual(rels(r.ok), ['empty.txt'])
  assert.equal(r.refused.find(x => x.rel === 'gone.txt').reason, 'disappeared')
  assert.match(r.refused.find(x => x.rel === 'locked.txt').reason, /unreadable/)
})

test('scanFiles refuses a file swapped for a symlink after collection', () => {
  const d = tmp(); const other = tmp()
  const target = write(other, 'target.txt', 'fine')
  const abs = path.join(d, 'a.txt')
  fs.symlinkSync(target, abs)
  const r = scanFiles([{ abs, rel: 'a.txt', size: 4 }])
  assert.equal(r.ok.length, 0)
  assert.equal(r.refused[0].reason, 'symlink')
})

test('scanFiles refuses unsafe and duplicate rel paths from callers', () => {
  const d = tmp()
  const abs = write(d, 'a.txt')
  const r = scanFiles([
    { abs, rel: '../a.txt', size: 1 },
    { abs, rel: 'a.txt', size: 1 },
    { abs, rel: './a.txt', size: 1 },
    { abs, rel: '.git/x', size: 1 },
    { abs, rel: 5, size: 1 },
    null
  ])
  assert.deepEqual(r.ok.map(f => f.rel), ['a.txt'])
  assert.equal(r.refused.length, 5)
  assert.ok(r.refused.some(x => x.reason === 'duplicate path'))
})

test('scanFiles with empty input', () => {
  assert.deepEqual(scanFiles([]), { ok: [], refused: [] })
  assert.deepEqual(scanFiles(undefined), { ok: [], refused: [] })
})

test('scanFiles reports the real size read, not the claimed one', () => {
  const d = tmp()
  const abs = write(d, 'a.txt', 'hello')
  assert.equal(scanFiles([{ abs, rel: 'a.txt', size: 999 }]).ok[0].size, 5)
})

// ---------- scanText ----------

test('scanText returns null for clean text and handles odd input', () => {
  assert.equal(scanText('just some prose'), null)
  assert.equal(scanText(''), null)
  assert.equal(scanText(null), null)
  assert.equal(scanText(undefined, {}), null)
  assert.equal(typeof scanText('ghp_' + 'a'.repeat(36)), 'string')
})

// ---------- makePatch ----------

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
function repo ({ commit = true } = {}) {
  const d = tmp()
  git(d, 'init', '-q', '-b', 'main')
  git(d, 'config', 'user.email', 'test@example.com')
  git(d, 'config', 'user.name', 'Test')
  git(d, 'config', 'commit.gpgsign', 'false')
  if (commit) { write(d, 'a.txt', 'one\n'); git(d, 'add', '.'); git(d, 'commit', '-q', '-m', 'init') }
  return d
}
const commitAll = (d, msg = 'c') => { git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', msg) }

test('makePatch: branch commits, uncommitted and untracked changes all appear', async () => {
  const d = repo()
  git(d, 'checkout', '-q', '-b', 'feature')
  write(d, 'b.txt', 'committed\n'); commitAll(d)
  write(d, 'a.txt', 'one\ntwo\n') // uncommitted edit
  write(d, 'new/c.txt', 'untracked\n') // untracked
  const r = await makePatch(d)
  assert.equal(r.base, 'main'); assert.equal(r.head, 'feature')
  assert.deepEqual([...r.files].sort(), ['a.txt', 'b.txt', 'new/c.txt'])
  assert.match(r.patch, /\+committed/); assert.match(r.patch, /\+two/); assert.match(r.patch, /\+untracked/)
  assert.match(r.patch, /^diff --git a\/a\.txt b\/a\.txt/m)
  // the patch applies cleanly to a pristine checkout of main
  const fresh = repo()
  const pf = path.join(ROOT, 'p' + n++ + '.patch'); fs.writeFileSync(pf, r.patch)
  git(fresh, 'apply', '--check', pf)
})

test('makePatch: works from a subdirectory of the repo', async () => {
  const d = repo()
  write(d, 'sub/x.txt', 'x\n')
  const r = await makePatch(path.join(d, 'sub'))
  assert.deepEqual(r.files, ['sub/x.txt'])
})

test('makePatch: excludes sensitive-named files from patch and file list', async () => {
  const d = repo()
  write(d, '.env', 'DB=1\n'); write(d, 'cfg/.ENV.local', 'x\n'); write(d, 'k.pem', 'x\n'); write(d, 'id_rsa', 'x\n')
  write(d, 'ok.txt', 'fine\n')
  git(d, 'add', '-f', '.env', 'cfg/.ENV.local', 'k.pem') // tracked ones must be excluded too
  const r = await makePatch(d)
  assert.deepEqual(r.files, ['ok.txt'])
  assert.ok(!/\.env|\.pem|id_rsa/i.test(r.patch))
})

test('makePatch: refuses a secret in the patch without echoing it', async () => {
  const d = repo()
  const key = 'AKIA' + 'IOSFODNN7EXAMPLE'
  write(d, 'conf.js', `const k = '${key}'\n`)
  await assert.rejects(makePatch(d), err => /AWS access key/.test(err.message) && !err.message.includes(key))
})

test('makePatch: a secret that is being removed is still refused', async () => {
  const d = repo({ commit: false })
  write(d, 'a.txt', 'token ghp_' + 'a'.repeat(36) + '\n'); commitAll(d)
  fs.writeFileSync(path.join(d, 'a.txt'), 'clean\n')
  await assert.rejects(makePatch(d), /GitHub token/)
})

test('makePatch: neverShare values are refused', async () => {
  const d = repo()
  write(d, 'n.txt', 'codename Bluebird\n')
  await assert.rejects(makePatch(d, { neverShare: ['bluebird'] }), /never share/)
  assert.ok((await makePatch(d, { neverShare: ['other'] })).patch)
})

test('makePatch: not a git repo, missing folder, file instead of folder', async () => {
  const d = tmp()
  await assert.rejects(makePatch(d), /not a git repository/)
  await assert.rejects(makePatch(path.join(d, 'nope')), /folder not found/)
  const f = write(d, 'f.txt')
  await assert.rejects(makePatch(f), /not a folder/)
})

test('makePatch: repo with no commits', async () => {
  const d = repo({ commit: false })
  write(d, 'a.txt')
  await assert.rejects(makePatch(d), /no commits/)
})

test('makePatch: base branch missing, falls back to master and origin/<base>', async () => {
  const d = repo()
  write(d, 'x.txt', 'x\n')
  await assert.rejects(makePatch(d, { base: 'develop' }), /base branch not found \(tried develop, origin\/develop, master\)/)
  git(d, 'branch', '-m', 'main', 'master'); git(d, 'checkout', '-q', '-b', 'topic')
  assert.equal((await makePatch(d)).base, 'master') // 'main' is gone, master is the fallback
  // origin/<base>
  const d2 = repo()
  git(d2, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
  write(d2, 'y.txt', 'y\n')
  assert.equal((await makePatch(d2, { base: 'trunk' })).base, 'origin/trunk')
})

test('makePatch: rejects option-looking and malformed base names', async () => {
  const d = repo()
  write(d, 'x.txt')
  for (const b of ['--output=/tmp/x', '-p', '', 'a b', 'a\nb', null]) await assert.rejects(makePatch(d, { base: b }), /invalid base/)
})

test('makePatch: empty diff', async () => {
  const d = repo()
  await assert.rejects(makePatch(d), /no changes against main/)
  // only an excluded file changed: still empty
  write(d, '.env', 'x')
  await assert.rejects(makePatch(d), /no changes/)
})

test('makePatch: detached HEAD reports the commit', async () => {
  const d = repo()
  git(d, 'checkout', '-q', '-b', 'topic')
  write(d, 'b.txt', 'b\n'); commitAll(d)
  const sha = git(d, 'rev-parse', 'HEAD').trim()
  git(d, 'checkout', '-q', '--detach')
  const r = await makePatch(d)
  assert.equal(r.head, sha)
  assert.deepEqual(r.files, ['b.txt'])
})

test('makePatch: patch over the size limit', async () => {
  const d = repo()
  const chunk = 'a line of text here\n'.repeat(120000) // ~2.4 MB per file, 3 files > 5 MB patch
  for (const i of [1, 2, 3]) write(d, `big${i}.txt`, chunk)
  await assert.rejects(makePatch(d), /patch is larger than 5 MB/)
})

test('makePatch: deleted files and binary files are listed', async () => {
  const d = repo()
  fs.rmSync(path.join(d, 'a.txt'))
  write(d, 'img.bin', Buffer.from([0, 1, 2, 3, 255]))
  const r = await makePatch(d)
  assert.deepEqual([...r.files].sort(), ['a.txt', 'img.bin'])
  assert.match(r.patch, /deleted file mode/)
})

test('makePatch: unicode names, and untracked symlinks are not sent', async () => {
  const d = repo()
  write(d, 'dossié/日本.txt', 'x\n')
  fs.symlinkSync('/etc/hosts', path.join(d, 'sneaky'))
  const r = await makePatch(d)
  assert.deepEqual(r.files, ['dossié/日本.txt'])
  assert.ok(!r.patch.includes('/etc/hosts'))
})

test('makePatch: gitignored files are not sent', async () => {
  const d = repo()
  write(d, '.gitignore', 'secret-notes.txt\n'); write(d, 'secret-notes.txt', 'hi')
  const r = await makePatch(d)
  assert.deepEqual(r.files, ['.gitignore'])
})

test('makePatch: user diff config cannot change the patch format', async () => {
  const d = repo()
  git(d, 'config', 'diff.noprefix', 'true'); git(d, 'config', 'diff.external', 'false'); git(d, 'config', 'diff.renames', 'copies')
  write(d, 'a.txt', 'one\nmore\n')
  const r = await makePatch(d)
  assert.match(r.patch, /^diff --git a\/a\.txt b\/a\.txt/m)
})

test('annotatePatch numbers kept and added lines with their new-file line', async () => {
  const { annotatePatch } = await import('../lib/scan.js')
  const out = annotatePatch('diff --git a/p.js b/p.js\n--- a/p.js\n+++ b/p.js\n@@ -10,3 +10,4 @@ fn\n+// new\n keep\n-old\n+new\n same\ndiff --git a/q.js b/q.js\n@@ -1 +1 @@\n-a\n+b')
  const lines = out.split('\n')
  assert.equal(lines[4], '   10 +// new')
  assert.equal(lines[5], '   11  keep')
  assert.equal(lines[6], '      -old')
  assert.equal(lines[7], '   12 +new')
  assert.equal(lines[8], '   13  same')
  assert.equal(lines.at(-1), '    1 +b')
})

test('a single file inside a credentials folder is refused by its real location', () => {
  const d = tmp()
  fs.mkdirSync(path.join(d, '.aws'))
  const abs = write(d, '.aws/config', '[default]\nregion = x\n')
  const files = collectFiles([abs], { cwd: d })
  const r = scanFiles(files)
  assert.equal(r.ok.length, 0)
  assert.match(r.refused[0].reason, /sensitive folder/)
})

// ---------- v0.7 review fixes ----------
// Secret-shaped fixtures are split with + so the pre-commit secret check passes on this file.

test('safeRelPath refuses control, line-separator and bidi characters; showName escapes them (Fable #15, tester T8)', () => {
  for (const ch of ['‮', '⁦', '\u0085', '\u009b', ' ', ' ', '​', '﻿', '\n', '\r']) {
    assert.throws(() => safeRelPath('a' + ch + 'b.txt'), /control or invisible/, JSON.stringify(ch))
  }
  assert.equal(safeRelPath('café/naïve.txt'), 'café/naïve.txt')
  assert.equal(showName('evil‮txt.exe\nNot sent: fake'), 'evil\\u202etxt.exe\\u000aNot sent: fake')
  assert.equal(showName('x'.repeat(500)).length, 200)
})

test('agent and tool config is recognised, also through Unicode folding (Fable #15, tester T6)', () => {
  for (const p of ['.cursorrules', 'sub/GEMINI.md', '.codex/config.toml', '.windsurfrules', '.aider.conf.yml', '.claude-plugin/plugin.json',
    '.yarnrc.yml', '.npmrc', '.gemini/settings.json', 'CLAUDE.md', '.mcp.json', '.claude/settings.json', '.github/workflows/x.yml']) {
    assert.ok(isAgentConfig(p), p)
  }
  // ſ (long s) folds to s and the Kelvin sign to k on a case-insensitive disk.
  for (const p of ['.mcp.jſon', 'AGENTſ.md', '.claude/Keys', 'CLAUDE.ｍd']) assert.ok(isAgentConfig(p), JSON.stringify(p))
  for (const p of ['src/app.js', 'README.md', 'docs/claude-notes.md', 'mcp.json.example']) assert.ok(!isAgentConfig(p), p)
})

test('more credential files and secret shapes are refused (tester T7)', () => {
  for (const n of ['.git-credentials', 'x/.pgpass', 'kubeconfig', 'credentials']) assert.ok(nameRefusal(n), n)
  assert.equal(scanText('aws_secret_access_key = ' + 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY1'), 'an AWS secret access key')
  assert.equal(scanText('url: https://deploy:' + 'hunter2secret@git.example.com/repo.git'), 'a URL with a password')
  assert.equal(scanText('postgres://app:' + 's3cr3t-Pw@db.internal:5432/app'), 'a URL with a password')
  // Placeholders in docs are fine.
  for (const t of ['https://user:password@example.com', 'postgres://u:${DB_PASS}@db/x', 'https://me:<token>@host', 'https://a:****@h', 'http://example.com/a@b']) assert.equal(scanText(t), null, t)
})

// v0.7.1 F11: key patterns that read ordinary code as a key.
test('key patterns: a CSS class or a local dev URL is not a key; real ones still are', () => {
  for (const t of ['<div class="sk-loading-spinner-container-large">', 'postgres://postgres:postgres@localhost', 'mysql://root:root@127.0.0.1/db',
    'postgres://app:postgres@db', 'https://guest:guest@host', 'redis://admin:admin@cache']) assert.equal(scanText(t), null, t)
  assert.equal(scanText('key ' + 'sk-ant-api03-' + 'Ab_-'.repeat(10)), 'an API key (sk-...)')
  assert.equal(scanText('postgres://app:' + 'Xk9!q@db'), 'a URL with a password')
})

test('scanFiles returns the hash of the bytes it scanned (Fable #18)', async () => {
  const d = tmp()
  const abs = write(d, 'a.txt', 'hello')
  const { ok } = scanFiles([{ rel: 'a.txt', abs }])
  const crypto = await import('node:crypto')
  assert.equal(ok[0].sha256, crypto.createHash('sha256').update('hello').digest('hex'))
})

// ---------- v0.7.1 review fixes ----------

// Names every check must refuse: credential folders and files, *.env, and compressed archives.
const REFUSED_NAMES = ['.git-credentials', 'x/.pgpass', 'kubeconfig', '.gnupg/pubring.kbx', 'k/.kube/config', '.docker/config.json',
  '.azure/accessTokens.json', '.config/gcloud/application_default_credentials.json', 'app/.config/gh/hosts.yml',
  'application_default_credentials.json', 'prod.env', 'deploy/Staging.ENV', '.env.local', 'backup.zip', 'dump.tar.gz', 'site.tgz',
  'x.7z', 'x.rar', 'lib.jar', 'data.bz2', 'data.xz', 'id_ed25519.pub', 'server.pem']

test('nameRefusal: *.env, credential folders and compressed archives are refused; plain names are not', () => {
  for (const n of REFUSED_NAMES) assert.ok(nameRefusal(n), n)
  assert.match(nameRefusal('a/backup.ZIP'), /compressed archive \(\*\.zip\)/)
  assert.match(nameRefusal('prod.env'), /sensitive file name \(\*\.env\)/)
  assert.match(nameRefusal('.config/gcloud/x'), /sensitive folder \(\.config\/gcloud\/\)/)
  for (const n of ['src/env.js', 'environment.md', 'my.env.example.md', 'notes.tar', '.config/app.json', 'gcloud/readme.md', 'zipper.js', 'archive/readme.md']) {
    assert.equal(nameRefusal(n), null, n)
  }
})

test('makePatch leaves out exactly what nameRefusal refuses, tracked or untracked (one list)', async () => {
  const d = repo()
  git(d, 'checkout', '-q', '-b', 'feature')
  const keep = ['src/app.js', 'notes.tar']
  for (const n of [...REFUSED_NAMES, ...keep]) write(d, n, 'content of ' + n + '\n')
  commitAll(d) // committed on the branch: excluded by the pathspec
  for (const n of REFUSED_NAMES) write(d, 'new/' + n, 'untracked ' + n + '\n') // untracked: excluded by nameRefusal
  write(d, 'new/ok.txt', 'fine\n')
  const r = await makePatch(d)
  assert.deepEqual([...r.files].sort(), [...keep, 'new/ok.txt'].sort())
  for (const n of REFUSED_NAMES) assert.ok(!r.patch.includes('content of ' + n) && !r.patch.includes('untracked ' + n), n)
})

test('scanFiles refuses archives by name and compressed data by its first bytes', () => {
  const d = tmp()
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('packed stuff')])
  const gz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3])
  const files = [
    { abs: write(d, 'backup.zip', 'x'), rel: 'backup.zip' },
    { abs: write(d, 'notes.txt', zip), rel: 'notes.txt' }, // a zip renamed to .txt
    { abs: write(d, 'report.docx', zip), rel: 'report.docx' }, // office files are zip containers
    { abs: write(d, 'data.bin', gz), rel: 'data.bin' },
    { abs: write(d, 'prod.env', 'A=1'), rel: 'prod.env' },
    { abs: write(d, 'plain.tar', 'ustar contents are scanned as they are'), rel: 'plain.tar' }
  ]
  const { ok, refused } = scanFiles(files)
  assert.deepEqual(rels(ok), ['plain.tar'])
  const why = Object.fromEntries(refused.map(r => [r.rel, r.reason]))
  assert.match(why['backup.zip'], /compressed archive/)
  assert.match(why['notes.txt'], /compressed data \(zip\)/)
  assert.match(why['report.docx'], /compressed data \(zip\)/)
  assert.match(why['data.bin'], /compressed data \(gzip\)/)
  assert.match(why['prod.env'], /sensitive file name/)
})

test('makePatch stops early on too many untracked files, before running git for each', async () => {
  const d = repo()
  for (let i = 0; i < LIMITS.files + 50; i++) write(d, `many/f${i}.txt`, 'x\n')
  const t = Date.now()
  await assert.rejects(makePatch(d), new RegExp(`more than ${LIMITS.files} files changed`))
  assert.ok(Date.now() - t < 30000)
})

test('makePatch stops as soon as the running patch is over the limit', async () => {
  const d = repo()
  const chunk = 'a line of text here\n'.repeat(70000) // ~1.4 MB each; the 4th file passes 5 MB
  for (let i = 0; i < 20; i++) write(d, `big${String(i).padStart(2, '0')}.txt`, chunk)
  await assert.rejects(makePatch(d), /patch is larger than 5 MB/)
})

test('scanText: invisible format characters and fullwidth forms do not hide a key', () => {
  const key = 'AKIA' + 'IOSFODNN7EXAMPLE'
  assert.equal(scanText(key.slice(0, 6) + '‎' + key.slice(6)), 'an AWS access key id', 'LRM inside')
  assert.equal(scanText(key.slice(0, 6) + '\u{e0041}' + key.slice(6)), 'an AWS access key id', 'tag character inside')
  assert.equal(scanText('ｇｈｐ_' + 'a'.repeat(36)), 'a GitHub token', 'fullwidth prefix')
})

test('redactValues and findValue: lookalikes are cut from text, the rest stays as written', async () => {
  const { redactValues, findValue } = await import('../lib/scan.js')
  const v = ['4821', 'Moonshot-Delta']
  assert.equal(redactValues('pin ４８２１, code moon​shot delta, café', v), 'pin [withheld], code [withheld], café')
  assert.equal(redactValues('nothing here', v), 'nothing here')
  assert.equal(redactValues('x', []), 'x')
  assert.equal(findValue('MOONSHOT_DELTA', v), 'Moonshot-Delta')
  assert.equal(findValue('a 148210 b', v), null)
  // Whole-text and one-character-at-a-time folding agree (Greek final sigma lowercases by context).
  assert.equal(findValue('ΣΟΦΟΣ', ['σοφοσ']), 'σοφοσ')
  assert.equal(redactValues('name ΣΟΦΟΣ.', ['σοφος']), 'name [withheld].')
})

// ---------- v0.7 review (second round) ----------

// #5: a file's path is sent too, so a never-share value in a name is refused like one in the contents.
test('scanFiles and makePatch refuse a never-share value in a file or folder name, without naming the value', async () => {
  const d = tmp()
  const files = [{ rel: 'ORANGE-77-notes.txt', abs: write(d, 'ORANGE-77-notes.txt', 'plain text\n') },
    { rel: 'orange 77/a.txt', abs: write(d, 'orange 77/a.txt', 'plain\n') },
    { rel: 'ok.txt', abs: write(d, 'ok.txt', 'plain\n') }]
  const r = scanFiles(files, { neverShare: ['ORANGE-77'] })
  assert.deepEqual(r.ok.map(f => f.rel), ['ok.txt'])
  assert.equal(r.refused.length, 2)
  for (const x of r.refused) assert.equal(x.reason, 'name contains a value you marked as never share')
  const g = repo()
  write(g, 'Orange_77.md', 'nothing secret inside\n')
  await assert.rejects(makePatch(g, { neverShare: ['ORANGE-77'] }), (e) => /never share/.test(e.message) && !/orange/i.test(e.message))
})

// #9: more agent and tool config files and folders.
test('agent config: Cline, Roo, Zed, Cargo, pnpm, opencode and friends are recognised', () => {
  for (const p of ['.clinerules', '.clinerules/rules.md', '.roo/rules/a.md', '.roomodes', '.zed/settings.json', '.cargo/config.toml', 'sub/.cargo/config',
    '.pnpmfile.cjs', 'opencode.json', 'opencode.jsonc', '.opencode/agent.md', '.continue/config.yaml', '.aider.conf.yml', '.github/copilot-instructions.md',
    '.vscode/settings.json', '.idea/workspace.xml', '.envrc', '.tool-versions', '.npmrc', '.yarnrc.yml', '.yarn/plugins/x.cjs', '.kiro/steering/a.md',
    '.amazonq/rules/a.md', '.junie/guidelines.md', '.goosehints', '.rules', 'bunfig.toml', '.pre-commit-config.yaml']) {
    assert.ok(isAgentConfig(p), p)
  }
  for (const p of ['src/cargo.rs', 'docs/roo.md', 'opencode.md', 'rules.txt', 'zed.js']) assert.ok(!isAgentConfig(p), p)
})

// #11: findValue and redactValues match without a regex per value, with the same answers as the
// rules written as regexes: under 4 letters/digits, as written and standing alone; no digit, whole
// words in order with separators between; with a digit, any separators, and under 6 not running
// into another digit.
test('findValue and redactValues agree with the regex rules on random text', async () => {
  const { findValue, redactValues, foldText } = await import('../lib/scan.js')
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const alone = (src) => '(?<![\\p{L}\\p{N}])' + src + '(?![\\p{L}\\p{N}])'
  const ref = (text, value) => {
    const v = foldText(value.trim())
    const words = v.match(/[\p{L}\p{N}]+/gu) || []
    const chars = [...words.join('')]
    let src
    if (chars.length < 4) src = alone(esc(v))
    else if (!/\p{N}/u.test(v)) src = alone(words.map(esc).join('[^\\p{L}\\p{N}]+'))
    else {
      src = chars.map(esc).join('[^\\p{L}\\p{N}]*')
      if (chars.length < 6) src = '(?<!\\p{N})' + src + '(?!\\p{N})'
    }
    return new RegExp(src, 'u').test(foldText(text))
  }
  const alphabet = ['4', '8', '2', '1', 'a', 'b', 'a', 'b', ' ', ' ', '-', '_', '​', '٤', 'Ａ', 'é', '😀', '.', 'x']
  let seed = 7
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
  const str = (len) => Array.from({ length: len }, () => alphabet[rnd(alphabet.length)]).join('')
  const values = ['4821', '48', 'ab', 'a-b', '48a21', 'aaaa', 'ab ba', 'abab', 'a.b.a.b', '4821ab', 'ab 4821 x', '😀a', 'x.x', '٤8', 'b48']
  const hits = new Set()
  for (let i = 0; i < 4000; i++) {
    const text = str(1 + rnd(30))
    for (const v of values) {
      const want = ref(text, v)
      if (want) hits.add(v)
      assert.equal(findValue(text, [v]) === v, want, JSON.stringify([text, v]))
      assert.equal(redactValues(text, [v]) !== text, want, 'redact ' + JSON.stringify([text, v]))
    }
  }
  assert.ok(hits.size >= 10, 'the random texts hit most values: ' + [...hits])
})

test('findValue stays fast on a big text full of digits and separators', async () => {
  const { findValue } = await import('../lib/scan.js')
  // ~5 MB of digits, other-script digits and separators: with one regex per value this took
  // over 20 seconds for 40 values.
  const text = '4 ٤ 4-4​'.repeat(500000)
  const values = Array.from({ length: 40 }, (_, i) => '4444' + String(i).padStart(4, '0') + 'zz')
  // CPU time, not the wall clock: the suite runs in parallel, and a busy machine is not slow code.
  const t0 = process.cpuUsage()
  assert.equal(scanText(text, { neverShare: values }), null)
  assert.equal(findValue(text, [...values, '4444']), '4444')
  const u = process.cpuUsage(t0); const ms = (u.user + u.system) / 1000
  assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms of CPU`)
})
