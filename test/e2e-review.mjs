#!/usr/bin/env node
// End-to-end handoff through the MCP tools: alice sends a branch with a planted bug to bob's agent
// for review, bob allows it, bob's sandboxed reviewer (real `claude -p`) finds the bug, and the
// findings come back to alice. Then alice sends files; bob takes them with accept.
// Uses about 2-3 Claude runs. Never touches ~/.tincan.
//   node test/e2e-review.mjs
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `tincan-e2er-${name}-`))

function home (name, port) {
  const dir = tmp(name)
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ uiPort: port, notify: false }))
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

// A repo whose feature branch has an off-by-one bug and a secret file that must never be sent.
function makeRepo () {
  const repo = tmp('repo')
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T')
  fs.writeFileSync(path.join(repo, 'pager.js'), 'export function page (items, n, size) {\n  return items.slice(n * size, (n + 1) * size)\n}\n')
  git('add', '.'); git('commit', '-qm', 'pager')
  git('checkout', '-qb', 'feature')
  fs.writeFileSync(path.join(repo, 'pager.js'), '// Pages are numbered from 1.\nexport function page (items, n, size) {\n  return items.slice(n * size, (n + 1) * size)\n}\n\nexport function lastPage (items, size) {\n  return Math.floor(items.length / size)\n}\n')
  fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=' + 'sk-' + 'test-should-never-leave-1234567890\n') // split so the repo holds no key-shaped string
  git('add', 'pager.js'); git('commit', '-qm', 'pages from 1, lastPage')
  return repo
}

const homes = { alice: home('alice', 26000 + Math.floor(Math.random() * 500)), bob: home('bob', 26600 + Math.floor(Math.random() * 500)) }
const A = client(homes.alice); const B = client(homes.bob)
const repo = makeRepo()
const scripts = tmp('scripts')
fs.writeFileSync(path.join(scripts, 'clean.py'), 'import pandas as pd\nprint(pd.__version__)\n')
fs.writeFileSync(path.join(scripts, 'requirements.txt'), 'pandas>=2.2\n')
const dest = tmp('dest')
let code = 1

async function waitFor (c, id, ms) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const box = await c.call('inbox')
    if (box.includes(id)) return box
    await sleep(2000)
  }
  throw new Error('timed out waiting for ' + id)
}

try {
  for (const c of [A, B]) await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: { elicitation: {} } })
  await A.call('setup', { name: 'alice' }); await B.call('setup', { name: 'bob' })
  const pairCode = (await A.call('pair')).match(/[A-Z2-9]{4}(-[A-Z2-9]{4}){3}/)[0]
  log((await B.call('pair', { code: pairCode })).split('\n')[0])

  // 1. Review: the confirmation dialog shows what would be sent, and never the .env file.
  const sent = await A.call('review', { contact: 'bob', repo, base: 'main', note: 'Pages are now numbered from 1. Is the paging right?' })
  const preview = A.dialogs.at(-1) || ''
  log('DIALOG\n' + preview)
  if (!/Send the changes/.test(preview)) throw new Error('no confirmation dialog before the review was sent')
  if (preview.includes('.env')) throw new Error('.env appears in the review dialog')
  const conv = sent.match(/conversation ([a-f0-9]{12})/)[1]
  log(sent)

  // 2. Bob is asked the first time; he answers "always".
  const box = await waitFor(B, conv, 60000)
  log('BOB INBOX\n' + box)
  await B.call('answer', { id: conv, answer: 'always' })

  // 3. Alice waits for the findings.
  const shown = await A.call('show', { id: conv, wait_seconds: 120 })
  log('ALICE SEES\n' + shown)
  if (!/closed/.test(shown)) throw new Error('review did not finish')
  if (!/page|off.by.one|1/i.test(shown)) throw new Error('findings do not mention the paging bug')
  if (/should-never-leave-1234567890/.test(fs.readFileSync(path.join(homes.bob, 'convs', conv + '.json'), 'utf8'))) throw new Error('the secret reached bob')

  // 4. Files: bob already said "always" for reviews only, so he is asked again for files.
  const s2 = await A.call('send', { contact: 'bob', paths: [scripts], note: 'Two scripts. Will they run on your machine?' })
  const conv2 = s2.match(/conversation ([a-f0-9]{12})/)[1]
  await waitFor(B, conv2, 60000)
  await B.call('answer', { id: conv2, answer: 'yes' })
  const shown2 = await A.call('show', { id: conv2, wait_seconds: 120 })
  log('FILES CHECK\n' + shown2)
  const acc = await B.call('accept', { id: conv2, dest })
  log(acc)
  const landed = fs.readdirSync(dest, { recursive: true }).map(String)
  if (!landed.some(f => f.endsWith('clean.py'))) throw new Error('accept did not deliver the files: ' + landed.join(', '))
  if (!landed.every(f => f.startsWith('from-alice-'))) throw new Error('accept wrote outside its own subfolder')
  // A vague answer must not count as consent.
  const s3 = await A.call('send', { contact: 'bob', paths: [path.join(scripts, 'clean.py')], note: 'One more.' })
  const conv3 = s3.match(/conversation ([a-f0-9]{12})/)[1]
  await waitFor(B, conv3, 60000)
  // The answer tool refuses anything but yes, always or no on a consent question.
  const vague = await B.call('answer', { id: conv3, answer: 'ok, but not now' }).then(() => null, e => e.message)
  if (!/only yes, always or no/.test(vague || '')) throw new Error('a vague answer was taken as consent')
  await sleep(1500)
  if (!(await B.call('inbox')).includes(conv3)) throw new Error('the consent question should still be open')
  await B.call('answer', { id: conv3, answer: 'no' })
  const shown3 = await A.call('show', { id: conv3, wait_seconds: 30 })
  if (!/decided not to review/.test(shown3)) throw new Error('decline did not reach the sender: ' + shown3)
  log('PASS: review found by a sandboxed reviewer, files checked and accepted, vague consent refused, decline reported, secret never sent')
  code = 0
} catch (e) {
  console.error('FAIL:', e.message)
} finally {
  for (const c of [A, B]) c.child.kill()
  for (const dir of Object.values(homes)) {
    try { process.kill(JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')).pid, 'SIGTERM') } catch {}
  }
  await sleep(1500)
  if (code === 0) for (const d of [...Object.values(homes), repo, scripts, dest]) fs.rmSync(d, { recursive: true, force: true })
  else console.log('Kept for debugging:', [...Object.values(homes), repo, scripts, dest].join(' '))
  process.exit(code)
}
