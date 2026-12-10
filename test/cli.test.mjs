// cli.js argument handling: help anywhere prints help and does nothing else; unknown options and
// extra arguments are refused before any command runs (tester T5: "uninstall --help" uninstalled).
// A fake HOME and a fake launchctl first on PATH: nothing here can reach the real login items.
//   node --test test/cli.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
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
  assert.match(cli('talk', 'nobody', '-x is broken').stderr, /no contact/)
})
