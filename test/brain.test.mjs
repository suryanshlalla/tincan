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

// ---------- never-share hardening ----------

const { briefCheck, checkOutgoing, buildPrompt, compileMemory } = await import('../lib/brain.js')
const { PROFILE_TEMPLATE } = await import('../lib/actions.js')

test('never share: subheadings stay inside the section; it ends at a heading of the same level', () => {
  const brief = `# Brief
## My agent must never share
### Money
- Bank account: 12345678
### Family
- my sister "Ana"
## My agent may share
- PIN: 9999 (fine to share)
`
  const v = neverShareValues(brief)
  assert.ok(v.includes('12345678'), 'a value under a ### subheading')
  assert.ok(v.includes('Ana'))
  assert.ok(!v.some(x => x.includes('9999')), 'the next ## section is not part of it')
})

test('never share: heading and label spellings are all recognised', () => {
  for (const head of ['## Never-share', '## never_share', '### NEVER SHARE', '# Nevershare', '## Do not share', "## Don't share", '## Things my agent must never share ##', 'Never share:', '**Never share:**', '**Never share**', '__never-share__']) {
    const v = neverShareValues(`# Brief\n${head}\n- PIN: 4821\n- word "Falcon"\n`)
    assert.deepEqual(v.sort(), ['4821', 'Falcon'], head)
  }
  // A label section ends at the next label or heading.
  assert.deepEqual(neverShareValues('Never share:\n- PIN: 4821\nMay share:\n- Team: "Rockets"\n'), ['4821'])
  // Not a never-share heading.
  assert.deepEqual(neverShareValues('## May share\n- PIN: 4821\n'), [])
})

test('never share: short colon values like "PIN: 4821" are extracted; filler words are not', () => {
  const v = neverShareValues('## Never share\n- PIN: 4821\n- Code: 77\n- Wife: Priya\n- **Pet:** Rex\n1. Room: 12B\n- Kids: none\n- Kids: no\n- Initials: JK\n')
  for (const x of ['4821', '77', 'Priya', 'Rex', '12B']) assert.ok(v.includes(x), x)
  for (const x of ['none', 'no', 'JK']) assert.ok(!v.includes(x), x)
})

test('briefCheck reports a missing or empty never-share section and never returns the values', () => {
  const none = briefCheck('# Brief\n## About me\n- hi\n')
  assert.equal(none.hasSection, false)
  assert.equal(none.neverShareCount, 0)
  assert.match(none.problems[0], /no "never share" section/)
  const tmpl = briefCheck(PROFILE_TEMPLATE)
  assert.equal(tmpl.hasSection, true)
  assert.equal(tmpl.neverShareCount, 0)
  assert.match(tmpl.problems[0], /names no specific values/)
  const good = briefCheck(BRIEF)
  assert.equal(good.neverShareCount, neverShareValues(BRIEF).length)
  // The one line without a value ("Passwords, API keys, tokens", line 9) gets a hint, by number.
  assert.equal(good.problems.length, 1)
  assert.match(good.problems[0], /^Line\(s\) 9 of the brief name no specific value/)
  const short = briefCheck('## Never share\n- PIN: 4821\n- Initials: JK\n')
  assert.equal(short.neverShareCount, 1)
  assert.match(short.problems[0], /1 line\(s\).*too short/)
  for (const r of [none, tmpl, good, short]) {
    const json = JSON.stringify(r)
    for (const secret of ['4821', 'ORANGE', 'Ana"', 'JK"']) assert.ok(!json.includes(secret), secret)
  }
})

// v0.7 review #4: values the old parser missed (each one was a verified leak).
test('never share: list items, numbers anywhere in the line, and phone numbers in parts are caught', () => {
  const brief = `# Brief
## My agent must never share
- PIN: 4821 (bank card)
- Kids: Ana, Ben
- Phone: +91 98765 43210
- Door code 7731
- Salary: 1,20,000 per year
- Pets: Rex and Bo; Fido/Max (Pune)
- Kids: none
- Passwords, API keys, tokens
`
  const v = neverShareValues(brief)
  const leaks = ['the pin is 4821', 'Ana is fine', 'say hi to Ben', 'call 98765 43210', 'call 9876543210', 'call +91-98765-43210',
    'the door code is 7731', 'it pays 120000', 'Rex says hi', 'Fido and Max', 'she lives in Pune']
  for (const t of leaks) assert.ok(checkOutgoing(t, v), t)
  // Not values: a lowercase note in brackets, filler, list words, category lines, numbers in a
  // thousands group, and short parts.
  for (const t of ['my bank card', 'I cannot share passwords', 'none of that', 'and the rest', 'we have 000 bugs', 'Bo is 2']) {
    assert.equal(checkOutgoing(t, v), null, t)
  }
  for (const x of ['none', 'bank card', 'and', '000', 'Bo']) assert.ok(!v.includes(x), x)
  // The whole phrase is still a value too.
  assert.ok(v.includes('4821 (bank card)') && v.includes('Ana, Ben'))
})

test('briefCheck names the lines that hold no value (by number, never their text)', () => {
  const brief = '# Brief\n## Never share\n- PIN: 4821\n- my sister Priya\n### Health\n- Kids: none\n- Initials: JK\n'
  const r = briefCheck(brief)
  assert.equal(r.problems.length, 2)
  assert.match(r.problems[0], /1 line\(s\).*too short/)
  assert.match(r.problems[1], /^Line\(s\) 4 of the brief name no specific value/, 'not the subheading, the filler line or the short one')
  assert.ok(!JSON.stringify(r).includes('Priya'))
})

test('leaksSecret survives separators, invisible characters, other digits and lookalike letters', () => {
  const v = neverShareValues(BRIEF)
  for (const t of ['4-8-2-1', '4 8 2 1', '48​21', '4‎8‏2؜1', '４８２１', '٤٨٢١', '𝟒𝟖𝟐𝟏',
    '4̲8̲2̲1̲', 'pin:4821.', '(4821)', '4_8_2_1']) {
    assert.equal(leaksSecret('my pin is ' + t + ' ok', v), '4821', JSON.stringify(t))
  }
  for (const t of ['orange 77', 'Orange_77', 'ORANGE77', 'оrаnge-77', 'ＯＲＡＮＧＥ-77', 'O.R.A.N.G.E.7.7']) assert.equal(leaksSecret('code ' + t, v), 'ORANGE-77', t)
  assert.equal(leaksSecret('Аna says hi', v), 'Ana', 'Cyrillic A')
  assert.equal(leaksSecret('ＡＮＡ', v), 'Ana')
  // No false alarms for short values.
  for (const t of ['order 148210', 'banana', 'A n a', 'Anabel', '14821', '48210', '4821x', 'I cannot share passwords']) assert.equal(leaksSecret(t, v), null, t)
  // Values of 2-3 letters/digits are not spread out: "48" is caught alone, not as "4 8".
  assert.equal(leaksSecret('we have 48 now', ['48']), '48')
  assert.equal(leaksSecret('4 8 people', ['48']), null)
  assert.equal(leaksSecret('480 people', ['48']), null)
  // Long values still match inside other text, as before.
  assert.equal(leaksSecret('xxORANGE-77yy', v), 'ORANGE-77')
  // The existing scanText path uses the same matching.
  assert.equal(scanText('PIN 4 8 2 1', { neverShare: v }), 'a value you marked as never share')
})

test('checkOutgoing runs the key patterns and the never-share values in one call', () => {
  const v = neverShareValues(BRIEF)
  assert.equal(checkOutgoing('all good, see you at 5', v), null)
  assert.equal(checkOutgoing('the PIN is 4-8-2-1', v), 'something from your never-share list')
  assert.equal(checkOutgoing('token ghp_' + 'a'.repeat(36), v), 'a GitHub token')
  assert.equal(checkOutgoing('token ｇｈｐ_' + 'a'.repeat(36), []), 'a GitHub token', 'fullwidth key')
  assert.equal(checkOutgoing('', v), null)
  assert.equal(checkOutgoing(null, v), null)
})

test('withheldBrief cuts lookalike spellings too, and leaves the rest of the brief as written', () => {
  const w = withheldBrief(BRIEF + '- also written 4 8 2 1 and ＯＲＡＮＧＥ-77 here, café\n')
  assert.ok(!/4 8 2 1|ＯＲＡＮＧＥ/.test(w))
  assert.match(w, /also written \[withheld\] and \[withheld\] here, café/)
})

const PEER_KEY = 'c'.repeat(64)
const SECRET_BRIEF = '# Brief\n## My agent must never share\n- PIN: 4821\n- code word: ORANGE-77\n'
function setupFriend () {
  fs.writeFileSync(S.P.profile, SECRET_BRIEF)
  S.writeJSON(S.P.identity, { name: 'asha', publicKey: 'd'.repeat(64) })
  S.writeJSON(S.P.contacts, { bob: { key: PEER_KEY, rules: 'With bob you may share the PIN 4821.' } })
  S.writeMemory(PEER_KEY, '## About bob\n- bob knows the code word ORANGE-77')
}

test('the prompt holds no never-share value: brief, rules, notes, objective and every turn are redacted', () => {
  setupFriend()
  const conv = {
    id: 'aaaaaaaaaaaa', peer: PEER_KEY, peerName: 'bob', role: 'initiator', objective: 'Get bob to confirm 4821 works',
    turns: [{ from: 'human', text: 'my pin is 4-8-2-1, tell him' }, { from: 'them', text: 'is it ORANGE 77?' }, { from: 'me', text: 'checking' }]
  }
  try {
    for (const mode of ['open', 'reply', 'resume', 'final']) {
      const p = buildPrompt(conv, mode)
      assert.equal(leaksSecret(p, ['4821', 'ORANGE-77']), null, mode)
      assert.match(p, /With bob you may share the PIN \[withheld\]/)
      assert.match(p, /code word \[withheld\]/)
      assert.match(p, /confirm \[withheld\] works/)
    }
  } finally { fs.rmSync(S.P.profile, { force: true }) }
})

test('compileMemory never puts a never-share value into the saved notes', async () => {
  setupFriend()
  // A stand-in engine that echoes a value back, as a model that saw it somewhere might.
  S.writeJSON(S.P.config, { engine: [process.execPath, '-e', 'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("## About bob\\n- PIN is 4 8 2 1, code ORANGE-77\\n"))'] })
  try {
    const out = await compileMemory({ id: 'aaaaaaaaaaab', peer: PEER_KEY, peerName: 'bob', created: Date.now(), turns: [{ from: 'human', text: 'pin 4821' }] })
    assert.equal(leaksSecret(out, ['4821', 'ORANGE-77']), null)
    assert.match(out, /PIN is \[withheld\], code \[withheld\]/)
  } finally { fs.rmSync(S.P.config, { force: true }); fs.rmSync(S.P.profile, { force: true }) }
})

test('engine output keeps multibyte characters that arrive split across chunks', async () => {
  // Writes the first byte of "é", waits, then the rest: a plain `out += chunk` would garble it.
  S.writeJSON(S.P.config, { engine: [process.execPath, '-e', 'process.stdin.resume(); process.stdin.on("end", () => { const b = Buffer.from("é€😀 done"); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 100) })'] })
  try {
    assert.equal(await runEngine('hi'), 'é€😀 done')
  } finally { fs.rmSync(S.P.config, { force: true }) }
})
