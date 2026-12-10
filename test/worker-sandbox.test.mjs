// The reviewer's macOS sandbox, checked with plain commands under the real profile (no model
// run). A fake home and a fake CLAUDE_CONFIG_DIR sit inside the run's own temp folder, which
// the profile opens, to prove the closing rules for the Claude config win over every opening
// rule. Skipped on other systems.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const mac = process.platform === 'darwin'
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-worker-sb-')))
process.env.TINCAN_HOME = path.join(root, 'tincan')
after(() => fs.rmSync(root, { recursive: true, force: true }))

const { workerCommand, sandboxProfile, sandboxState } = await import('../lib/worker.js')

function write (file, text = 'secret\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

test('sandbox: the Claude config and CLAUDE_CONFIG_DIR stay closed, even for a home with regex characters', { skip: !mac }, () => {
  const tmp = path.join(root, 't')
  // Regex and SBPL string characters in the home folder's name: they must change nothing.
  const home = path.join(tmp, 'h.o+m[e] (x)|"q*')
  const cfg = path.join(tmp, 'cfg')
  const q = path.join(tmp, 'q')
  write(path.join(q, 'add.js'), 'export const add = (a, b) => a + b\n')
  const closed = [
    ...['history.jsonl', 'settings.json', 'settings.local.json', 'CLAUDE.md', 'debug/x.txt', 'paste-cache/p.txt', 'plugins/installed_plugins.json',
      'hooks/h.sh', 'sessions/s.json', 'todos/t.json', 'shell-snapshots/s.sh', 'projects/p/a.jsonl', 'rules/r.md'].map(f => write(path.join(home, '.claude', f))),
    write(path.join(home, '.claude.json'), '{"mcpServers":{"x":{"env":{"KEY":"sk-secret"}}}}'),
    write(path.join(home, '.claude.json.backup')),
    ...['history.jsonl', 'settings.json', 'CLAUDE.md', '.claude.json', 'projects/p/a.jsonl', 'debug/x.txt'].map(f => write(path.join(cfg, f)))
  ]
  const p = sandboxProfile({ configDir: true, tmp: true })
  assert.ok(!p.includes('regex'))
  assert.ok(!p.includes(home) && !p.includes(tmp), 'paths are parameters, never profile text')
  const cmd = workerCommand(q, { tmp, home, env: { CLAUDE_CONFIG_DIR: cfg } })
  assert.equal(cmd[0], '/usr/bin/sandbox-exec')
  assert.ok(cmd.includes(`CFG=${cfg}`) && cmd.includes(`HOME=${home}`))
  const wrap = cmd.slice(0, cmd.indexOf('claude'))
  const ok = (...args) => spawnSync(wrap[0], [...wrap.slice(1), ...args], { stdio: 'ignore', timeout: 20000 }).status === 0
  assert.equal(ok('/bin/cat', path.join(q, 'add.js')), true, 'the folder under review is readable')
  assert.equal(ok('/usr/bin/touch', path.join(tmp, 'mine')), true, 'the run\'s temp folder is writable')
  assert.equal(ok('/usr/bin/touch', path.join(q, 'new')), false, 'the folder under review is read-only')
  for (const f of closed) assert.equal(ok('/bin/cat', f), false, `${path.relative(tmp, f)} must be closed`)
  assert.equal(ok('/bin/ls', path.join(home, '.claude')), false, '~/.claude cannot be listed')
  assert.equal(ok('/bin/ls', cfg), false, 'CLAUDE_CONFIG_DIR cannot be listed')
  assert.equal(ok('/usr/bin/touch', path.join(home, '.claude.json.lock')), false, 'nothing next to ~/.claude.json is written')
  assert.equal(ok('/usr/bin/touch', path.join(home, '.claude', 'settings.json')), false, '~/.claude is not written')
  assert.equal(ok('/usr/bin/touch', path.join(cfg, 'new')), false, 'CLAUDE_CONFIG_DIR is not written')
})

test('sandbox: fails closed when sandbox-exec cannot run, says why, and tries again next time', { skip: !mac }, () => {
  // A child process inside an outer sandbox that forbids starting sandbox-exec. A fake claude
  // on its PATH would leave a marker if a review ever ran unsandboxed.
  const bin = path.join(root, 'bin')
  const marker = path.join(root, 'ran-unsandboxed')
  write(path.join(bin, 'claude'), `#!/bin/sh\ntouch '${marker}'\necho '{"summary":"x","findings":[]}'\n`)
  fs.chmodSync(path.join(bin, 'claude'), 0o755)
  const q = path.join(root, 'q2')
  write(path.join(q, 'a.js'), 'x\n')
  const worker = new URL('../lib/worker.js', import.meta.url).href
  const script = `
    const { workerCommand, sandboxState, review } = await import(${JSON.stringify(worker)})
    const out = { state: sandboxState(), throws: [] }
    for (let i = 0; i < 2; i++) { try { workerCommand(${JSON.stringify(q)}); out.throws.push(false) } catch (e) { out.throws.push(e.message) } }
    out.review = await review({ dir: ${JSON.stringify(q)}, kind: 'review', env: {} })
    console.log(JSON.stringify(out))`
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny process-exec (literal "/usr/bin/sandbox-exec"))',
    process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
  assert.equal(out.state.ok, false)
  assert.equal(out.state.sandboxed, false)
  assert.match(out.state.reason, /sandbox for the reviewer is not working/)
  // Not cached: each call probes again (and fails again here).
  assert.equal(out.throws.length, 2)
  for (const t of out.throws) assert.match(String(t), /not working/)
  assert.equal(out.review.ok, false)
  assert.match(out.review.error, /review failed: .*sandbox/)
  assert.equal(out.review.retry, true)
  assert.equal(fs.existsSync(marker), false, 'claude never ran without the sandbox')
  // Logged once for the same reason, not on every try.
  assert.equal(r.stderr.split('tincan: the macOS sandbox for the reviewer is not working').length - 1, 1, r.stderr)
})

test('sandboxState: reports a working sandbox on macOS, none elsewhere', () => {
  const s = sandboxState()
  assert.equal(s.ok, true, s.reason)
  assert.equal(s.sandboxed, mac)
})
