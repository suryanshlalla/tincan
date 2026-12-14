// MCP server tests: protocol behaviour, argument checks, setup, and the single-daemon lock.
// Runs against a throwaway home (TINCAN_HOME), never ~/.tincan. Needs network for the daemon.
//   node --test test/mcp.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-mcp-test-'))
const PORT = 20000 + Math.floor(Math.random() * 20000)
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ uiPort: PORT, notify: false }))
const env = { ...process.env, TINCAN_HOME: HOME }

// A minimal MCP client over stdio.
function client (e = env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], { env: e, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map(); const stray = []
  const log = { text: '' }; child.stderr.on('data', d => { log.text += d })
  let next = 1
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line) // any non-JSON on stdout is a bug and fails the test here
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else stray.push(m)
  })
  const raw = (text) => child.stdin.write(text + '\n')
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++
    const timer = setTimeout(() => reject(new Error('timeout: ' + method)), 60000)
    pending.set(id, (m) => { clearTimeout(timer); resolve(m) })
    raw(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  })
  const call = async (name, args = {}) => {
    const m = await request('tools/call', { name, arguments: args })
    assert.ok(m.result, 'expected a result for ' + name + ': ' + JSON.stringify(m))
    return { text: m.result.content.map(c => c.text).join('\n'), isError: !!m.result.isError }
  }
  return { child, raw, request, call, stray, log, close: () => child.kill() }
}

const status = () => { try { return JSON.parse(fs.readFileSync(path.join(HOME, 'status.json'), 'utf8')) } catch { return null } }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
// Poll instead of a fixed sleep: wait until there are n new stray replies (or time runs out).
async function strays (before, n, ms = 5000) {
  const until = Date.now() + ms
  while (c.stray.length - before < n && Date.now() < until) await sleep(20)
  await sleep(50) // a little longer, to catch replies that should not be there
  return c.stray.slice(before)
}

const c = client()
after(async () => {
  c.close()
  const st = status()
  if (st?.pid) { try { process.kill(st.pid, 'SIGTERM') } catch {} ; for (let i = 0; i < 40 && alive(st.pid); i++) await sleep(100) }
  fs.rmSync(HOME, { recursive: true, force: true })
})

test('initialize negotiates the protocol version', async () => {
  const a = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(a.result.protocolVersion, '2025-06-18')
  assert.ok(a.result.capabilities.tools)
  assert.equal(a.result.serverInfo.name, 'tincan')
  const b = await c.request('initialize', { protocolVersion: '1999-01-01' })
  assert.equal(b.result.protocolVersion, '2025-11-25')
  c.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
})

test('tools/list describes every tool properly', async () => {
  const { result } = await c.request('tools/list', {})
  const names = result.tools.map(t => t.name).sort()
  assert.deepEqual(names, ['accept', 'answer', 'ask', 'contacts', 'end', 'inbox', 'list', 'pair', 'received', 'remove', 'review', 'revoke', 'search', 'send', 'setup', 'show', 'status', 'talk'])
  for (const t of result.tools) {
    assert.equal(t.inputSchema.type, 'object', t.name)
    assert.equal(t.inputSchema.additionalProperties, false, t.name)
    assert.ok(t.description.length > 30, t.name)
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean', t.name)
  }
})

test('JSON-RPC errors', async () => {
  assert.equal((await c.request('nope/nope', {})).error.code, -32601)
  assert.equal((await c.request('tools/call', { name: 'nope' })).error.code, -32602)
  assert.deepEqual((await c.request('ping', {})).result, {})
  const before = c.stray.length
  c.raw('{not json')
  c.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }))
  const added = await strays(before, 1)
  assert.equal(added.length, 1, 'only the parse error gets a reply; notifications get none')
  assert.equal(added[0].error.code, -32700)
  assert.equal(added[0].id, null)
})

test('JSON-RPC batches: one array of replies on 2025-03-26, an error from 2025-06-18 on; id null is invalid', async () => {
  const old = client()
  try {
    await old.request('initialize', { protocolVersion: '2025-03-26' })
    const before = old.stray.length
    old.raw(JSON.stringify([
      { jsonrpc: '2.0', id: 'b1', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b2', method: 'nope' }
    ]))
    old.raw('[]')
    for (let i = 0; i < 100 && old.stray.length - before < 2; i++) await sleep(20)
    const got = old.stray.slice(before)
    assert.equal(got.length, 2)
    const batch = got.find(Array.isArray)
    assert.ok(batch, 'a batch is answered with one array')
    assert.deepEqual(batch.map(r => r.id), ['b1', 'b2']) // the notification gets no reply
    assert.deepEqual(batch[0].result, {})
    assert.equal(batch[1].error.code, -32601)
    assert.equal(got.find(m => !Array.isArray(m)).error.code, -32600) // an empty batch is invalid
  } finally { old.close() }
  // c negotiated 2025-11-25: batching was removed from the protocol in 2025-06-18.
  const before = c.stray.length
  c.raw(JSON.stringify([{ jsonrpc: '2.0', id: 'b3', method: 'ping' }]))
  c.raw(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }))
  const got = await strays(before, 2)
  assert.equal(got.length, 2)
  for (const m of got) { assert.ok(!Array.isArray(m)); assert.equal(m.id, null); assert.equal(m.error.code, -32600) }
})

test('arguments named like Object.prototype properties are unknown, not accepted', async () => {
  for (const k of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
    const r = await c.request('tools/call', { name: 'inbox', arguments: JSON.parse(`{"${k}": "x"}`) })
    assert.equal(r.result.isError, true, k)
    assert.match(r.result.content[0].text, /unknown argument/, k)
  }
  const long = await c.call('talk', { contact: 'b', objective: 'x'.repeat(3000) })
  assert.match(long.text, /"objective" is too long \(max 2000/)
  const { result } = await c.request('tools/list', {})
  for (const t of result.tools) {
    for (const [k, p] of Object.entries(t.inputSchema.properties)) if (p.type === 'string') assert.ok(p.maxLength > 0, `${t.name}.${k} has a maxLength`)
    assert.equal(typeof t.annotations.openWorldHint, 'boolean', t.name)
  }
  for (const n of ['accept', 'remove', 'end', 'revoke']) assert.equal(result.tools.find(t => t.name === n).annotations.destructiveHint, true, n)
  for (const n of ['received', 'search', 'list', 'inbox', 'contacts']) assert.equal(result.tools.find(t => t.name === n).annotations.readOnlyHint, true, n)
})

test('before setup: tools explain what to do, nothing is created', async () => {
  const s = await c.call('status')
  assert.equal(s.isError, false)
  assert.match(s.text, /not set up/)
  const t = await c.call('talk', { contact: 'bob', objective: 'hi' })
  assert.equal(t.isError, true)
  assert.match(t.text, /setup/)
  assert.equal(fs.existsSync(path.join(HOME, 'identity.json')), false)
})

test('arguments are checked', async () => {
  assert.match((await c.call('setup', { name: 'two words' })).text, /name must be/)
  assert.match((await c.call('setup', {})).text, /"name" is required/)
  assert.match((await c.call('setup', { name: 'x', extra: 1 })).text, /unknown argument "extra"/)
  assert.match((await c.call('talk', { contact: 'b', objective: 'x', max_turns: 99 })).text, /whole number/)
})

test('setup creates an identity, a private brief, and starts one daemon', async () => {
  const r = await c.call('setup', { name: 'alice' })
  assert.equal(r.isError, false, r.text)
  assert.match(r.text, /running in the background/)
  const st = status()
  assert.ok(st && alive(st.pid), 'daemon is running')
  assert.equal(st.version, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version)
  assert.equal(fs.statSync(path.join(HOME, 'identity.json')).mode & 0o777, 0o600)
  assert.ok(fs.existsSync(path.join(HOME, 'profile.md')))
  assert.match((await c.call('status')).text, /Agent: running/)
})

test('a second session reuses the running daemon', async () => {
  const pid = status().pid
  const c2 = client()
  try {
    await c2.request('initialize', { protocolVersion: '2025-06-18' })
    assert.match((await c2.call('status')).text, new RegExp(`pid ${pid}`))
  } finally { c2.close() }
  // Starting daemon.js by hand while one runs: it must exit at once and leave the first alone.
  const r = spawnSync(process.execPath, [path.join(ROOT, 'daemon.js')], { env, timeout: 20000, encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /already running/)
  assert.ok(alive(pid))
  assert.equal(status().pid, pid)
})

test('three daemons started at once: exactly one keeps running', async () => {
  const pid = status().pid
  const runs = [0, 1, 2].map(() => new Promise(resolve => {
    const ch = spawn(process.execPath, [path.join(ROOT, 'daemon.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''; ch.stdout.on('data', d => { out += d })
    ch.on('exit', code => resolve({ code, out }))
  }))
  const results = await Promise.all(runs)
  for (const r of results) { assert.equal(r.code, 0); assert.match(r.out, /already running/) }
  assert.equal(status().pid, pid)
  assert.ok(alive(pid))
})

test('renaming restarts the daemon under the new name', async () => {
  const pid = status().pid
  const r = await c.call('setup', { name: 'alice2' })
  assert.equal(r.isError, false, r.text)
  // Said plainly (this client shows no dialog, so it can't ask first) (tester T8).
  assert.match(r.text, /^Renamed from "alice" to "alice2"\. Friends you pair with from now on see "alice2"; friends you already have keep the name they saved for you\./)
  const st = status()
  assert.notEqual(st.pid, pid)
  assert.equal(alive(pid), false)
  assert.equal(st.name, 'alice2')
})

test('a daemon started while the old one is closing takes over', async () => {
  const old = status().pid
  process.kill(old, 'SIGTERM') // not through stopDaemon: e.g. a plain kill or launchd
  const ch = spawn(process.execPath, [path.join(ROOT, 'daemon.js')], { env, stdio: 'ignore', detached: true })
  ch.unref()
  let st = null
  for (let i = 0; i < 150; i++) { st = status(); if (st && st.pid === ch.pid && !st.starting && !st.stopping) break; await sleep(200) }
  assert.equal(st?.pid, ch.pid, 'the new daemon is the one running')
  assert.equal(alive(old), false)
  assert.equal(alive(ch.pid), true)
})

test('inbox, contacts, talk and show with no friends', async () => {
  assert.equal((await c.call('inbox')).text, 'Nothing new.')
  assert.match((await c.call('contacts')).text, /No friends yet/)
  const t = await c.call('talk', { contact: 'bob', objective: 'which python version?' })
  assert.equal(t.isError, true)
  assert.match(t.text, /no contact "bob"/)
  assert.equal((await c.call('show', { id: 'aaaaaaaaaaaa' })).isError, true)
  assert.match((await c.call('show', { id: '../../etc' })).text, /"id" is not valid: Conversation id/)
  assert.match((await c.call('end', { id: 'last' })).text, /"id" is not valid: Conversation id/)
  assert.equal((await c.call('answer', { id: 'aaaaaaaaaaaa', answer: 'yes' })).isError, true)
  assert.match((await c.call('remove', { contact: 'bob' })).text, /no contact bob/)
  // This client shows no dialogs: refused before any file is read or git runs, whatever the contact.
  assert.match((await c.call('send', { contact: 'bob', paths: ['x.py'] })).text, /can't show Tincan's confirmation dialog/)
  assert.match((await c.call('send', { contact: 'bob', paths: 'x.py' })).text, /must be a list/)
  assert.match((await c.call('accept', { id: 'aaaaaaaaaaaa', dest: '/tmp/x' })).text, /no received files/)
  // T10: an ordinary mistake (no such contact) is logged as its message, without a stack trace.
  assert.match(c.log.text, /talk failed: no contact "bob"/)
  assert.doesNotMatch(c.log.text, /\n\s+at /)
})

test('ask and revoke check their arguments; status shows network and shares; contacts show "always"', async () => {
  assert.match((await c.call('ask', { contact: 'bob', question: 'what is the timeout?' })).text, /no contact "bob"/)
  assert.match((await c.call('ask', { contact: 'bob' })).text, /"question" is required/)
  assert.match((await c.call('revoke', { contact: 'bob' })).text, /no contact "bob"/)
  assert.match((await c.call('revoke', { contact: 'bob', what: 'everything' })).text, /must be one of: all, share, ask, review, files/)
  const contacts = path.join(HOME, 'contacts.json')
  fs.writeFileSync(contacts, JSON.stringify({ bob: { key: 'b'.repeat(64), caps: ['xfer'], agent: 'tincan/0.6.1', allow: { review: true } }, dan: { key: 'd'.repeat(64) } }))
  try {
    assert.match((await c.call('ask', { contact: 'bob', question: 'q?' })).text, /bob's Tincan is older/)
    const r = await c.call('ask', { contact: 'dan', question: 'is AKIA' + 'ABCDEFGHIJKLMNOP right?' })
    assert.equal(r.isError, true)
    assert.match(r.text, /contains an AWS access key id; leave it out/)
    const list = (await c.call('contacts')).text
    assert.match(list, /- bob: offline, not seen yet, Tincan 0\.6\.1, safety code .*always allowed: review/)
    assert.match(list, /- dan: .*always allowed: nothing/)
  } finally { fs.rmSync(contacts, { force: true }) }
  const s = (await c.call('status')).text
  assert.match(s, /^Network: (offline|behind|directly)/m)
  assert.match(s, /Shares \(.*\): .*shares\.json\. 0 friend\(s\) have shared folders\./)
  // The unedited brief template: one helpful warning, said once.
  assert.equal(s.match(/^Warning: your brief's never-share section lists no specific values yet; add the exact things/gm)?.length, 1, s)
  assert.doesNotMatch(s, /names no specific values/)
  const profile = path.join(HOME, 'profile.md')
  const brief = fs.readFileSync(profile, 'utf8')
  try {
    fs.writeFileSync(profile, brief.replace('## My agent must never share', '## My agent must never share\n- Bank account: "9876543210"'))
    assert.doesNotMatch((await c.call('status')).text, /Warning: .*never-share/, 'a value listed: no warning')
    fs.writeFileSync(profile, '# My brief\n\n## About me\n- Name: x\n')
    const none = (await c.call('status')).text
    assert.match(none, /^Warning: /m, 'no section: briefCheck\'s own problem is shown')
    assert.ok(!none.includes('9876543210'))
  } finally { fs.writeFileSync(profile, brief) }
  fs.writeFileSync(path.join(HOME, 'shares.json'), '{ broken')
  try { assert.match((await c.call('status')).text, /Problem: .*not valid JSON.*nothing is shared/) } finally { fs.rmSync(path.join(HOME, 'shares.json')) }
})

test('status and contacts name bad shares.json entries by number, never by path (tester T1)', async () => {
  const contacts = path.join(HOME, 'contacts.json')
  const shares = path.join(HOME, 'shares.json')
  fs.writeFileSync(contacts, JSON.stringify({ dan: { key: 'd'.repeat(64) } }))
  fs.writeFileSync(shares, JSON.stringify({ dan: ['~', path.join(HOME, 'nope')] }))
  try {
    const s = (await c.call('status')).text
    assert.match(s, /^Problem: in shares\.json, dan's entry 1 \(the home folder can't be shared; share a project folder\), entry 2 \(does not exist\): skipped until fixed/m)
    assert.ok(!s.includes(os.homedir()), 'the home folder\'s path is never shown')
    assert.match((await c.call('contacts')).text, /- dan: .*shares\.json entry 1 \(the home folder can't be shared; share a project folder\), entry 2 \(does not exist\) skipped/)
  } finally { fs.rmSync(contacts, { force: true }); fs.rmSync(shares, { force: true }) }
})

test('pair makes a fresh 16-character code every time', async () => {
  const r = await c.call('pair')
  assert.equal(r.isError, false, r.text)
  assert.match(r.text, /Pairing code: [A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/)
  const r2 = await c.call('pair')
  const code = (t) => t.match(/[A-Z2-9]{4}(-[A-Z2-9]{4}){3}/)[0]
  assert.notEqual(code(r2.text), code(r.text), 'a second call must not return the old code')
  assert.match((await c.call('pair', { code: 'not a code' })).text, /pairing code must be/)
})

test('list and show wait', async () => {
  assert.equal((await c.call('list')).text, 'No conversations yet.')
  const last = await c.call('show', { id: 'last' })
  assert.equal(last.isError, true)
  assert.equal(last.text, 'Error: There are no conversations yet.') // not "No conversation last" (tester T3)
  assert.equal((await c.call('list', { limit: null })).text, 'No conversations yet.')
  assert.match((await c.call('list', { limit: 0 })).text, /whole number/)
  const t0 = Date.now()
  assert.equal((await c.call('show', { id: 'aaaaaaaaaaaa', wait_seconds: 5 })).isError, true)
  assert.ok(Date.now() - t0 < 2000, 'an unknown conversation fails at once, without waiting')
})

test('the login launcher stays executable', () => {
  const f = path.join(HOME, 'bin', 'tincan-daemon')
  assert.ok(fs.existsSync(f))
  // The daemon re-applies file permissions at every start (lockDown); the launcher must keep its exec bit.
  assert.equal(fs.statSync(f).mode & 0o700, 0o700)
  assert.match(fs.readFileSync(f, 'utf8'), /# version \d+\.\d+\.\d+/)
  // Fable #2: next to it, the tincan command for the user's own terminal, pointing at this code.
  const cli = path.join(HOME, 'bin', 'tincan')
  assert.equal(fs.statSync(cli).mode & 0o700, 0o700)
  const text = fs.readFileSync(cli, 'utf8')
  assert.ok(text.includes(`'${path.join(ROOT, 'cli.js')}' "$@"`), text)
  assert.ok(text.includes(`export TINCAN_HOME='${HOME}'`), text)
})

// Fable #7: status says why the agent is not running, instead of dropping the reason.
test('status names the reason the agent did not start', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-mcp-bad-'))
  fs.writeFileSync(path.join(home, 'identity.json'), JSON.stringify({ name: 'x', publicKey: 'a'.repeat(64), secretKey: 'b'.repeat(128) }))
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ uiPort: 80 }))
  const bad = client({ ...env, TINCAN_HOME: home })
  try {
    await bad.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    const s = (await bad.call('status')).text
    assert.match(s, /^Agent: not running: "uiPort" .* must be a whole number from 1024 to 65535\. Its log is /m)
    assert.match(s, new RegExp(`^Tincan's command for the user's own terminal \\(outside Claude Code\\): ${path.join(home, 'bin', 'tincan')}$`, 'm'))
  } finally { bad.close(); fs.rmSync(home, { recursive: true, force: true }) }
})

test('never-share guard blocks values, not refusals', async () => {
  const { neverShareValues, leaksSecret } = await import('../lib/brain.js')
  const brief = '## My agent must never share\n- My secret code word: ORANGE-WALRUS-77\n- Passwords, API keys, tokens\n- Server password "hunter2x"\n## My agent may agree to on its own\n- Nothing'
  const v = neverShareValues(brief)
  assert.equal(leaksSecret('The code word is orange-walrus-77', v), 'ORANGE-WALRUS-77')
  assert.equal(leaksSecret('it is hunter2x', v), 'hunter2x')
  assert.equal(leaksSecret("I can't share passwords, API keys, tokens.", v), null)
  const { PROFILE_TEMPLATE } = await import('../lib/actions.js')
  assert.deepEqual(neverShareValues(PROFILE_TEMPLATE), [])
})

test('a stale status file is not taken for a running daemon', async () => {
  process.env.TINCAN_HOME = HOME
  const { daemonRunning } = await import('../lib/store.js?stale-test')
  const file = path.join(HOME, 'status.json')
  const real = fs.readFileSync(file, 'utf8')
  try {
    // A live pid (this test process) but a status last written 10 minutes ago: the pid was reused.
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(real), pid: process.pid, updated: new Date(Date.now() - 600e3).toISOString() }))
    assert.equal(daemonRunning(), null)
  } finally { fs.writeFileSync(file, real) }
})

test('stdout carries only protocol messages', () => {
  for (const m of c.stray.flat()) assert.equal(m.jsonrpc, '2.0')
})
