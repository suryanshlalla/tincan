// The reviewer's macOS sandbox, checked with plain commands under the real profile (no model
// run, except one test gated by TINCAN_REAL_CLAUDE=1). A fake home and a fake CLAUDE_CONFIG_DIR
// sit inside the run's own temp folder, which the profile opens, to prove the closing rules for
// the Claude config and the Keychain win over every opening rule. Skipped on other systems.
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

const { workerCommand, sandboxProfile, sandboxState, installReads, runWorkerEngine, reviewerSignIn, WORKER_ARGS } = await import('../lib/worker.js')
const { engineEnv } = await import('../lib/brain.js')

function write (file, text = 'secret\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

test('sandbox: the Claude config and CLAUDE_CONFIG_DIR stay closed, even for a home with regex characters', { skip: !mac }, async () => {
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
    // The home's keychains stay closed even here, inside the run's own (open) temp folder.
    write(path.join(home, 'Library', 'Keychains', 'login.keychain-db')),
    ...['history.jsonl', 'settings.json', 'CLAUDE.md', '.claude.json', 'projects/p/a.jsonl', 'debug/x.txt'].map(f => write(path.join(cfg, f)))
  ]
  const p = sandboxProfile({ configDir: true, tmp: true })
  assert.ok(!p.includes('regex'))
  assert.ok(!p.includes(home) && !p.includes(tmp), 'paths are parameters, never profile text')
  const cmd = await workerCommand(q, { tmp, home, env: { CLAUDE_CONFIG_DIR: cfg }, claude: '/usr/bin/true' })
  assert.equal(cmd[0], '/usr/bin/sandbox-exec')
  assert.ok(cmd.includes(`CFG=${cfg}`) && cmd.includes(`HOME=${home}`))
  const wrap = cmd.slice(0, cmd.length - WORKER_ARGS.length - 1)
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
    const out = { state: await sandboxState(), throws: [] }
    for (let i = 0; i < 2; i++) { try { await workerCommand(${JSON.stringify(q)}); out.throws.push(false) } catch (e) { out.throws.push(e.message) } }
    out.review = await review({ dir: ${JSON.stringify(q)}, kind: 'review', env: {} })
    console.log(JSON.stringify(out))`
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny process-exec (literal "/usr/bin/sandbox-exec"))',
    process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
  assert.equal(out.state.ok, false)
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

test('sandboxState: reports a working sandbox on macOS, none elsewhere', async () => {
  const s = await sandboxState({ claude: '/usr/bin/true' })
  assert.equal(s.ok, true, s.reason)
  assert.equal(s.reason === null, mac) // elsewhere: ok, with a note that there is no sandbox
})

// v0.7 review: the probe used to run /usr/bin/true only, so a claude installed as a node script in
// the home folder (npm, nvm) failed every review while status said the sandbox was fine. Now the
// probe runs that claude with --version under the same profile, and the profile opens exactly its
// package and the node that runs it, read-only.
test('sandbox: a claude installed as a node script in a home folder starts, and only its install is opened', { skip: !mac }, async () => {
  const home = path.join(root, 'npm-home')
  const pkg = path.join(home, '.npm-global', 'lib', 'node_modules', '@anthropic-ai', 'claude-code')
  write(path.join(pkg, 'package.json'), '{"name":"@anthropic-ai/claude-code"}')
  write(path.join(pkg, 'cli.js'), "#!/usr/bin/env node\nrequire('./package.json'); console.log('9.9.9 (Claude Code)')\n")
  fs.chmodSync(path.join(pkg, 'cli.js'), 0o755)
  const bin = path.join(home, '.npm-global', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.symlinkSync(path.join(pkg, 'cli.js'), path.join(bin, 'claude'))
  const other = write(path.join(home, '.npm-global', 'lib', 'node_modules', 'other', 'secret.txt'))
  const notes = write(path.join(home, 'notes.txt'))
  const PATH = [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter)
  const reads = installReads(path.join(bin, 'claude'), { PATH, home })
  assert.ok(reads.includes(pkg), 'its package is opened')
  assert.ok(!reads.some(r => r === home || home.startsWith(r + '/') || other.startsWith(r + '/')), 'nothing wider than the package')
  const q = path.join(root, 'q3'); write(path.join(q, 'a.js'), 'x\n')
  const tmp = path.join(root, 't3'); fs.mkdirSync(tmp)
  const cmd = await workerCommand(q, { home, tmp, env: { PATH, HOME: home, TMPDIR: tmp + '/' } })
  assert.equal(cmd[cmd.length - WORKER_ARGS.length - 1], path.join(bin, 'claude'), 'the probed claude is the one that runs')
  const wrap = cmd.slice(0, cmd.length - WORKER_ARGS.length - 1)
  const ok = (...args) => spawnSync(wrap[0], [...wrap.slice(1), ...args], { stdio: 'ignore', timeout: 20000, env: { PATH } }).status === 0
  assert.equal(ok(path.join(bin, 'claude')), true, 'claude runs inside the sandbox')
  assert.equal(ok('/bin/cat', path.join(pkg, 'package.json')), true)
  assert.equal(ok('/usr/bin/touch', path.join(pkg, 'new')), false, 'its install is read-only')
  assert.equal(ok('/bin/cat', other), false, 'other packages stay closed')
  assert.equal(ok('/bin/cat', notes), false, 'the rest of the home folder stays closed')
  assert.equal(ok('/bin/ls', home), false, 'the home folder cannot be listed')
})

test('sandbox: a claude that cannot start inside the sandbox fails the probe, and status says so', { skip: !mac }, async () => {
  // A script that needs a file next to it but outside any package: only the script itself is opened.
  const dir = path.join(root, 'loose')
  write(path.join(dir, 'helper.js'), 'module.exports = 1\n')
  write(path.join(dir, 'claude'), "#!/usr/bin/env node\nrequire('./helper.js'); console.log('1.0.0')\n")
  fs.chmodSync(path.join(dir, 'claude'), 0o755)
  const PATH = [dir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter)
  const q = path.join(root, 'q4'); write(path.join(q, 'a.js'), 'x\n')
  await assert.rejects(workerCommand(q, { env: { PATH } }), /sandbox for the reviewer is not working: claude does not start inside it/)
  const s = await sandboxState({ claude: path.join(dir, 'claude') })
  assert.equal(s.ok, false)
  assert.match(s.reason, /claude does not start inside it/)
  // No claude at all: a clear reason too.
  await assert.rejects(workerCommand(q, { env: { PATH: '/usr/bin:/bin' } }), /claude.*was not found on PATH/)
})

// The real claude on this Mac, if there is one: --version only (no model call), in a scratch folder.
test('sandbox: the real claude on PATH starts inside the sandbox', { skip: !mac || !process.env.PATH?.split(path.delimiter).some(d => fs.existsSync(path.join(d, 'claude'))) }, async () => {
  const s = await sandboxState()
  assert.equal(s.ok, true, s.reason)
})

// The Keychain: nothing in the profile opens it, and the services behind it are closed.
test('sandbox: the Keychain is closed, files and services', { skip: !mac }, async () => {
  const p = sandboxProfile({ tmp: true })
  assert.ok(!/allow[^\n]*Keychains/.test(p), 'no keychain folder is opened')
  assert.match(p, /\(deny file-read\* file-write\* \(subpath \(string-append \(param "HOME"\) "\/Library\/Keychains"\)\)\)/)
  const mach = p.split('\n').find(l => l.startsWith('(deny mach-lookup'))
  for (const n of ['(global-name "com.apple.SecurityServer")', '(global-name-prefix "com.apple.securityd")', '(global-name-prefix "com.apple.security.agent")']) assert.ok(mach.includes(n), n)
  assert.ok(!mach.includes('trustd') && !mach.includes('syspolicy'), 'certificate checks and Gatekeeper stay open')
  // This Mac's own Claude Code entry, if there is one: its attributes only (never -w), and the
  // output is not kept. Readable outside the sandbox, unreachable inside.
  const q = path.join(root, 'qk'); write(path.join(q, 'a.js'), 'x\n')
  const tmp = path.join(root, 'tk'); fs.mkdirSync(tmp)
  const cmd = await workerCommand(q, { tmp, claude: '/usr/bin/true' })
  const wrap = cmd.slice(0, cmd.length - WORKER_ARGS.length - 1)
  const find = ['/usr/bin/security', 'find-generic-password', '-s', 'Claude Code-credentials']
  const outside = spawnSync(find[0], find.slice(1), { stdio: 'ignore' }).status
  const inside = spawnSync(wrap[0], [...wrap.slice(1), ...find], { stdio: 'ignore', timeout: 20000 }).status
  assert.notEqual(inside, 0, 'the Claude Code sign-in cannot be looked up inside the sandbox')
  if (outside !== 0) console.log('# no Claude Code sign-in in this Mac\'s Keychain: only the inside check ran')
  // The login keychain itself cannot be listed or opened either.
  assert.notEqual(spawnSync(wrap[0], [...wrap.slice(1), '/usr/bin/security', 'show-keychain-info', path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db')], { stdio: 'ignore', timeout: 20000 }).status, 0)
})

// The reviewer as it is really started on macOS: sandboxed, with the sign-in from reviewerSignIn in
// its environment. A fake claude (installed like npm installs it) reports what it got.
test('sandbox: the reviewer gets the sign-in in its environment only, and errors never show it', { skip: !mac }, async () => {
  const prefix = path.join(root, 'npm-signin')
  const pkg = path.join(prefix, 'lib', 'node_modules', '@anthropic-ai', 'claude-code')
  write(path.join(pkg, 'package.json'), '{"name":"@anthropic-ai/claude-code"}')
  write(path.join(pkg, 'cli.js'), `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0) }
let stdin = ''
process.stdin.on('data', d => { stdin += d })
process.stdin.on('end', () => {
  const tok = process.env.CLAUDE_CODE_OAUTH_TOKEN || ''
  if (stdin.includes('PLEASE-FAIL')) { process.stderr.write('Error: bad token ' + tok + ' rejected'); process.exit(1) }
  const kc = require('child_process').spawnSync('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials'], { stdio: 'ignore' }).status
  console.log(JSON.stringify({ summary: 'len=' + tok.length + ' scrub=' + process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB + ' kc=' + kc + ' echo=' + tok, findings: [] }))
})
`)
  fs.chmodSync(path.join(pkg, 'cli.js'), 0o755)
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true })
  fs.symlinkSync(path.join(pkg, 'cli.js'), path.join(prefix, 'bin', 'claude'))
  const q = path.join(root, 'qs'); write(path.join(q, 'a.js'), 'x\n')
  const token = 'fake-access-' + Date.now().toString(16)
  const signIn = async ({ env }) => {
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'the probe and the environment it builds never hold it')
    return { CLAUDE_CODE_OAUTH_TOKEN: token }
  }
  const old = process.env.PATH
  process.env.PATH = [path.join(prefix, 'bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter)
  try {
    const out = await runWorkerEngine('review this', { cwd: q, signIn })
    assert.match(out, new RegExp(`len=${token.length} scrub=1 kc=[1-9]`), out)
    assert.ok(!out.includes(token), 'even output that repeats it does not keep it')
    const err = await runWorkerEngine('PLEASE-FAIL', { cwd: q, signIn }).then(() => null, e => e.message)
    assert.match(err, /engine exited 1: Error: bad token \[sign-in\] rejected/)
    assert.ok(!err.includes(token))
    // A sign-in that cannot be had: nothing runs, and the reason is clear.
    await assert.rejects(runWorkerEngine('review this', { cwd: q, signIn: async () => { throw new Error('Claude sign-in needs a refresh: open Claude Code once, then ask again') } }), /needs a refresh/)
  } finally { process.env.PATH = old }
})

// This Mac's real sign-in and real claude: inside the sandbox, claude signs in with what the daemon
// hands it and with nothing else. Two small model runs; run with TINCAN_REAL_CLAUDE=1. Prints no secret.
test('real claude: signs in inside the sandbox from its environment only, never from the Keychain', { skip: !mac || process.env.TINCAN_REAL_CLAUDE !== '1', timeout: 300000 }, async () => {
  const q = path.join(root, 'qr'); write(path.join(q, 'a.js'), 'x\n')
  const tmp = path.join(root, 'tr'); fs.mkdirSync(tmp)
  const env = { ...engineEnv(), TMPDIR: tmp + '/', CLAUDE_CODE_TMPDIR: tmp }
  const cmd = await workerCommand(q, { env, tmp })
  const wrap = cmd.slice(0, cmd.length - WORKER_ARGS.length - 1)
  const exe = cmd[cmd.length - WORKER_ARGS.length - 1]
  const signIn = await reviewerSignIn({ env })
  const ask = (e) => spawnSync(wrap[0], [...wrap.slice(1), exe, '-p', '--safe-mode', '--tools', '', '--no-session-persistence', '--model', 'haiku', '--output-format', 'text'],
    { cwd: q, env: e, input: 'Reply with the single word OK.', encoding: 'utf8', timeout: 120000 })
  const yes = ask({ ...env, ...signIn })
  assert.equal(yes.status, 0, 'claude did not answer with the handed-over sign-in')
  assert.match(yes.stdout, /OK/)
  for (const v of Object.values(signIn)) assert.ok(!(yes.stdout + yes.stderr).includes(v), 'the sign-in appeared in the output')
  if (Object.keys(signIn).length) {
    const no = ask(env)
    assert.notEqual(no.status, 0, 'without it, claude must not find a sign-in (the Keychain is closed)')
    assert.match(no.stdout + no.stderr, /not logged in|login/i)
  }
})
