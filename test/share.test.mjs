// Shared folders ("ask the codebase"): the shares file, folder checks, and the committed-only
// snapshot. Offline; everything lives in throwaway temp folders and temp git repos.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-share-')))
process.env.TINCAN_HOME = path.join(root, 'home')
fs.mkdirSync(process.env.TINCAN_HOME, { recursive: true })
after(() => fs.rmSync(root, { recursive: true, force: true }))

const { loadShares, sharesFor, removeShare, revokeFor, validateShareFolder, validShares, badShareText, buildSnapshot, pruneSnapshots, expandHome } = await import('../lib/share.js')
const { P, writeJSON, renameContact, loadContacts, ensureDirs } = await import('../lib/store.js')
ensureDirs()

const PEER = 'ab'.repeat(32)
const fakeHome = path.join(root, 'user') // stands in for the home folder in the folder checks
fs.mkdirSync(fakeHome)
const AWS_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP'

let n = 0
function repo (files, { ignore = '', commit = true } = {}) {
  const dir = path.join(fakeHome, 'code', 'r' + (++n))
  fs.mkdirSync(dir, { recursive: true })
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' })
  git('init', '-q'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T')
  if (ignore) fs.writeFileSync(path.join(dir, '.gitignore'), ignore)
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    if (typeof body === 'object' && !Buffer.isBuffer(body)) fs.symlinkSync(body.link, path.join(dir, rel))
    else fs.writeFileSync(path.join(dir, rel), body)
  }
  if (commit) { git('add', '-A'); git('commit', '-qm', 'init') }
  return { dir, git }
}

const opts = (extra = {}) => ({ root: path.join(root, 'snaps'), home: fakeHome, ...extra })
const files = (snap) => snap.list.map(f => f.path).sort()

test('snapshot has committed files only: no ignored, no uncommitted edits', async () => {
  const r = repo({ 'src/config.js': 'export const ORDER_TIMEOUT_MS = 4200\n', 'README.md': 'hi\n', '.env': 'TOKEN=x\n', 'secrets.txt': 'canary\n' }, { ignore: ['.env', 'secrets.txt'].join('\n') + '\n' })
  fs.writeFileSync(path.join(r.dir, 'src/config.js'), 'export const ORDER_TIMEOUT_MS = 9999 // not committed\n')
  fs.writeFileSync(path.join(r.dir, 'new.js'), 'untracked\n')
  const snap = await buildSnapshot(PEER, [r.dir], opts())
  const name = path.basename(r.dir)
  assert.deepEqual(files(snap), [`${name}/.gitignore`, `${name}/README.md`, `${name}/src/config.js`])
  assert.equal(fs.readFileSync(path.join(snap.dir, name, 'src/config.js'), 'utf8'), 'export const ORDER_TIMEOUT_MS = 4200\n')
  assert.equal(fs.existsSync(path.join(snap.dir, name, '.env')), false)
  assert.equal(fs.existsSync(path.join(snap.dir, name, 'secrets.txt')), false)
  assert.deepEqual(snap.folders, [name])
  assert.equal(fs.statSync(snap.dir).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(snap.dir, name, 'README.md')).mode & 0o777, 0o600)
})

test('links, agent config, private names, secrets, never-share values, binaries and big files are removed', async () => {
  const r = repo({
    'ok.js': 'fine\n',
    'link.js': { link: '/etc/passwd' },
    '.claude/settings.json': '{}',
    '.mcp.json': '{}',
    'CLAUDE.md': 'rules\n',
    'docs/AGENTS.md': 'rules\n',
    'id_rsa': 'key\n',
    'cert.pem': 'x\n',
    '.ssh/config': 'Host x\n',
    'aws.txt': `key = ${AWS_KEY}\n`,
    'notes.txt': 'the code word is ORANGE-WALRUS-77\n',
    'logo.png': Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]),
    'big.txt': 'x'.repeat(2048)
  })
  const snap = await buildSnapshot(PEER, [r.dir], opts({ neverShare: ['ORANGE-WALRUS-77'], limits: { fileBytes: 1024 } }))
  const name = path.basename(r.dir)
  assert.deepEqual(files(snap), [`${name}/ok.js`])
  assert.ok(snap.skipped >= 10, 'skipped count: ' + snap.skipped)
  const all = fs.readdirSync(snap.dir, { recursive: true }).map(String)
  for (const bad of ['link.js', '.claude', '.mcp.json', 'CLAUDE.md', 'AGENTS.md', 'id_rsa', 'cert.pem', '.ssh', 'aws.txt', 'notes.txt', 'logo.png', 'big.txt']) {
    assert.ok(!all.some(f => f.endsWith(bad)), bad + ' must not be in the snapshot')
  }
})

test('a never-share value in a file or folder name keeps it out of the snapshot (v0.7 review #5)', async () => {
  const r = repo({ 'ok.js': 'fine\n', 'ORANGE-WALRUS-77-notes.txt': 'plain\n', 'orange walrus 77/a.js': 'plain\n' })
  const snap = await buildSnapshot(PEER, [r.dir], opts({ neverShare: ['ORANGE-WALRUS-77'] }))
  assert.deepEqual(files(snap), [`${path.basename(r.dir)}/ok.js`])
  assert.ok(!fs.readdirSync(snap.dir, { recursive: true }).map(String).some(f => /walrus/i.test(f)))
})

test('a subfolder shares only that subfolder; duplicate names get -2', async () => {
  const a = repo({ 'api/server.js': 'a\n', 'other/secret.js': 'canary-outside\n' })
  const b = repo({ 'api/client.js': 'b\n' })
  const snap = await buildSnapshot(PEER, [path.join(a.dir, 'api'), path.join(b.dir, 'api')], opts())
  assert.deepEqual(snap.folders, ['api', 'api-2'])
  assert.deepEqual(files(snap), ['api-2/client.js', 'api/server.js'])
})

test('file and byte caps per folder stop with a clear error and leave nothing behind', async () => {
  const many = {}; for (let i = 0; i < 12; i++) many[`f${i}.txt`] = 'x\n'
  const r = repo(many)
  await assert.rejects(buildSnapshot(PEER, [r.dir], opts({ limits: { maxFiles: 10 } })), /12 committed files .*limit is 10.*narrower/)
  const big = repo({ 'a.txt': 'y'.repeat(3000), 'b.txt': 'y'.repeat(3000) })
  await assert.rejects(buildSnapshot(PEER, [big.dir], opts({ limits: { maxBytes: 4000 } })), /MB of committed files/)
  const peerDir = path.join(root, 'snaps', PEER.slice(0, 16))
  assert.ok(!fs.readdirSync(peerDir).some(e => e.startsWith('tmp-')), 'no half-built snapshot left')
})

test('cache: reused while HEAD and never-share values are unchanged, rebuilt otherwise', async () => {
  const r = repo({ 'a.js': 'one\n' })
  const s1 = await buildSnapshot(PEER, [r.dir], opts())
  const s2 = await buildSnapshot(PEER, [r.dir], opts())
  assert.equal(s2.dir, s1.dir)
  fs.writeFileSync(path.join(r.dir, 'a.js'), 'two\n'); r.git('commit', '-qam', 'two')
  const s3 = await buildSnapshot(PEER, [r.dir], opts())
  assert.notEqual(s3.dir, s1.dir)
  assert.equal(fs.existsSync(s1.dir), false, 'the old snapshot for this friend is deleted')
  assert.equal(fs.readFileSync(path.join(s3.dir, path.basename(r.dir), 'a.js'), 'utf8'), 'two\n')
  const s4 = await buildSnapshot(PEER, [r.dir], opts({ neverShare: ['something-new-1'] }))
  assert.notEqual(s4.dir, s3.dir)
})

test('folder checks: non-git, empty repo, home, Tincan data, credential folders, missing, relative', async () => {
  const plain = path.join(fakeHome, 'plain'); fs.mkdirSync(plain)
  await assert.rejects(validateShareFolder(plain, { home: fakeHome }), /not inside a git repository/)
  const empty = repo({}, { commit: false })
  await assert.rejects(buildSnapshot(PEER, [empty.dir], opts()), /no commits yet/)
  await assert.rejects(validateShareFolder(fakeHome, { home: fakeHome }), /home folder/)
  await assert.rejects(validateShareFolder('~', { home: fakeHome }), /home folder/)
  await assert.rejects(validateShareFolder('/', { home: fakeHome }), /whole disk/)
  await assert.rejects(validateShareFolder(process.env.TINCAN_HOME, { home: fakeHome }), /Tincan's own data/)
  await assert.rejects(validateShareFolder(root, { home: fakeHome }), /Tincan's own data/) // contains it
  for (const d of ['.ssh', '.claude', '.aws']) {
    fs.mkdirSync(path.join(fakeHome, d), { recursive: true })
    await assert.rejects(validateShareFolder(path.join(fakeHome, d), { home: fakeHome }), new RegExp(`~/\\${d}`))
  }
  await assert.rejects(validateShareFolder(path.join(fakeHome, 'nope'), { home: fakeHome }), /does not exist/)
  await assert.rejects(validateShareFolder('code/r1', { home: fakeHome }), /absolute path/)
  const ok = repo({ 'x.js': 'x\n' })
  const v = await validateShareFolder('~/code/' + path.basename(ok.dir), { home: fakeHome })
  assert.equal(v.real, ok.dir)
  assert.equal(v.rel, '')
})

test('bad shares.json entries are named by number and skipped; the good ones are used (tester T1)', () => {
  const ok = repo({ 'x.js': 'x\n' })
  const plain = path.join(fakeHome, 'not-git'); fs.mkdirSync(plain, { recursive: true })
  writeJSON(P.shares, { ben: [ok.dir, '~', plain, path.join(fakeHome, 'gone'), 'relative/dir'] })
  try {
    const { folders, bad } = validShares('ben', { home: fakeHome })
    assert.deepEqual(folders, [ok.dir])
    assert.deepEqual(bad.map(b => b.entry), [2, 3, 4, 5])
    assert.match(bad[0].why, /^the home folder can't be shared/)
    assert.match(bad[1].why, /not inside a git repository/)
    assert.match(bad[2].why, /does not exist/)
    assert.match(bad[3].why, /absolute path/)
    // The text for the owner names entries by number, never a path (the home folder's least of all).
    const text = badShareText(bad)
    assert.match(text, /^entry 2 \(the home folder can't be shared; share a project folder\), entry 3 /)
    assert.ok(!text.includes(fakeHome) && !text.includes('not-git'), text)
    assert.deepEqual(validShares('nobody', { home: fakeHome }), { folders: [], bad: [] })
  } finally { fs.rmSync(P.shares, { force: true }) }
})

test('a folder that git ignores has no committed files', async () => {
  const r = repo({ 'a.js': 'x\n', 'build/out.js': 'y\n' }, { ignore: 'build/\n' })
  await assert.rejects(buildSnapshot(PEER, [path.join(r.dir, 'build')], opts()), /no committed files/)
})

test('shares.json: missing, broken, unknown contact, ~ expansion, revoke and rename', async () => {
  assert.deepEqual(loadShares(), { shares: {}, error: null })
  fs.writeFileSync(P.shares, '{ not json')
  const bad = loadShares()
  assert.deepEqual(bad.shares, {})
  assert.match(bad.error, /not valid JSON/)
  assert.deepEqual(sharesFor('ben'), [])
  writeJSON(P.shares, { Ben: ['~/code/api', 7, ''], __proto__x: ['/x'], cara: 'not a list' })
  assert.deepEqual(loadShares().shares, { Ben: ['~/code/api'] })
  assert.deepEqual(sharesFor('ben'), ['~/code/api'])
  assert.deepEqual(sharesFor('dan'), [])
  assert.equal(expandHome('~/code/api', '/h'), '/h/code/api')
  assert.equal(expandHome('/abs', '/h'), '/abs')

  // Rename moves the key; revoke removes it and clears "always".
  writeJSON(P.contacts, { Ben: { key: PEER, allow: { ask: true, review: true } } })
  renameContact('Ben', 'benny')
  assert.deepEqual(sharesFor('benny'), ['~/code/api'])
  assert.deepEqual(sharesFor('Ben'), [])
  assert.deepEqual(revokeFor('benny', 'ask', opts()), ['always ask'])
  assert.deepEqual(loadContacts().benny.allow, { review: true })
  assert.deepEqual(sharesFor('benny'), ['~/code/api'], 'revoking ask keeps the share')
  assert.deepEqual(revokeFor('benny', 'all', opts()), ['shares', 'always review'])
  assert.deepEqual(loadContacts().benny.allow, {})
  assert.deepEqual(sharesFor('benny'), [])
  assert.equal(removeShare('benny'), false)
  assert.throws(() => revokeFor('nobody', 'all', opts()), /no contact/)
})

test('pruneSnapshots keeps only friends who still share', async () => {
  const snaps = path.join(root, 'prune')
  for (const k of ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb']) fs.mkdirSync(path.join(snaps, k, 'x'), { recursive: true })
  pruneSnapshots(['a'.repeat(64)], snaps)
  assert.deepEqual(fs.readdirSync(snaps), ['aaaaaaaaaaaaaaaa'])
})

test('snapshots hold the committed bytes: no smudge filters, no export-subst, no links or submodules written (round 2 #1, #5)', async () => {
  const r = repo({ 'secret.txt': 'CIPHERTEXT-BYTES\n', 'version.txt': 'built by $Format:%ae$\n', 'big.txt': 'x'.repeat(4096), 'ok.js': 'ok\n' })
  fs.writeFileSync(path.join(r.dir, '.gitattributes'), 'secret.txt filter=crypt\nversion.txt export-subst\n')
  r.git('add', '.gitattributes'); r.git('commit', '-qm', 'attrs')
  // A smudge filter like git-crypt's: it would turn the committed bytes into plaintext on checkout or archive.
  r.git('config', 'filter.crypt.smudge', 'sed s/CIPHERTEXT/PLAINTEXT/')
  r.git('config', 'filter.crypt.clean', 'cat')
  const snap = await buildSnapshot(PEER, [r.dir], opts({ limits: { fileBytes: 1024 } }))
  const name = path.basename(r.dir)
  assert.equal(fs.readFileSync(path.join(snap.dir, name, 'secret.txt'), 'utf8'), 'CIPHERTEXT-BYTES\n')
  assert.equal(fs.readFileSync(path.join(snap.dir, name, 'version.txt'), 'utf8'), 'built by $Format:%ae$\n')
  assert.equal(fs.existsSync(path.join(snap.dir, name, 'big.txt')), false, 'too big: never written')
  // Files too big to copy still count toward the file cap.
  await assert.rejects(buildSnapshot(PEER, [r.dir], opts({ limits: { fileBytes: 1024, maxFiles: 4 } })), /5 committed files/)
})

test('a half-built snapshot folder is removed by the next build (round 2 #11)', async () => {
  const r = repo({ 'a.js': 'a\n' })
  const stale = path.join(root, 'snaps', PEER.slice(0, 16), 'tmp-000000000000')
  fs.mkdirSync(stale, { recursive: true })
  await buildSnapshot(PEER, [r.dir], opts())
  assert.equal(fs.existsSync(stale), false)
})

test('removeShare drops every entry for that name, ignoring case; a rename never inherits a stale entry (round 2 #6, #8)', () => {
  const file = path.join(root, 'shares-case.json')
  writeJSON(file, { ben: ['/a'], Ben: ['/b'], BEN: ['/c'], cara: ['/d'] })
  assert.equal(removeShare('ben', file), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { cara: ['/d'] })
  // Rename onto a name that has a stale entry: the stale folders go, nothing is inherited.
  writeJSON(P.contacts, { zed: { key: 'c'.repeat(64) } })
  writeJSON(P.shares, { Ola: ['/stale'] })
  renameContact('zed', 'ola')
  assert.deepEqual(JSON.parse(fs.readFileSync(P.shares, 'utf8')), {})
  fs.rmSync(P.shares)
})

// ---------- v0.7.1 review fixes ----------

test('credential folders (.config/gcloud too), *.env files and archives are removed, by their path in the repository', async () => {
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('packed')])
  const r = repo({
    'ok.js': 'fine\n',
    '.config/gcloud/application_default_credentials.json': '{"type":"authorized_user"}\n',
    '.config/gh/hosts.yml': 'oauth: x\n',
    '.gnupg/gpg.conf': 'x\n',
    '.kube/config': 'x\n',
    'prod.env': 'A=1\n',
    'backup.tar.gz': 'not really gzip\n',
    'renamed.txt': zip
  })
  const name = path.basename(r.dir)
  const snap = await buildSnapshot(PEER, [r.dir], opts())
  assert.deepEqual(files(snap), [`${name}/ok.js`])
  // Sharing only the .config folder: "gcloud/..." is still recognised by its path in the repository.
  const sub = await buildSnapshot(PEER, [path.join(r.dir, '.config')], opts())
  assert.deepEqual(files(sub), [])
})

test('case-colliding paths (Foo.js and foo.js) never crash a snapshot', async () => {
  const r = repo({ 'a.js': 'a\n' })
  const blob = (s) => execFileSync('git', ['-C', r.dir, 'hash-object', '-w', '--stdin'], { input: s, encoding: 'utf8' }).trim()
  // Added straight to the index: a case-insensitive disk could not hold both in the work tree.
  for (const [p, body] of [['Foo.js', 'upper\n'], ['foo.js', 'lower\n'], ['x', 'file\n'], ['X/y.js', 'nested\n']]) {
    r.git('update-index', '--add', '--cacheinfo', `100644,${blob(body)},${p}`)
  }
  r.git('commit', '-qm', 'collide')
  const snap = await buildSnapshot(PEER, [r.dir], opts())
  const name = path.basename(r.dir)
  const got = files(snap).map(f => f.slice(name.length + 1).toLowerCase())
  assert.ok(got.includes('a.js'))
  assert.ok(got.includes('foo.js'))
  const probe = path.join(root, 'CaseProbe'); fs.writeFileSync(probe, '')
  if (fs.existsSync(path.join(root, 'caseprobe'))) { // a case-insensitive disk, like macOS by default
    assert.equal(got.filter(f => f === 'foo.js').length, 1, 'one of the pair is kept')
    assert.ok(snap.skipped >= 2, 'the other one, and the file/folder clash, are counted as skipped')
  } else {
    assert.equal(got.length, 5)
  }
})
