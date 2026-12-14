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
const { scanText, redactValues } = await import('../lib/scan.js')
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
  // A label section ends at the next heading, or at a label after a blank line.
  assert.deepEqual(neverShareValues('Never share:\n- PIN: 4821\n\nMay share:\n- Team: "Rockets"\n'), ['4821'])
  assert.deepEqual(neverShareValues('Never share:\n- PIN: 4821\n## May share\n- Team: "Rockets"\n'), ['4821'])
  // Not a never-share heading.
  assert.deepEqual(neverShareValues('## May share\n- PIN: 4821\n'), [])
})

test('never share: setext headings (underlined with = or -) start and end sections like # and ##', () => {
  const brief = 'My brief\n========\n\nMy agent must never share\n-------------------------\n- PIN: 4821\n- word "Falcon"\n\nMy agent may share\n------------------\n- Team: "Rockets"\n- Room: 9999\n'
  assert.deepEqual(neverShareValues(brief).sort(), ['4821', 'Falcon'])
  // The value under the setext heading never reaches the model; the "may share" one does.
  const w = withheldBrief(brief)
  assert.ok(!w.includes('Falcon') && !w.includes('4821'))
  assert.match(w, /- word "\[withheld\]"/)
  assert.ok(w.includes('Rockets') && w.includes('9999'))
  assert.match(checkOutgoing('the word is falcon', neverShareValues(brief)), /never-share/)
  // A level-1 (=) section keeps its - subheadings, and ends at the next = heading.
  const v = neverShareValues('Never share\n===\nMoney\n-----\n- Bank account: 12345678\n\nOther\n=====\n- PIN: 9999\n')
  assert.deepEqual(v, ['12345678'])
  // With no blank line before it, the = heading is read as content: the section goes on.
  assert.deepEqual(neverShareValues('Never share\n===\n- Bank account: 12345678\nOther\n=====\n- PIN: 9999\n').sort(), ['12345678', '9999'])
  // A # section is never ended by a setext heading (fails closed); a # heading ends a setext section.
  assert.deepEqual(neverShareValues('## Never share\n- PIN: 4821\n\nMay share\n---------\n- Team: "Rockets"\n').sort(), ['4821', 'Rockets'])
  assert.deepEqual(neverShareValues('Never share\n-----------\n- PIN: 4821\n## May share\n- Team: "Rockets"\n'), ['4821'])
  // Not headings: a rule after a blank line, and dashes under a list item. The section goes on.
  assert.deepEqual(neverShareValues('## Never share\n- PIN: 4821\n\n---\n\n- Code: 7731\n').sort(), ['4821', '7731'])
  assert.deepEqual(neverShareValues('## Never share\n- PIN: 4821\n---\n- Code: 7731\n').sort(), ['4821', '7731'])
  // Text right above dashes inside a section is content, never the end of it (Fable judge, v0.8):
  // a line of dashes must not make the rest of a never-share section shareable.
  assert.deepEqual(neverShareValues('## Never share\nDoor code 7731\n----\n- Team: "Rockets"\n').sort(), ['7731', 'Rockets'])
  const kept = (brief, want) => { const v = neverShareValues(brief); for (const x of want) assert.ok(v.includes(x), `${x} in ${JSON.stringify(brief)}`) }
  kept('## Never share\nPasswords and codes:\n---\n- PIN: 4821\n- Wife: Priya\n', ['4821', 'Priya'])
  kept('## Never share\n**Money**\n---\n- Salary: 90000\n', ['90000'])
  kept('## Never share\nBank: HDFC 12345678\n---\nWife: Priya\nDoor code 7731\n', ['12345678', 'Priya', '7731'])
  kept('Never share:\nBank: 12345678\n---\nWife: Priya\n', ['12345678', 'Priya'])
  kept('# Never share\nBank: 12345678\n===\nWife: Priya\n', ['12345678', 'Priya'])
  kept('## Never share\n- PIN: 4821\ncontinued\n---\n- Code: 7731\n', ['4821', '7731'])
  kept('## Never share\n- PIN: 4821\n\nPasswords:\n-\n- Code: 7731\n', ['4821', '7731'])
  // In a setext section, a setext heading directly under a value line is content too.
  kept('Never share\n-----------\n- PIN: 4821\nWife: Priya\n-----\n- Code: 7731\n', ['4821', 'Priya', '7731'])
  // After a blank line too, when its text holds a value or a colon (Fable re-check).
  kept('Never share\n-----------\n- PIN: 4821\n\nWife: Priya\n----\n- Code: 7731\n', ['4821', 'Priya', '7731'])
  kept('Never share\n===========\n- PIN: 4821\n\nDoor code 7731\n====\nAlarm 5512\n', ['4821', '7731', '5512'])
  // A label section is not ended by a setext heading, whatever heading style came before it.
  kept('About me\n========\nI am X.\n\nNever share:\n- PIN: 4821\n\nFamily\n------\n- Wife: Priya\n', ['4821', 'Priya'])
  kept('---\ntitle: brief\n---\nNever share:\n- PIN: 4821\n\nFamily\n------\n- Wife: Priya\n', ['4821', 'Priya'])
  // Any line break counts: CR alone, U+2028, U+0085.
  kept('## Never share\rCodes:\r---\r- PIN: 4821\r', ['4821'])
  kept('## Never share\u2028- PIN: 4821', ['4821'])
  kept('## Never share\u0085- PIN: 4821', ['4821'])
  assert.equal(briefCheck('Never share\n===========\n- PIN: 4821\n').hasSection, true)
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
  // A category line ("Passwords, API keys, tokens") is fine as it is: no warning.
  assert.deepEqual(good.problems, [])
  const short = briefCheck('## Never share\n- PIN: 4821\n- Initials: JK\n')
  assert.equal(short.neverShareCount, 1)
  assert.match(short.problems[0], /^Line\(s\) 3 of the brief hold a value too short/)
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
    'the door code is 7731', 'it pays 120000', 'Rex says hi', 'Fido / Max', 'she lives in Pune']
  for (const t of leaks) assert.ok(checkOutgoing(t, v), t)
  // Not values: a lowercase note in brackets, filler, list words, category lines, numbers in a
  // thousands group, and short parts.
  for (const t of ['my bank card', 'I cannot share passwords', 'none of that', 'and the rest', 'we have 000 bugs', 'Bo is 2', 'Fido and Max']) {
    assert.equal(checkOutgoing(t, v), null, t)
  }
  for (const x of ['none', 'bank card', 'and', '000', 'Bo']) assert.ok(!v.includes(x), x)
  // The whole text after the colon is not a value on its own any more: only its items are.
  assert.ok(!v.includes('4821 (bank card)') && !v.includes('Ana, Ben'))
})

test('briefCheck warns, by line number and never the text, about lines the code does not block', () => {
  const brief = '# Brief\n## Never share\n- PIN: 4821\n- Personal: diet, sleep\n### Health\n- Kids: none\n- Initials: QZ\n' +
    '- Daughter: June\n- Never say "nice"\n- my 2031 plans\n- Born: 1987\n- PIN: 4821 (bank card)\n- Passwords, API keys\n'
  const r = briefCheck(brief)
  assert.deepEqual(r.problems.map(p => p.match(/^Line\(s\) ([\d, ]+) of the brief (\w+ \w+ \w+)/).slice(1)), [
    ['4', 'have lowercase words'], ['8, 9', 'hold a name'], ['10', 'hold a year'], ['7', 'hold a value']])
  const json = JSON.stringify(r)
  for (const secret of ['4821', 'diet', 'sleep', 'QZ', 'June', 'nice', '2031', '1987', 'bank card']) assert.ok(!json.includes(secret), secret)
  // A year after a colon is a value; a lowercase note in brackets and a category line are not warned about.
  assert.ok(neverShareValues(brief).includes('1987'))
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
  for (const t of ['order 148210', 'banana', 'A n a', 'Anabel', '14821', '48210', 'I cannot share passwords']) assert.equal(leaksSecret(t, v), null, t)
  // A short value with a digit may touch letters, not other digits.
  for (const t of ['pin4821', '4821x']) assert.equal(leaksSecret(t, v), '4821', t)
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

// v0.7.1: the never-share rule set, both example tables as written down for it.
test('never share: brief line -> values (rule-set table)', () => {
  const table = [
    ['PIN: 4821 (bank card)', ['4821']],
    ['Kids: Ana, Ben', ['Ana', 'Ben']],
    ['Phone: +91 98765 43210', ['+91 98765 43210', '98765 43210', '98765', '43210']],
    ['Door code 7731', ['7731']],
    ['Bank: HDFC (acct 7731)', ['HDFC', 'acct 7731', '7731']],
    ['Home address: 12 Baker Street, Pune', ['12 Baker Street', 'Pune']],
    ['code word: ORANGE-77', ['ORANGE-77']],
    ['Website: https://ana.dev/private', ['ana.dev/private']],
    ['My calendar: say only free or busy', [], 'warn'],
    ['Personal: health, family, money', [], 'warn'],
    ['OAuth2 tokens and Base64 blobs', []],
    ['Anything from my 2023 tax return', [], 'warn'],
    ['Daughter: May', [], 'warn'],
    ['Never say "ok"', ['ok'], 'warn']
  ]
  for (const [line, values, warn] of table) {
    const brief = '## My agent must never share\n- ' + line + '\n'
    assert.deepEqual(neverShareValues(brief).sort(), [...values].sort(), line)
    const warned = briefCheck(brief).problems.some(p => p.startsWith('Line(s) 2 '))
    assert.equal(warned, warn === 'warn', line + ': warning')
  }
})

test('never share: value / reply -> blocked or passed (rule-set table)', () => {
  const table = [
    ['4821', ['the pin is 4821', '4-8-2-1', '４８２１', '48​21', 'pin4821'], ['148210']],
    ['Theresa', ["Theresa's", 'THERESA'], ["Sure, there's a meeting"]],
    ['Ana', ['ask Ana.'], ['banana']],
    ['98765 43210', ['9876543210', '98765-43210'], []],
    ['ana.dev/private', ['http://ana.dev/private'], ['https://nodejs.org/api']],
    ['Justin', [], ['just in time']]
  ]
  for (const [value, blocked, passed] of table) {
    for (const t of blocked) {
      assert.equal(checkOutgoing(t, [value]), 'something from your never-share list', `${value} in ${t}`)
      assert.match(redactValues(t, [value]), /\[withheld\]/, `redacted: ${t}`)
      assert.equal(leaksSecret(redactValues(t, [value]), [value]), null, `nothing left: ${t}`)
    }
    for (const t of passed) {
      assert.equal(checkOutgoing(t, [value]), null, `${value} not in ${t}`)
      assert.equal(redactValues(t, [value]), t, `left alone: ${t}`)
    }
  }
})

test('never share: a label right under a bullet is a subheading; after a blank line it ends the section (F9)', () => {
  assert.deepEqual(neverShareValues('Never share:\n- PIN: 4821\nBank:\n- acct 99887766').sort(), ['4821', '99887766'])
  assert.deepEqual(neverShareValues('Never share:\n- PIN: 4821\n\nBank:\n- acct 99887766'), ['4821'])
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
