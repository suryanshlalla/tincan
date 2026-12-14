// lib/runtime.js: never signal a process that is not a Tincan daemon; say why a daemon didn't start.
// Throwaway home; the only daemon started exits at once (bad port).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-runtime-'))
process.env.TINCAN_HOME = root
after(() => fs.rmSync(root, { recursive: true, force: true }))

const S = await import('../lib/store.js')
const R = await import('../lib/runtime.js')
S.ensureDirs()
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

test('a stale status file naming an unrelated live process: it is never signalled (tester T11)', async () => {
  const other = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
  try {
    assert.equal(R.isTincanDaemon(other.pid), false)
    assert.equal(R.isTincanDaemon(process.pid), false)
    S.writeJSON(S.P.status, { pid: other.pid, updated: new Date().toISOString(), version: '0.0.1' })
    assert.ok(S.daemonRunning(), 'looks like a running (older) daemon')
    assert.equal(await R.stopDaemon(), true)
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(alive(other.pid), true, 'not signalled')
    assert.equal(fs.existsSync(S.P.status), false, 'the stale status file is gone')
  } finally { other.kill() }
})

test('a bad uiPort is named in the reason, not "did not start in time" (tester T12)', async () => {
  S.writeJSON(S.P.identity, { name: 'x', publicKey: 'a'.repeat(64), secretKey: 'b'.repeat(128) })
  S.writeJSON(S.P.config, { uiPort: 80 })
  const r = await R.ensureDaemon({ timeoutMs: 4000 })
  assert.equal(r.ok, false)
  assert.match(r.reason, /"uiPort" .* must be a whole number from 1024 to 65535/)
})

// Fable #2: the `tincan` command for the user's own terminal follows the newest code folder, like
// the launcher: plugin updates move the code, and an older session must not point it back.
test('the tincan command in Tincan\'s folder follows the newest code folder', () => {
  const ROOT = R.ROOT
  const shim = S.CLI_PATH
  const read = () => fs.readFileSync(shim, 'utf8')
  R.writeLauncher()
  assert.ok(read().includes(`# version ${R.VERSION}\n`))
  assert.ok(read().includes(`exec "$NODE" '${path.join(ROOT, 'cli.js')}' "$@"`))
  assert.equal(fs.statSync(shim).mode & 0o777, 0o700)
  fs.writeFileSync(shim, '#!/bin/sh\n# version 0.0.1\n# root /home/x/old\n') // an older version's
  R.writeLauncher()
  assert.ok(read().includes(path.join(ROOT, 'cli.js')))
  const newer = fs.mkdtempSync(path.join(root, 'newer-')); fs.writeFileSync(path.join(newer, 'cli.js'), '')
  fs.writeFileSync(shim, `#!/bin/sh\n# version 99.0.0\n# root ${newer}\n`)
  R.writeLauncher()
  assert.ok(read().includes(`# root ${newer}`), 'a newer version is left in place')
  fs.rmSync(newer, { recursive: true })
  R.writeLauncher()
  assert.ok(read().includes(path.join(ROOT, 'cli.js')), 'unless its code folder is gone')
})

test('commands are shown with ~ for the home folder, and quoted when they need it', () => {
  assert.equal(S.shownPath('/home/x/.tincan/bin/tincan', '/home/x'), '~/.tincan/bin/tincan')
  assert.equal(S.shownPath('/srv/t/bin/tincan', '/home/x'), '/srv/t/bin/tincan')
  assert.equal(S.shownPath("/home/x/my it's/bin/tincan", '/home/x'), "'/home/x/my it'\\''s/bin/tincan'")
})
