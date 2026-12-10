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
