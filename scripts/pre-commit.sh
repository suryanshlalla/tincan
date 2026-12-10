#!/bin/sh
# Local-only pre-commit hook. Install: ln -sf ../../scripts/pre-commit.sh .git/hooks/pre-commit
# 1. Runs the secret checks from lib/scan.js over the staged version of every staged file.
# 2. If .private/denylist.txt exists (git-ignored, one word or phrase per line, # comments), refuses the commit
#    when any staged added line contains one, case-insensitive. Entries that start with a letter or digit match
#    at the start of a word (an entry "foo" matches "foo-bar" but not "afoo"); others match anywhere.
# Bypass in an emergency with: git commit --no-verify
ROOT=$(git rev-parse --show-toplevel) || exit 1
cd "$ROOT" || exit 1
exec node --input-type=module - "$ROOT" <<'JS'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const root = process.argv[2]
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 })
const { scanText } = await import(pathToFileURL(path.join(root, 'lib', 'scan.js')).href)

// --no-renames: a renamed (or copied) file is listed as added, so its content is checked too.
const staged = git('diff', '--cached', '--name-only', '--no-renames', '--diff-filter=ACM', '-z').toString('utf8').split('\0').filter(Boolean)
const problems = []

for (const f of staged) {
  let buf
  try { buf = git('show', ':' + f) } catch { continue }
  if (buf.subarray(0, 8000).includes(0)) continue // binary
  const hit = scanText(buf.toString('utf8'))
  if (hit) problems.push(`${f}: contains ${hit}`)
}

let words = []
try {
  words = fs.readFileSync(path.join(root, '.private', 'denylist.txt'), 'utf8').split('\n')
    .map(l => l.trim()).filter(l => l && !l.startsWith('#'))
} catch {}
if (words.length) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const res = words.map(w => ({ w, re: new RegExp((/^\w/.test(w) ? '\\b' : '') + esc(w), 'i') }))
  const diff = git('diff', '--cached', '-U0', '--no-color', '--no-renames', '--diff-filter=ACM').toString('utf8')
  let file = ''
  let prev = ''
  for (const line of diff.split('\n')) {
    // "+++ " is a file header only right after a "--- " line; anywhere else it is an added line ("++ ...").
    const header = line.startsWith('+++ ') && prev.startsWith('--- ')
    prev = line
    if (header) { file = line.slice(4).replace(/^b\//, ''); continue }
    if (!line.startsWith('+')) continue
    const bad = res.find(r => r.re.test(line.slice(1)))
    if (bad) problems.push(`${file}: added line contains a denylisted term (${JSON.stringify(bad.w)})`)
  }
}

if (problems.length) {
  console.error('pre-commit: commit refused.\n  ' + [...new Set(problems)].join('\n  ') + '\n(emergency bypass: git commit --no-verify)')
  process.exit(1)
}
JS
