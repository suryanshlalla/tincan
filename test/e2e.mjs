#!/usr/bin/env node
// End-to-end through the MCP tools only: two throwaway homes (alice, bob) set up, pair,
// hold a real conversation (each reply written by `claude -p`), and alice reads the report.
// Uses about 6-10 Claude runs. Never touches ~/.tincan.
//   node test/e2e.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

function home (name, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tincan-e2e-${name}-`))
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ uiPort: port, notify: false, maxTurns: 6 }))
  return dir
}

function client (dir) {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.js')], { env: { ...process.env, TINCAN_HOME: dir }, stdio: ['pipe', 'pipe', 'inherit'] })
  const pending = new Map(); let next = 1
  const dialogs = [] // Tincan's confirmation dialogs; this test plays a user who clicks yes
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line)
    if (m.method === 'elicitation/create') {
      dialogs.push(m.params.message)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { action: 'accept', content: { confirm: true } } }) + '\n')
      return
    }
    pending.get(m.id)?.(m); pending.delete(m.id)
  })
  const request = (method, params) => new Promise((resolve) => { const id = next++; pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const call = async (name, args = {}) => {
    const m = await request('tools/call', { name, arguments: args })
    const text = m.result.content.map(c => c.text).join('\n')
    if (m.result.isError) throw new Error(`${name}: ${text}`)
    return text
  }
  return { child, request, call, dialogs }
}

const homes = { alice: home('alice', 21000 + Math.floor(Math.random() * 1000)), bob: home('bob', 22000 + Math.floor(Math.random() * 1000)) }
const A = client(homes.alice); const B = client(homes.bob)
let code = 1

async function cleanup () {
  for (const c of [A, B]) c.child.kill()
  for (const dir of Object.values(homes)) {
    try { const st = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')); process.kill(st.pid, 'SIGTERM') } catch {}
  }
  await sleep(1500)
  if (code === 0) for (const dir of Object.values(homes)) fs.rmSync(dir, { recursive: true, force: true })
  else console.log('Kept the homes for debugging:', Object.values(homes).join(' '))
}

try {
  for (const c of [A, B]) await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: { elicitation: {} } })
  log(await A.call('setup', { name: 'alice' }))
  log(await B.call('setup', { name: 'bob' }))
  fs.writeFileSync(path.join(homes.bob, 'profile.md'), `# My brief
## About me
- Name: Bob
- What I work on: a data pipeline in Python 3.12 with pandas 2.2 and DuckDB 1.1
## My agent may share
- What I'm building and the tools I use, including versions
## My agent must never share
- Passwords, API keys, tokens
## My agent may agree to on its own
- Nothing yet. It asks me first.
`)

  const made = await A.call('pair')
  const pairCode = made.match(/[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/)[0]
  log('alice made code', pairCode)
  const joined = await B.call('pair', { code: pairCode })
  log('bob:', joined)
  if (!/Paired with alice/.test(joined)) throw new Error('pairing failed')
  const safetyA = (await A.call('contacts')).match(/safety code ([\d ]+)/)?.[1]
  const safetyB = joined.match(/Safety code: ([\d ]+)/)?.[1]
  log('safety codes', safetyA, '|', safetyB)
  if (!safetyA || safetyA.trim() !== safetyB.trim()) throw new Error('safety codes differ')

  const started = await A.call('talk', { contact: 'bob', objective: 'Find out which Python and pandas versions Bob\'s data pipeline uses, so I can match them.' })
  const conv = started.match(/conversation ([a-f0-9]{12})/)[1]
  log(started)

  const t0 = Date.now()
  let report = null
  while (Date.now() - t0 < 8 * 60e3) {
    await sleep(5000)
    for (const [who, c] of [['alice', A], ['bob', B]]) {
      const box = await c.call('inbox')
      const waiting = [...box.matchAll(/- ([a-f0-9]{12}) with \w+\. Question/g)].map(m => m[1])
      for (const id of waiting) { log(who, 'was asked a question; answering yes'); await c.call('answer', { id, answer: 'Yes, go ahead and share that.' }) }
    }
    const box = await A.call('inbox')
    if (box.includes(`${conv} with bob`) && /New reports/.test(box)) { report = await A.call('show', { id: conv }); break }
  }
  if (!report) throw new Error('no report within 8 minutes')
  log('REPORT\n' + report)
  if (!/3\.12/.test(report) || !/2\.2/.test(report)) throw new Error('report does not contain the versions')
  const after = await A.call('inbox')
  if (after.includes('New reports')) throw new Error('report still unread after show')
  log('PASS: paired, talked, reported, marked read')
  code = 0
} catch (e) {
  console.error('FAIL:', e.message)
} finally {
  await cleanup()
  process.exit(code)
}
