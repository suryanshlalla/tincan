// cli.js argument handling: help anywhere prints help and does nothing else; unknown options and
// extra arguments are refused before any command runs (tester T5: "uninstall --help" uninstalled).
// A fake HOME and a fake launchctl first on PATH: nothing here can reach the real login items.
//   node --test test/cli.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-cli-')))
after(() => fs.rmSync(root, { recursive: true, force: true }))

const home = path.join(root, 'home')
const plist = path.join(home, 'Library', 'LaunchAgents', 'com.tincan.daemon.plist')
fs.mkdirSync(path.dirname(plist), { recursive: true })
fs.writeFileSync(plist, 'keep me')
// Any launchctl call is recorded here instead of run.
const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
const calls = path.join(root, 'launchctl-calls')
fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "$@" >> '${calls}'\n`, { mode: 0o755 })
const env = { ...process.env, HOME: home, TINCAN_HOME: path.join(root, 'tincan'), PATH: bin + path.delimiter + process.env.PATH }

const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), ...args], { env, encoding: 'utf8', input: 'yes\n', cwd: root })
const untouched = () => {
  assert.equal(fs.readFileSync(plist, 'utf8'), 'keep me', 'the login item is still there')
  assert.ok(!fs.existsSync(calls), 'launchctl was never called')
}

test('--help or -h anywhere prints help and does nothing else', () => {
  for (const args of [['uninstall', '--help'], ['uninstall', '-h'], ['install', '--help'], ['stop', '-h'], ['start', '--help'], ['--help'], ['-h'], ['remove', 'ben', '--help'], ['help']]) {
    const r = cli(...args)
    assert.equal(r.status, 0, args.join(' '))
    assert.match(r.stdout, /tincan send <name> <files\.\.\.>/, args.join(' '))
    untouched()
  }
  assert.ok(!fs.existsSync(path.join(root, 'tincan')), 'nothing was set up')
})

test('unknown options and extra arguments are refused before anything runs', () => {
  for (const args of [['uninstall', '--force'], ['uninstall', 'now'], ['install', '-y'], ['install', 'x'], ['stop', '--all'], ['stop', 'x'], ['start', '--foreground'], ['start', 'x'],
    ['accept', 'abcdefabcdef', 'out', '--force'], ['talk', 'ben', 'hi', '--turn', '3'], ['send', 'ben', 'a.js', '--yes'], ['review', 'ben', '--branch', 'x'], ['talk', 'ben', 'hi', '--turns']]) {
    const r = cli(...args)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.stderr, /unknown option|takes no arguments|needs a value/, args.join(' '))
    assert.match(r.stderr, /Nothing was done/, args.join(' '))
    untouched()
  }
  // Text that only starts with a dash is not an option.
  assert.match(cli('talk', 'nobody', '-x is broken').stderr, /Tincan is not set up yet\. Run \/tincan:setup in Claude Code first\./)
})

// The typed-yes prompt needs a terminal: a pseudo-terminal from python's pty module (node has none).
const hasPty = spawnSync('python3', ['-I', '-c', 'import pty'], { stdio: 'ignore' }).status === 0
const inTerminal = (...args) => spawn('python3', ['-I', '-c', 'import pty, sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)', process.execPath, path.join(ROOT, 'cli.js'), ...args], { env, cwd: root })
const setUp = () => {
  const th = env.TINCAN_HOME
  fs.mkdirSync(path.join(th, 'requests'), { recursive: true })
  fs.writeFileSync(path.join(th, 'identity.json'), JSON.stringify({ name: 'dee', publicKey: 'd'.repeat(64), secretKey: 'e'.repeat(128) }))
  return th
}

// F7: `tincan pair` follows the daemon's pairing state for its own request, so pairing again with a
// friend who is already a contact (no new name appears) is reported, and a code replaced by another
// session is said at once. T5: making a code needs a typed yes too, and leaving early (Ctrl-C)
// closes the pairing window. A stand-in daemon: this test's process, answering the request files.
test('pair: follows the daemon\'s pairing state for its own request (pairing again, replaced code, Ctrl-C)', { skip: !hasPty && 'no python3 pty' }, async () => {
  const th = setUp()
  const requests = path.join(th, 'requests')
  const reqs = () => fs.readdirSync(requests).sort().map(f => JSON.parse(fs.readFileSync(path.join(requests, f), 'utf8')))
  const write = (f, v) => fs.writeFileSync(path.join(th, f), JSON.stringify(v))
  write('status.json', { pid: process.pid, updated: new Date().toISOString(), name: 'dee' })
  write('contacts.json', { ben: { key: 'b'.repeat(64), safety: '1111 2222 3333' } }) // already a contact
  const until = Date.now() + 600e3
  const waitFor = async (test) => { for (let t0 = Date.now(); !test() && Date.now() - t0 < 30000;) await new Promise(resolve => setTimeout(resolve, 50)) }
  const run = async (answer) => {
    for (const f of fs.readdirSync(requests)) fs.rmSync(path.join(requests, f))
    const ch = inTerminal('pair')
    let out = ''; ch.stdout.on('data', d => { out += d }); ch.stderr.on('data', d => { out += d })
    const code = new Promise(resolve => ch.on('exit', resolve))
    await waitFor(() => out.includes('Type yes'))
    assert.match(out, /Make a pairing code: whoever enters it in the next 10 minutes becomes a Tincan friend/)
    assert.equal(reqs().length, 0, 'nothing is asked of the daemon before the yes')
    ch.stdin.write('yes\n')
    await waitFor(() => reqs().length)
    const req = reqs()[0]
    assert.equal(req?.type, 'pair')
    write('status.json.pair', { code: 'K7QF-2M9X-RT4P-WZ8C', until, reqId: req.reqId })
    await waitFor(() => out.includes('Waiting'))
    answer(req.reqId, ch)
    const timer = setTimeout(() => ch.kill(), 30000)
    const exit = await code
    clearTimeout(timer)
    return { exit, out, reqId: req.reqId }
  }
  const again = await run((reqId) => write('status.json.pair', { code: 'K7QF-2M9X-RT4P-WZ8C', until, reqId, paired: { name: 'ben', key: 'b'.repeat(64), safety: '1111 2222 3333' } }))
  assert.equal(again.exit, 0, again.out)
  assert.match(again.out, /Your pairing code: {2}K7QF-2M9X-RT4P-WZ8C/)
  assert.match(again.out, /Paired with ben\. Safety code: 1111 2222 3333/)
  assert.deepEqual(reqs().map(r => r.type), ['pair'], 'paired: nothing to cancel')
  const replaced = await run(() => write('status.json.pair', { code: 'AAAA-BBBB-CCCC-DDDD', until, reqId: 'aaaaaaaaaaaa' }))
  assert.equal(replaced.exit, 1, replaced.out)
  assert.match(replaced.out, /another pairing code replaced this one/)
  assert.doesNotMatch(replaced.out, /Paired/)
  // Ctrl-C while waiting: the window this terminal opened is closed (and only that one, by its id).
  const stopped = await run((reqId, ch) => ch.stdin.write('\x03'))
  assert.equal(stopped.exit, 130, stopped.out)
  assert.match(stopped.out, /The pairing code no longer works/)
  assert.deepEqual(reqs().map(r => [r.type, r.reqId]), [['pair', stopped.reqId], ['pair-cancel', stopped.reqId]])
})

test('pair: making a code needs a person typing yes too (T5)', () => {
  const th = setUp()
  for (const f of fs.readdirSync(path.join(th, 'requests'))) fs.rmSync(path.join(th, 'requests', f))
  fs.writeFileSync(path.join(th, 'status.json'), JSON.stringify({ pid: process.pid, updated: new Date().toISOString(), name: 'dee' }))
  try {
    const r = cli('pair')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /Make a pairing code.*needs a person typing in a terminal\. Nothing was done\./)
    assert.ok(r.stderr.includes(`${path.join(th, 'bin', 'tincan')} pair ...`), r.stderr)
    assert.deepEqual(fs.readdirSync(path.join(th, 'requests')), [], 'no pairing window was opened')
  } finally { fs.rmSync(path.join(th, 'status.json'), { force: true }) }
})

// Fable #10: before setup, commands that read Tincan's folder say what to do instead of a raw ENOENT.
test('before setup: a plain "set up first", never a raw file error', () => {
  const fresh = { ...env, TINCAN_HOME: path.join(root, 'not-set-up') }
  for (const args of [['status'], ['list'], ['inbox'], ['brief'], ['contacts'], ['show', 'last'], ['whoami'], ['stats'], ['app'], ['pair']]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), ...args], { env: fresh, encoding: 'utf8', cwd: root })
    assert.equal(r.status, 1, args.join(' '))
    assert.equal(r.stderr, 'Error: Tincan is not set up yet. Run /tincan:setup in Claude Code first.\n', args.join(' '))
  }
  assert.ok(!fs.existsSync(fresh.TINCAN_HOME), 'nothing was created')
})

// Fable #11, T6: every command the guard lets an agent run exists, and inbox and version work.
test('the guard\'s safe tincan commands all exist in the CLI; version and inbox', async () => {
  const { SAFE_COMMANDS } = await import('../hooks/guard.js')
  const source = fs.readFileSync(path.join(ROOT, 'cli.js'), 'utf8')
  for (const c of SAFE_COMMANDS) assert.ok(source.includes(`case '${c}':`) || ['--help', '-h'].includes(c), `cli.js has no command ${c}`)
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  for (const v of ['version', '--version', '-v']) assert.equal(cli(v).stdout, version + '\n', v)
  assert.match(cli('version', 'x').stderr, /takes no arguments/)
  const th = setUp()
  assert.equal(cli('inbox').stdout, 'Nothing new.\n')
  const id = 'c00000000001'
  fs.mkdirSync(path.join(th, 'convs'), { recursive: true })
  const conv = { id, peer: 'b'.repeat(64), peerName: 'ben', role: 'initiator', objective: 'lunch?', status: 'waiting', question: 'Agree to Friday?', created: new Date().toISOString(), updated: new Date().toISOString(), turns: [] }
  fs.writeFileSync(path.join(th, 'convs', id + '.json'), JSON.stringify(conv))
  fs.writeFileSync(path.join(th, 'index.json'), JSON.stringify({ v: 1, convs: { [id]: { id, peer: conv.peer, peerName: 'ben', role: 'initiator', status: 'waiting', created: conv.created, updated: conv.updated, objective: 'lunch?', messages: 0 } } }))
  try {
    const r = cli('inbox')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /Waiting for you \(read with tincan show <id>\):\n- c00000000001 with ben:\n.*<UNTRUSTED-[a-f0-9]{12}>\nAgree to Friday\?/s)
    assert.doesNotMatch(r.stdout, /answer/, 'no ready-made answer command for an agent reading this')
  } finally { fs.rmSync(path.join(th, 'convs', id + '.json')); fs.rmSync(path.join(th, 'index.json')) }
})

// Fable #9: what the daemon would refuse is said before anything is asked or queued.
test('rename to a name already taken is refused at once (names ignore case)', () => {
  const th = setUp()
  fs.writeFileSync(path.join(th, 'contacts.json'), JSON.stringify({ ben: { key: 'b'.repeat(64) }, Carl: { key: 'c'.repeat(64) } }))
  for (const [to, why] of [['carl', /already have a contact named carl.*Nothing was done/], ['__proto__', /can't start with __/]]) {
    const r = cli('rename', 'ben', to)
    assert.equal(r.status, 1)
    assert.match(r.stderr, why)
    assert.doesNotMatch(r.stderr, /needs a person/, 'refused before the typed yes')
  }
  assert.deepEqual(fs.readdirSync(path.join(th, 'requests')), [])
})

// Fable #17: `tincan stop` says what really happened when the pid is not (or can't be shown to be) Tincan's.
test('stop: a stale pid is left alone and said so; when ps fails, nothing is stopped and it says so', () => {
  const th = setUp()
  const other = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
  const status = path.join(th, 'status.json')
  try {
    fs.writeFileSync(status, JSON.stringify({ pid: other.pid, updated: new Date().toISOString() }))
    const noPs = path.join(root, 'no-ps'); fs.mkdirSync(noPs, { recursive: true })
    fs.writeFileSync(path.join(noPs, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 })
    const failed = spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), 'stop'], { env: { ...env, PATH: noPs + path.delimiter + env.PATH }, encoding: 'utf8', cwd: root })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, new RegExp(`could not check that pid ${other.pid} is Tincan's daemon.*nothing was stopped`))
    assert.ok(fs.existsSync(status))
    const r = cli('stop')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, new RegExp(`^Not running\\. \\(Tincan's status file named pid ${other.pid}, which is now another program`))
    assert.doesNotMatch(r.stdout, /Stopped/)
    assert.equal(other.exitCode, null, 'not signalled')
    assert.equal(other.signalCode, null, 'not signalled')
    assert.ok(!fs.existsSync(status))
  } finally { other.kill(); fs.rmSync(status, { force: true }) }
})

// T10: `tincan app` names the app's address; the link with its key goes only to a person's terminal.
test('app: prints the address, never the key, when an agent may be reading', async () => {
  const th = setUp()
  const { VERSION } = await import('../lib/runtime.js')
  const token = 'f'.repeat(48)
  fs.writeFileSync(path.join(th, 'ui-token'), token)
  fs.writeFileSync(path.join(th, 'status.json'), JSON.stringify({ pid: process.pid, updated: new Date().toISOString(), version: VERSION, root: ROOT, app: 'http://127.0.0.1:4999' }))
  try {
    // No `open` or `xdg-open` on PATH: the CLI prints where to go instead of opening it.
    const empty = path.join(root, 'empty-path'); fs.mkdirSync(empty, { recursive: true })
    const r = spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), 'app'], { env: { ...env, PATH: empty }, encoding: 'utf8', cwd: root })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /http:\/\/127\.0\.0\.1:4999/)
    assert.match(r.stdout, /runs .*bin\/tincan app in their own terminal/)
    assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token), 'the key is never printed to a non-terminal')
    // The tincan command for the user's own terminal was written next to the launcher (Fable #2),
    // and works from a shell that knows nothing of Tincan.
    const shim = path.join(th, 'bin', 'tincan')
    assert.equal(fs.statSync(shim).mode & 0o700, 0o700)
    const out = spawnSync(shim, ['version'], { env: { HOME: env.HOME, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    assert.equal(out.stdout, VERSION + '\n', out.stderr)
    const who = spawnSync(shim, ['whoami'], { env: { HOME: env.HOME, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    assert.match(who.stdout, /^dee\n/, 'it uses this Tincan folder (TINCAN_HOME)')
  } finally { fs.rmSync(path.join(th, 'status.json'), { force: true }) }
})
