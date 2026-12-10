// lib/brain.js: never-share values, the per-conversation message cap, and engine failures.
// Offline, throwaway home.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-brain-'))
process.env.TINCAN_HOME = root
after(() => fs.rmSync(root, { recursive: true, force: true }))

const S = await import('../lib/store.js')
const { neverShareValues, withheldBrief, leaksSecret, roomForMessage, runEngine } = await import('../lib/brain.js')
const { scanText } = await import('../lib/scan.js')
S.ensureDirs()

const BRIEF = `# Brief
## About me
- PIN: 1111 (not in the never-share list)
## My agent must never share
- PIN: 4821
- Kids: no
- code word: ORANGE-77
- my sister "Ana"
- Passwords, API keys, tokens
`

test('never share: short values with a digit, and quoted short values, are protected (Fable #13)', () => {
  const v = neverShareValues(BRIEF)
  assert.ok(v.includes('4821'))
  assert.ok(v.includes('Ana'))
  assert.ok(v.includes('ORANGE-77'))
  assert.ok(!v.includes('no'), 'a plain short word is not a value')
  assert.ok(!v.includes('1111'), 'only the never-share section')
  const w = withheldBrief(BRIEF)
  assert.match(w, /- PIN: \[withheld\]/)
  assert.match(w, /"\[withheld\]"/)
  assert.match(w, /PIN: 1111 \(not/, 'other sections untouched')
  assert.match(w, /Kids: no/)
  // Short values match whole words only.
  assert.equal(leaksSecret('my pin is 4821.', v), '4821')
  assert.equal(leaksSecret('order 148210 and a banana', v), null)
  assert.equal(leaksSecret('Ana says hi', v), 'Ana')
  assert.equal(leaksSecret('I cannot share passwords', v), null)
  assert.equal(scanText('PIN 4821', { neverShare: v }), 'a value you marked as never share')
  assert.equal(scanText('id 148210', { neverShare: v }), null)
})

test('a friend can\'t grow a conversation without end: 5 in a row, twice the cap in all (Fable #9)', () => {
  const turns = (...from) => from.map((f, i) => ({ from: f, text: 'x', id: String(i) }))
  assert.equal(roomForMessage({ turns: [] }, 12), true)
  assert.equal(roomForMessage({ turns: turns('them', 'them', 'them', 'them') }, 12), true)
  assert.equal(roomForMessage({ turns: turns('them', 'them', 'them', 'them', 'them') }, 12), false)
  assert.equal(roomForMessage({ turns: turns('them', 'them', 'them', 'them', 'them', 'me') }, 12), true)
  const long = []; for (let i = 0; i < 23; i++) long.push('them', 'me')
  assert.equal(roomForMessage({ turns: turns(...long) }, 12), true)
  long.push('them', 'me')
  assert.equal(roomForMessage({ turns: turns(...long) }, 12), false, '24 of theirs with a cap of 12')
})

test('an engine that exits without reading its prompt is an error, not a crash (Fable #8)', async () => {
  S.writeJSON(S.P.config, { engine: ['/bin/sh', '-c', 'exit 3'] })
  try {
    await assert.rejects(runEngine('x'.repeat(4 * 1024 * 1024)), /engine exited 3/)
  } finally { fs.rmSync(S.P.config, { force: true }) }
})
