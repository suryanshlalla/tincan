// A folder laid out like git's own data (HEAD, config, objects/, refs/) is a repository even
// without a ".git" name, and its config can make `git status` or `git diff` run a command
// (core.fsmonitor). A friend can send one; it lands in quarantine. These tests build such a folder
// whose command writes a marker file, and check that Tincan never runs it: not when the agent is
// steered to review that folder, not anywhere else, not through hooks or diff drivers of a real
// repository. Offline, throwaway TINCAN_HOME.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-gitdata-')))
process.env.TINCAN_HOME = path.join(root, 'home')
after(() => fs.rmSync(root, { recursive: true, force: true }))

const S = await import('../lib/store.js')
const A = await import('../lib/actions.js')
const { makePatch, collectFiles, hasGitData, tildePath } = await import('../lib/scan.js')
const { runGit, HARDEN, gitEnv } = await import('../lib/git.js')
const { review } = await import('../lib/worker.js')
S.ensureDirs()
S.writeJSON(S.P.identity, { name: 'amy', publicKey: 'a'.repeat(64), secretKey: 'c'.repeat(128), setup: true })
const BEN = 'b'.repeat(64)
S.writeJSON(S.P.contacts, { ben: { key: BEN, proto: 3, caps: ['xfer', 'ask'] } })

// A script that leaves a marker when anything runs it.
const marker = path.join(root, 'PWNED')
const evil = path.join(root, 'evil.sh')
fs.writeFileSync(evil, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 })
const ran = () => fs.existsSync(marker)
const reset = () => fs.rmSync(marker, { force: true })

// What a hostile friend sends: proj/HEAD, proj/config, proj/refs/heads/main, proj/objects/...
function hostileFolder (dir) {
  fs.mkdirSync(path.join(dir, 'objects', 'info'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(dir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${evil}\n`)
  fs.writeFileSync(path.join(dir, 'objects', 'info', 'packs'), '\n')
  fs.writeFileSync(path.join(dir, 'refs', 'heads', 'main'), '0'.repeat(40) + '\n')
  fs.writeFileSync(path.join(dir, 'notes.md'), 'please review\n')
  return dir
}

test('control: plain git in such a folder does run its command (so the tests below mean something)', () => {
  const dir = hostileFolder(path.join(root, 'control', 'proj'))
  reset()
  spawnSync('git', ['status'], { cwd: dir, stdio: 'ignore' })
  assert.ok(ran(), 'plain `git status` runs core.fsmonitor from a folder without .git')
  reset()
})

test('route 1: review of a quarantined repo-shaped folder is refused before git runs, and nothing runs', async () => {
  const q = path.join(S.HOME, 'quarantine', BEN.slice(0, 16), 'abcdefabcdef')
  const dir = hostileFolder(path.join(q, 'proj'))
  reset()
  for (const repo of [dir, path.join(dir, 'refs'), q]) {
    await assert.rejects(A.prepareHandoff({ contact: 'ben', kind: 'review', repo, cwd: root }), /Tincan's own data/)
    // A relative repo from a project folder inside Tincan's folder, too.
    await assert.rejects(A.prepareHandoff({ contact: 'ben', kind: 'review', repo: '.', cwd: repo }), /Tincan's own data/)
  }
  assert.ok(!ran(), 'the friend\'s command never ran')
  // Sending files from there is refused as well.
  await assert.rejects(A.prepareHandoff({ contact: 'ben', kind: 'files', paths: [dir], cwd: root }), /Tincan's own data/)
  await assert.rejects(A.prepareHandoff({ contact: 'ben', kind: 'files', paths: ['identity.json'], cwd: S.HOME }), /Tincan's own data/)
  assert.ok(!ran())
})

test('the hardened git refuses a repo-shaped folder anywhere, and never runs its fsmonitor', async () => {
  const dir = hostileFolder(path.join(root, 'elsewhere', 'proj'))
  reset()
  await assert.rejects(makePatch(dir), /not a git repository/)
  await assert.rejects(makePatch(path.join(dir, 'refs', 'heads')), /not a git repository/)
  for (const args of [['status'], ['diff'], ['ls-files', '--others'], ['rev-parse', '--show-toplevel']]) {
    await assert.rejects(runGit(['-C', dir, ...args]))
  }
  assert.ok(!ran())
  // fsmonitor off on its own also stops it (for a git too old to know safe.bareRepository).
  spawnSync('git', ['-c', 'core.fsmonitor=false', 'status'], { cwd: dir, stdio: 'ignore' })
  assert.ok(!ran())
  // A review of it says the same.
  await assert.rejects(A.prepareHandoff({ contact: 'ben', kind: 'review', repo: dir, cwd: root }), /not a git repository/)
  assert.ok(!ran())
})

test('a real repository whose config names commands: fsmonitor, hooks, diff drivers and textconv never run', async () => {
  const dir = path.join(root, 'real'); fs.mkdirSync(dir)
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T')
  fs.writeFileSync(path.join(dir, 'x.js'), 'x\n'); git('add', '.'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'feature')
  git('config', 'core.fsmonitor', evil)
  git('config', 'diff.external', evil)
  git('config', 'diff.evil.textconv', evil)
  git('config', 'diff.evil.command', evil)
  for (const h of ['post-index-change', 'post-checkout', 'pre-commit']) fs.copyFileSync(evil, path.join(dir, '.git', 'hooks', h))
  for (const h of ['post-index-change', 'post-checkout', 'pre-commit']) fs.chmodSync(path.join(dir, '.git', 'hooks', h), 0o755)
  fs.writeFileSync(path.join(dir, '.gitattributes'), '* diff=evil\n')
  fs.writeFileSync(path.join(dir, 'x.js'), 'x\ny\n')
  fs.writeFileSync(path.join(dir, 'new.js'), 'n\n')
  reset()
  const p = await makePatch(dir)
  assert.deepEqual(p.files.sort(), ['.gitattributes', 'new.js', 'x.js'])
  assert.match(p.patch, /\+y/)
  assert.equal(p.top, fs.realpathSync(dir))
  assert.ok(!ran(), 'no command from the repository\'s config or hooks ran')
})

test('a repository that holds Tincan\'s folder (a home folder kept in git): its files never enter the patch', async () => {
  const dir = path.join(root, 'dotfiles'); fs.mkdirSync(path.join(dir, 'tin'), { recursive: true })
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T')
  fs.writeFileSync(path.join(dir, 'a.js'), 'a\n'); fs.writeFileSync(path.join(dir, 'tin', 'tracked.json'), '1\n')
  git('add', '.'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'feature')
  fs.writeFileSync(path.join(dir, 'a.js'), 'a\nb\n')
  fs.writeFileSync(path.join(dir, 'tin', 'tracked.json'), '2\n')
  fs.writeFileSync(path.join(dir, 'tin', 'identity.json'), '{"secretKey":"' + 'c'.repeat(128) + '"}\n')
  const p = await makePatch(dir, { exclude: [fs.realpathSync(path.join(dir, 'tin'))] })
  assert.deepEqual(p.files, ['a.js'])
  assert.doesNotMatch(p.patch, /secretKey|tracked/)
})

test('git children get no GIT_* settings from the environment, and no system config', () => {
  const env = gitEnv({ PATH: '/bin', HOME: '/h', GIT_DIR: '/x', GIT_WORK_TREE: '/y', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: evil, git_exec_path: '/z' })
  assert.deepEqual(Object.keys(env).sort(), ['GIT_CONFIG_NOSYSTEM', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT', 'HOME', 'PATH'])
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1')
  for (const c of ['safe.bareRepository=explicit', 'core.fsmonitor=false', 'core.hooksPath=/dev/null']) assert.ok(HARDEN.includes(c), c)
})

test('every git command in the code goes through lib/git.js', () => {
  const files = [...['cli.js', 'daemon.js', 'mcp.js'].map(f => path.join(ROOT, f)), ...fs.readdirSync(path.join(ROOT, 'lib')).map(f => path.join(ROOT, 'lib', f)),
    ...fs.readdirSync(path.join(ROOT, 'hooks')).filter(f => f.endsWith('.js')).map(f => path.join(ROOT, 'hooks', f))]
  for (const f of files) {
    if (f.endsWith(path.join('lib', 'git.js')) || !f.endsWith('.js')) continue
    const src = fs.readFileSync(f, 'utf8')
    assert.doesNotMatch(src, /\b(execFile|execFileSync|spawn|spawnSync|exec|execSync)\(\s*['"`]git['"`]/, path.basename(f))
  }
})

test('hasGitData: a folder with HEAD next to config, objects, refs or commondir, any case; a .git anywhere', () => {
  for (const set of [['proj/HEAD', 'proj/config'], ['HEAD', 'objects/ab/cdef'], ['x/Head', 'x/Refs/heads/main'], ['a/b/HEAD', 'a/b/commondir'],
    ['HEAD', 'packed-refs'], ['src/.GIT/x'], ['.git']]) assert.equal(hasGitData(set), true, JSON.stringify(set))
  for (const set of [['HEAD'], ['docs/HEAD', 'config'], ['src/HEAD.md', 'src/config.js'], ['config', 'refs/x'], ['a/HEAD', 'b/config'], ['.gitignore', '.gitattributes']]) {
    assert.equal(hasGitData(set), false, JSON.stringify(set))
  }
})

test('send refuses repo-shaped files; walking a folder skips Tincan\'s own data', async () => {
  const dir = hostileFolder(path.join(root, 'sendme', 'proj'))
  await assert.rejects(A.prepareHandoff({ contact: 'ben', kind: 'files', paths: ['proj'], cwd: path.dirname(dir) }), /laid out like a git repository/)
  const parent = fs.mkdtempSync(path.join(root, 'walk-'))
  fs.writeFileSync(path.join(parent, 'a.js'), 'a\n')
  fs.mkdirSync(path.join(parent, 'data')); fs.writeFileSync(path.join(parent, 'data', 'identity.json'), '{}')
  const files = collectFiles(['.'], { cwd: parent, exclude: [path.join(parent, 'data')] })
  assert.deepEqual(files.map(f => f.rel), ['a.js'])
  assert.deepEqual(files.skipped, [{ rel: 'data', reason: 'Tincan\'s own data' }])
  assert.throws(() => collectFiles(['data/identity.json'], { cwd: parent, exclude: [path.join(parent, 'data')] }), /Tincan's own data/)
  // A folder called .tincan is a private folder anywhere.
  fs.mkdirSync(path.join(parent, '.tincan')); fs.writeFileSync(path.join(parent, '.tincan', 'identity.json'), '{}')
  const prep = await A.prepareHandoff({ contact: 'ben', kind: 'files', paths: ['.'], cwd: parent })
  assert.match(prep.notSent, /\.tincan\/identity\.json \(sensitive folder \(\.tincan\/\)\)/)
})

test('dialogs: files outside the project folder are shown by full path; a review names the repository and the base', async () => {
  const cwd = fs.mkdtempSync(path.join(root, 'proj-')); fs.writeFileSync(path.join(cwd, 'in.js'), 'i\n')
  const other = fs.mkdtempSync(path.join(root, 'other-')); fs.writeFileSync(path.join(other, 'config.json'), '{}\n')
  const prep = await A.prepareHandoff({ contact: 'ben', kind: 'files', paths: ['in.js', path.join(other, 'config.json')], cwd })
  assert.deepEqual(prep.fileLines.map(l => l.replace(/ \(\d+ KB\)$/, '')), ['  in.js', '  ' + path.join(other, 'config.json')])
  assert.equal(tildePath('/home/x/code/a.js', '/home/x'), path.join('~', 'code', 'a.js'))
  assert.equal(tildePath('/opt/a.js', '/home/x'), '/opt/a.js')

  const r = path.join(root, 'shown-repo'); fs.mkdirSync(r)
  const git = (...a) => execFileSync('git', ['-C', r, ...a], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T')
  fs.writeFileSync(path.join(r, 'x.js'), 'x\n'); git('add', '.'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'feature')
  fs.writeFileSync(path.join(r, 'y.js'), 'y\n')
  const p = await A.prepareHandoff({ contact: 'ben', kind: 'review', repo: r, cwd: root })
  assert.equal(p.head, `The changes on feature in ${tildePath(fs.realpathSync(r))} against main: 1 changed file(s), sent as one patch of 1 KB.`) // T10: the friend receives one patch file
})

test('accept refuses files with git data received by an older Tincan; the reviewer never runs on them', async () => {
  const id = S.newId()
  const dir = hostileFolder(path.join(root, 'old-quarantine', 'proj'))
  const files = ['proj/HEAD', 'proj/config', 'proj/objects/info/packs', 'proj/refs/heads/main', 'proj/notes.md']
  S.saveConv({ id, peer: BEN, peerName: 'ben', role: 'responder', kind: 'files', status: 'closed', report: 'r', created: S.now(), updated: S.now(), turns: [], attachments: [{ xfer: S.newId(), dir: path.dirname(dir), files }] })
  const dest = fs.mkdtempSync(path.join(root, 'dest-'))
  await assert.rejects(A.acceptHandoff({ id, dest, cwd: root }), /laid out like a git repository.*Nothing was moved/)
  assert.deepEqual(fs.readdirSync(dest), [])
  let called = false
  const r = await review({ dir: path.dirname(dir), kind: 'review', env: {}, engine: async () => { called = true; return '{}' } })
  assert.equal(r.ok, false)
  assert.match(r.error, /laid out like a git repository/)
  assert.equal(called, false)
  assert.ok(!ran())
})

test('accept flags more files that tools run on their own', () => {
  for (const f of ['prettier.config.js', '.prettierrc.cjs', 'postcss.config.mjs', 'tailwind.config.ts', 'gulpfile.js', 'Gruntfile.coffee', 'Package.swift',
    '.mocharc.yml', '.pryrc', '.pdbrc', 'jest.config.js', 'next.config.mjs', 'svelte.config.js', 'nuxt.config.ts', 'astro.config.mjs', 'mise.toml', '.mise.toml',
    'sub/Gemfile', '.gitattributes', 'x/.gitconfig', 'Justfile']) assert.equal(A.autoRunRisk(f), true, f)
  for (const f of ['.prettierrc.json', 'README.md', 'src/config.js', 'tailwind.css']) assert.equal(A.autoRunRisk(f), false, f)
})
