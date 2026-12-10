// scripts/pre-commit.sh in a throwaway git repository: renamed files are checked, and an added
// line that starts with "++" is not mistaken for a file header. Offline.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-hook-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' })
git('init', '-q'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T')
for (const f of ['lib/scan.js', 'lib/git.js', 'scripts/pre-commit.sh']) { fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(dir, f)) }
fs.mkdirSync(path.join(dir, '.private'))
fs.writeFileSync(path.join(dir, '.private', 'denylist.txt'), 'zebracorn\n')
fs.writeFileSync(path.join(dir, '.gitignore'), '.private/\n')
const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n'
fs.writeFileSync(path.join(dir, 'a.txt'), lines)
git('add', '-A'); git('commit', '-qm', 'init')
const hook = () => spawnSync('sh', [path.join(dir, 'scripts', 'pre-commit.sh')], { cwd: dir, encoding: 'utf8' })

test('the hook passes clean changes', () => {
  fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n')
  git('add', '-A')
  assert.equal(hook().status, 0)
  git('commit', '-qm', 'more')
})

test('a renamed file is checked too (round 2 #7)', () => {
  git('mv', 'a.txt', 'b.txt')
  fs.appendFileSync(path.join(dir, 'b.txt'), 'key = AKIA' + 'IOSFODNN7EXAMPLE\n')
  git('add', '-A')
  const r = hook()
  assert.equal(r.status, 1)
  assert.match(r.stderr, /b\.txt: contains an AWS access key id/)
  git('reset', '-q', '--hard')
})

test('an added line starting with "++" is checked, not taken for a header (round 2 #7)', () => {
  fs.appendFileSync(path.join(dir, 'a.txt'), '++ zebracorn\n')
  git('add', '-A')
  const r = hook()
  assert.equal(r.status, 1)
  assert.match(r.stderr, /a\.txt: added line contains a denylisted term/)
  git('reset', '-q', '--hard')
})
