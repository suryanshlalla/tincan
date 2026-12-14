// Randomized (seeded) robustness tests, no dependencies.
//   node --test test/fuzz.test.mjs            (FUZZ_SEED=123 to reproduce a run)
// 1. Feeds random/garbage/oversized/unicode JSON-RPC lines to mcp.js over stdio.
// 2. Feeds random input to pure parsers exported from lib/.
// Uses a throwaway TINCAN_HOME and never calls `setup`, so no daemon starts.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-fuzz-'))
const PORT = 20000 + Math.floor(Math.random() * 20000)
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ uiPort: PORT, notify: false }))
process.env.TINCAN_HOME = HOME // before the lib imports below read it
after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const SEED = Number(process.env.FUZZ_SEED) || (Date.now() % 1e9)
console.log('fuzz seed:', SEED)

// mulberry32
function prng (seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rnd = prng(SEED)
const int = (n) => Math.floor(rnd() * n)
const pick = (a) => a[int(a.length)]

const ODD = ['', ' ', '\t', 'null', 'true', '0', '-1', '1e999', '"', '\\', '{', '}', '[', ']', '\u0000', '\u0001', '\u007f', '\u0085',
  '\u200b', '\u202e', String.fromCharCode(0x2028), String.fromCharCode(0x2029), '\ufeff', '\ud800', '\u00e9', '\u65e5\u672c\u8a9e', '\ud83d\ude00', '\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67', '../../etc/passwd', '__proto__', 'constructor',
  '"; rm -rf /', '${x}', '<script>', '%00', '\r', '\n']
const text = (max = 20) => { let s = ''; for (let i = int(max); i > 0; i--) s += rnd() < 0.5 ? pick(ODD) : String.fromCharCode(32 + int(95)); return s }
const jsonValue = (depth = 0) => {
  const k = int(depth > 3 ? 5 : 8)
  switch (k) {
    case 0: return null
    case 1: return rnd() < 0.5
    case 2: return pick([0, 1, -1, 1.5, 2 ** 53, 1e308, int(1e6)])
    case 3: case 4: return text(30)
    case 5: case 6: return Array.from({ length: int(4) }, () => jsonValue(depth + 1))
    default: { const o = {}; for (let i = int(4); i > 0; i--) o[rnd() < 0.2 ? '__proto__' : text(8)] = jsonValue(depth + 1); return o }
  }
}

const REAL_TOOLS = ['status', 'setup', 'contacts', 'pair', 'remove', 'talk', 'ask', 'revoke', 'list', 'send', 'review', 'accept', 'received', 'search', 'inbox', 'show', 'answer', 'end']
const METHODS = ['initialize', 'ping', 'tools/list', 'tools/call', 'resources/list', 'prompts/list', 'nope', 'notifications/initialized', '', 'x'.repeat(300)]
// tools/call params can never reach a real handler: either an unknown tool, or a real tool plus an argument
// the schema rejects, so nothing touches the daemon or the network.
const params = (method) => {
  if (method === 'tools/call') {
    const r = rnd()
    if (r < 0.3) return jsonValue()
    if (r < 0.6) return { name: text(12), arguments: jsonValue() }
    return { name: pick(REAL_TOOLS), arguments: { ['__bogus_' + int(99)]: jsonValue() } }
  }
  if (method === 'initialize') return rnd() < 0.5 ? { protocolVersion: text(12) } : jsonValue()
  return rnd() < 0.5 ? undefined : jsonValue()
}

// Split on \n only (node's readline also splits on U+2028/U+2029, which JSON.stringify leaves raw).
function onLines (stream, cb) {
  let buf = ''
  stream.setEncoding('utf8')
  stream.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) !== -1) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) cb(l) } })
}

let nextId = 1
const newId = () => rnd() < 0.5 ? nextId++ : 'id-' + (nextId++) + text(6)

// A case: { line, expect: [ids...] } where ids are the response ids we require, once each.
// The session negotiates 2025-11-25 first, so a batch (removed in 2025-06-18) gets one error.
function makeCase () {
  const r = rnd()
  if (r < 0.40) { // valid request
    const method = pick(METHODS.slice(0, 7)); const id = newId()
    return { line: JSON.stringify({ jsonrpc: '2.0', id, method, params: params(method) }), expect: [id] }
  }
  if (r < 0.55) { // notification
    const method = pick(METHODS)
    return { line: JSON.stringify({ jsonrpc: '2.0', method, params: params(method) }), expect: [] }
  }
  if (r < 0.65) { // garbage that is not JSON
    let s; do { s = '{' + text(60) } while (!s.trim() || (() => { try { JSON.parse(s); return true } catch { return false } })() || /[\r\n]/.test(s))
    return { line: s, expect: [null] }
  }
  if (r < 0.75) { // JSON of the wrong shape, no usable id
    const v = pick([5, 'hi', null, true, {}, { jsonrpc: '2.0' }, { jsonrpc: '1.0', method: 'ping' }, { method: 'ping' }, { jsonrpc: '2.0', method: 5 }])
    if (v && typeof v === 'object' && 'method' in v && v.jsonrpc === '2.0' && typeof v.method !== 'string') return { line: JSON.stringify(v), expect: [null] }
    return { line: JSON.stringify(v), expect: [null] }
  }
  if (r < 0.82) { // wrong jsonrpc version or bad method type, but with an id
    const id = newId()
    return { line: JSON.stringify({ jsonrpc: pick(['1.0', 2, null]), id, method: 'ping' }), expect: [id] }
  }
  if (r < 0.88) { // oversized request
    const id = newId()
    return { line: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'x'.repeat(200000 + int(300000)), arguments: {} } }), expect: [id] }
  }
  if (r < 0.94) { // batch of requests, notifications and junk
    const items = []; const expect = []
    for (let i = int(5); i >= 0; i--) {
      if (rnd() < 0.6) { const id = newId(); items.push({ jsonrpc: '2.0', id, method: pick(['ping', 'tools/list', 'nope']) }); expect.push(id) } else if (rnd() < 0.5) items.push({ jsonrpc: '2.0', method: 'notifications/initialized' })
      else { items.push(pick([1, 'x', null, []])); expect.push(null) }
    }
    return { line: JSON.stringify(items), expect: [null] }
  }
  // request with unicode in the method and params
  const id = newId(); const method = text(10) + 'ping'
  return { line: JSON.stringify({ jsonrpc: '2.0', id, method, params: jsonValue() }), expect: [id] }
}

function checkResponse (m) {
  assert.ok(m && typeof m === 'object' && !Array.isArray(m), 'response must be an object: ' + JSON.stringify(m)?.slice(0, 200))
  assert.equal(m.jsonrpc, '2.0')
  assert.ok('id' in m && (m.id === null || typeof m.id === 'string' || typeof m.id === 'number'), 'bad id: ' + JSON.stringify(m.id))
  assert.ok(('result' in m) !== ('error' in m), 'exactly one of result/error: ' + JSON.stringify(m).slice(0, 200))
  if ('error' in m) {
    assert.ok(Number.isInteger(m.error.code), 'error.code must be an integer')
    assert.equal(typeof m.error.message, 'string')
  }
}

test('mcp.js survives ~2000 fuzzed JSON-RPC lines over stdio', { timeout: 120000 }, async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], {
    env: { ...process.env, TINCAN_HOME: HOME }, stdio: ['pipe', 'pipe', 'pipe'], cwd: HOME
  })
  let exited = null
  child.on('exit', (code, sig) => { exited = { code, sig } })
  child.stdin.on('error', () => {})
  const got = [] // parsed stdout lines
  const bad = [] // stdout lines that are not JSON
  onLines(child.stdout, (l) => { try { got.push(JSON.parse(l)) } catch { bad.push(l.slice(0, 200)) } })
  child.stderr.resume()
  try {

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } }) + '\n')
  const cases = [{ expect: ['init'] }, ...Array.from({ length: 2000 }, makeCase)]
  for (const c of cases) if (c.line) child.stdin.write(c.line + '\n')
  const sentinel = 'sentinel-' + SEED
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: sentinel, method: 'ping' }) + '\n')

  const t0 = Date.now()
  while (!got.some(m => m && m.id === sentinel) && !exited && Date.now() - t0 < 60000) await new Promise(r => setTimeout(r, 20))
  await new Promise(r => setTimeout(r, 300)) // stragglers
  assert.equal(exited, null, 'mcp.js exited: ' + JSON.stringify(exited))
  assert.deepEqual(bad, [], 'stdout must only carry JSON lines')

  // Expected: id -> count, and the null-id count.
  const want = new Map(); let wantNull = 0
  for (const c of cases) for (const id of c.expect) id === null ? wantNull++ : want.set(id, (want.get(id) || 0) + 1)
  assert.equal(got.filter(Array.isArray).length, 0, 'no batch replies on 2025-11-25')
  const single = got.filter(m => m.id !== sentinel)
  for (const m of single) checkResponse(m)

  const seen = new Map(); let seenNull = 0
  for (const m of single) m.id === null ? seenNull++ : seen.set(m.id, (seen.get(m.id) || 0) + 1)
  const mismatches = []
  for (const [id, n] of want) if (seen.get(id) !== n) mismatches.push(`id ${JSON.stringify(id)}: want ${n}, got ${seen.get(id) || 0}`)
  for (const [id] of seen) if (!want.has(id)) mismatches.push(`unexpected response for id ${JSON.stringify(id)}`)
  assert.deepEqual(mismatches.slice(0, 10), [], `seed ${SEED}: request/response mismatch (${mismatches.length})`)
  assert.equal(seenNull, wantNull, `seed ${SEED}: null-id error responses`)
  } finally { child.kill() }
})

// The real handlers of all 18 tools, set up and with a "running" daemon (a status file naming
// this process, so no network), fed hostile arguments: names of Object.prototype properties,
// huge strings, wrong types, control and bidi characters. Every string has at least one control
// character, so no name, code or id is valid and nothing reaches a friend, the network or a folder
// outside this home; a few plausible values (a real contact, a real conversation) let calls go deeper.
test('all 18 tool handlers survive hostile arguments; friend text stays fenced', { timeout: 120000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-fuzz-tools-'))
  const proj = path.join(home, 'proj'); fs.mkdirSync(proj)
  const write = (f, v) => fs.writeFileSync(path.join(home, f), JSON.stringify(v), { mode: 0o600 })
  const { VERSION } = await import('../lib/runtime.js')
  write('config.json', { uiPort: 20000 + int(20000), notify: false })
  write('identity.json', { name: 'amy', publicKey: 'a'.repeat(64), secretKey: 'c'.repeat(128), setup: true })
  write('contacts.json', { ben: { key: 'b'.repeat(64), proto: 3, caps: ['xfer', 'ask'] } })
  const status = () => write('status.json', { pid: process.pid, updated: new Date().toISOString(), version: VERSION, root: ROOT, online: [] })
  status()
  const keep = setInterval(status, 5000)
  // A conversation whose friend-written parts carry a marker.
  const MARK = 'FUZZ-FRIEND-MARK'
  const conv = 'abcdef012345'
  fs.mkdirSync(path.join(home, 'convs'), { recursive: true })
  write('convs/' + conv + '.json', { id: conv, peer: 'b'.repeat(64), peerName: 'ben', role: 'initiator', objective: 'x', status: 'waiting', question: MARK + ' q', report: null, created: new Date().toISOString(), updated: new Date().toISOString(), turns: [{ from: 'them', text: MARK + '\u001b[2J\u202e', at: new Date().toISOString(), id: 'aaaaaaaaaaaa' }] })
  write('index.json', [{ id: conv, peerName: 'ben', role: 'initiator', status: 'waiting', messages: 1, created: new Date().toISOString(), updated: new Date().toISOString() }])

  const CTRL = ['\u0000', '\u0007', '\u001b[31m', '\u202e', '\u2066', '\u200b', '\ufeff', '\r', '\u0085', String.fromCharCode(0x2028)]
  const hostileString = () => {
    const r = rnd()
    if (r < 0.15) return 'a'.repeat(5000 + int(200000)) + pick(CTRL)
    return text(int(3) ? 20 : 4) + pick(CTRL) + text(10)
  }
  const hostile = () => {
    const r = rnd()
    if (r < 0.5) return hostileString()
    if (r < 0.6) return Array.from({ length: int(150) }, () => rnd() < 0.7 ? hostileString() : jsonValue())
    if (r < 0.7) return JSON.parse('{"__proto__": {"polluted": 1}, "constructor": "x"}')
    return pick([0, -1, 1.5, 2 ** 53, 121, 1e308, true, false, {}, [], '5'])
  }
  const plausible = { contact: () => 'ben', friend: () => 'ben', id: () => pick([conv, 'last']), transcript: () => rnd() < 0.5, query: () => pick(['fuzz-friend', 'q']), file: () => pick(['a.txt', '../identity.json']) }

  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], { env: { ...process.env, TINCAN_HOME: home, CLAUDE_PROJECT_DIR: proj }, stdio: ['pipe', 'pipe', 'pipe'], cwd: proj })
  let exited = null
  child.on('exit', (code, sig) => { exited = { code, sig } })
  child.stdin.on('error', () => {})
  const got = new Map(); const bad = []
  onLines(child.stdout, (l) => { try { const m = JSON.parse(l); got.set(m.id, m) } catch { bad.push(l.slice(0, 200)) } })
  child.stderr.resume()
  try {
    const ask = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    ask('init', 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })
    ask('list', 'tools/list', {})
    while (!got.has('list') && !exited) await new Promise(r => setTimeout(r, 20))
    const schemas = Object.fromEntries(got.get('list').result.tools.map(t => [t.name, t.inputSchema.properties]))
    assert.deepEqual(Object.keys(schemas).sort(), [...REAL_TOOLS].sort())

    const sent = []
    for (let i = 0; i < 1200; i++) {
      const name = REAL_TOOLS[i % REAL_TOOLS.length]
      const args = {}
      // Every known argument, hostile (or now and then plausible, but never for accept: a real
      // id there with a hostile folder could write outside this home).
      for (const k of Object.keys(schemas[name])) if (rnd() < 0.8) args[k] = plausible[k] && name !== 'accept' && rnd() < 0.4 ? plausible[k]() : hostile()
      if (rnd() < 0.1) args[pick(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])] = hostile()
      const id = 'call-' + i
      sent.push(id)
      ask(id, 'tools/call', { name, arguments: args })
      if (i % 50 === 0) await new Promise(r => setTimeout(r, 10))
    }
    const t0 = Date.now()
    while (sent.some(id => !got.has(id)) && !exited && Date.now() - t0 < 90000) await new Promise(r => setTimeout(r, 50))
    assert.equal(exited, null, 'mcp.js exited: ' + JSON.stringify(exited))
    assert.deepEqual(bad, [], 'stdout must only carry JSON lines')
    for (const id of sent) {
      const m = got.get(id)
      assert.ok(m, `seed ${SEED}: no reply to ${id}`)
      assert.ok(m.result && !m.error, `seed ${SEED}: ${id} got a JSON-RPC error: ` + JSON.stringify(m).slice(0, 300))
      const text = m.result.content.map(c => c.text).join('\n')
      assert.equal(typeof text, 'string')
      assert.doesNotMatch(text, /TypeError|ReferenceError|Cannot read properties|is not a function|Internal error/, `seed ${SEED}: ${id}: ${text.slice(0, 300)}`)
      // The friend's words appear only inside a fence, and never next to a ready-made command.
      const outside = text.replace(/<(UNTRUSTED-[a-f0-9]{12})>[\s\S]*?<\/\1>/g, '')
      assert.ok(!outside.includes(MARK), `seed ${SEED}: unfenced friend text in ${id}: ${text.slice(0, 300)}`)
      assert.doesNotMatch(text, /tincan answer [a-f0-9]{12}/)
    }
  } finally {
    child.kill(); clearInterval(keep)
    // A hostile `setup` name can rename the identity, and a rename restarts the daemon: a real
    // one may have started for this home. Stop it before deleting the home.
    await new Promise(r => setTimeout(r, 1500))
    try {
      const st = JSON.parse(fs.readFileSync(path.join(home, 'status.json'), 'utf8'))
      if (st.pid !== process.pid) process.kill(st.pid, 'SIGTERM')
    } catch {}
    try {
      for (const line of execFileSync('ps', ['axeww', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n')) {
        if (line.includes('daemon.js') && line.includes('TINCAN_HOME=' + home)) process.kill(Number(line.trim().split(' ')[0]), 'SIGTERM')
      }
    } catch {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) // a stopping daemon may still write
  }
})

// mcp.js splits stdin on "\n" only: readline used to split on U+2028/U+2029 too, which
// JSON.stringify leaves raw, so a valid request got two parse errors.
test('a request containing raw U+2028 / U+2029 gets one normal response', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], { env: { ...process.env, TINCAN_HOME: HOME }, stdio: ['pipe', 'pipe', 'pipe'], cwd: HOME })
  try {
    const out = []
    onLines(child.stdout, (l) => out.push(JSON.parse(l)))
    child.stderr.resume()
    for (const ch of [String.fromCharCode(0x2028), String.fromCharCode(0x2029)]) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'ls', method: 'ping', params: { note: 'a' + ch + 'b' } }) + '\n')
    }
    // A reply that carries one (here the unknown method's name) escapes it, so no reader splits it.
    let raw = ''
    child.stdout.on('data', d => { raw += d })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'echo', method: 'x' + String.fromCharCode(0x2028) + 'y' }) + '\n')
    await new Promise(r => setTimeout(r, 1500))
    assert.deepEqual(out.map(m => m.id), ['ls', 'ls', 'echo'])
    assert.ok(out.slice(0, 2).every(m => 'result' in m))
    assert.equal(out[2].error.message, 'Method not found: x' + String.fromCharCode(0x2028) + 'y')
    assert.ok(raw.includes('x\\u2028y') && !raw.includes(String.fromCharCode(0x2028)), 'escaped on the wire')
  } finally { child.kill() }
})

test('mcp.js accepts \\r\\n line ends, a request split across writes, and drops an oversized line once', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], { env: { ...process.env, TINCAN_HOME: HOME }, stdio: ['pipe', 'pipe', 'pipe'], cwd: HOME })
  try {
    const out = []
    onLines(child.stdout, (l) => out.push(JSON.parse(l)))
    child.stderr.resume()
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'crlf', method: 'ping' }) + '\r\n')
    const split = JSON.stringify({ jsonrpc: '2.0', id: 'split', method: 'ping' })
    child.stdin.write(split.slice(0, 10)); await new Promise(r => setTimeout(r, 50)); child.stdin.write(split.slice(10) + '\n')
    // 5 MB without a newline, then its end and a normal request: one error, then the normal reply.
    child.stdin.write('{"jsonrpc":"2.0","id":"big","method":"ping","params":{"x":"' + 'a'.repeat(5 * 1024 * 1024))
    child.stdin.write('"}}\n' + JSON.stringify({ jsonrpc: '2.0', id: 'after', method: 'ping' }) + '\n')
    await new Promise(r => setTimeout(r, 1500))
    assert.deepEqual(out.map(m => m.id), ['crlf', 'split', null, 'after'])
    assert.equal(out[2].error.code, -32700)
  } finally { child.kill() }
})

test('pure parsers in lib/ never throw on garbage and keep their invariants', async () => {
  const { safeRelPath, scanText, annotatePatch, LIMITS } = await import('../lib/scan.js')
  const { parseReply, neverShareValues, briefCheck } = await import('../lib/brain.js')
  const { redactValues, findValue } = await import('../lib/scan.js')
  const { parseWorkerOutput, CAPS } = await import('../lib/worker.js')
  const { cmpVersion } = await import('../lib/runtime.js')
  const { versionOf } = await import('../lib/envcard.js')
  const { clean } = await import('../lib/store.js')

  const junk = () => rnd() < 0.15 ? JSON.stringify(jsonValue()) : text(80)
  const jsonish = () => rnd() < 0.5 ? '{' + text(60) + '}' : JSON.stringify(jsonValue()) + text(5)
  for (let i = 0; i < 3000; i++) {
    const s = junk()
    // safeRelPath: throws Error, or returns a clean relative POSIX path.
    try {
      const out = safeRelPath(s)
      assert.equal(typeof out, 'string')
      assert.ok(out.length > 0 && out.length <= LIMITS.pathLen)
      assert.ok(!out.startsWith('/') && !out.split('/').some(p => p === '..' || p === '' || p === '.' || p.toLowerCase() === '.git' || p.startsWith('-')), 'unsafe path accepted: ' + JSON.stringify(s))
      // eslint-disable-next-line no-control-regex
      assert.ok(!/[\\\u0000-\u001f\u007f]/.test(out))
    } catch (e) { assert.ok(e instanceof Error, 'safeRelPath threw a non-Error') }
    // scanText: string or null.
    const r = scanText(s, { neverShare: [text(5), 5, null] })
    assert.ok(r === null || typeof r === 'string')
    assert.ok(!r || !r.includes(s) || s.length < 4, 'scanText must not echo input')
    assert.equal(typeof annotatePatch(s), 'string')
    assert.equal(typeof clean(s), 'string')
    // A never-share line of garbage gives values that the matcher finds in the brief they came
    // from (so withheldBrief hides them), and briefCheck gives only text.
    const brief = '## Never share\n- ' + s.replace(/[\r\n]/g, ' ')
    const nv = neverShareValues(brief)
    for (const x of nv) assert.equal(findValue(brief, [x]), x, JSON.stringify([brief, x]))
    assert.ok(briefCheck(brief).problems.every(p => typeof p === 'string'))
    assert.equal(typeof redactValues(s, nv), 'string')
    const o = junk(); const cv = cmpVersion(s, o); assert.ok(cv === -1 || cv === 0 || cv === 1, 'cmpVersion returned ' + cv + ' for ' + JSON.stringify([s, o]))
    const v = versionOf(s); assert.ok(v === null || /^\d+(\.\d+)+$/.test(v))
    // Model-output parsers never throw and cap their output.
    const raw = jsonish()
    const p = parseReply(raw)
    assert.equal(typeof p.ok, 'boolean'); assert.ok(p.message.length <= 4000 && p.report.length <= 4000 && p.askHuman.length <= 600)
    const w = parseWorkerOutput(raw, { dir: '/tmp/x', kind: pick(['review', 'files']) })
    assert.equal(typeof w.ok, 'boolean')
    assert.ok(w.summary.length <= CAPS.summary && w.findings.length <= CAPS.findings && w.questions.length <= CAPS.questions)
    for (const f of w.findings) assert.ok(f.text.length <= CAPS.findingText && ['high', 'medium', 'low'].includes(f.severity))
  }
  // Specific secret shapes are caught even with invisible characters spliced in.
  for (let i = 0; i < 200; i++) {
    const key = 'ghp_' + Array.from({ length: 30 }, () => pick('abcXYZ0189')).join('')
    const at = 2 + int(20)
    const split = key.slice(0, at) + pick(['\u200b', '\u2060', '\ufeff', '\u00ad']) + key.slice(at)
    assert.ok(scanText(text(10) + ' ' + split + ' ' + text(10)), 'missed split key: ' + JSON.stringify(split))
  }
})
