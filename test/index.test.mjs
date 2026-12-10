// The conversation index and what reads it (inbox, list, markSeen, acks), restart recovery,
// "always" made visible and revocable, and the ask tool's checks. Offline, throwaway home.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-index-'))
process.env.TINCAN_HOME = root
after(() => fs.rmSync(root, { recursive: true, force: true }))

const S = await import('../lib/store.js')
const A = await import('../lib/actions.js')
const { nextStep, recoverAction } = await import('../lib/brain.js')
S.ensureDirs()
fs.writeFileSync(S.P.profile, '# Brief\n## My agent must never share\n- code word: ORANGE-WALRUS-77\n')

const BEN = 'b'.repeat(64)
const CARA = 'c'.repeat(64)
S.writeJSON(S.P.contacts, { ben: { key: BEN, safety: '1111 2222 3333', allow: { review: true, ask: true }, lastSeen: new Date(Date.now() - 3 * 3600e3).toISOString(), agent: 'tincan/0.7.0', caps: ['xfer', 'ask'] }, cara: { key: CARA, caps: ['xfer'] } })

let t = Date.parse('2026-12-01T10:00:00Z')
const at = () => new Date(t += 60e3).toISOString()
function conv (id, extra = {}) {
  return { id, peer: BEN, peerName: 'ben', role: 'initiator', objective: 'find out X', status: 'open', created: at(), updated: at(), turns: [{ from: 'human', text: 'find out X', at: at(), id: 'h' + id.slice(1) }], ...extra }
}
const fixtures = [
  conv('a00000000001', { status: 'waiting', question: 'Agree to Thursday?' }),
  conv('a00000000002', { status: 'closed', report: 'They use Python 3.12.' }),
  conv('a00000000003', { status: 'closed', report: 'Already read.' }),
  conv('a00000000004', { role: 'responder', objective: null, turns: [{ from: 'them', text: 'hi', at: at(), id: 'x1' }, { from: 'me', text: 'hello', at: at(), id: 'm00000000001' }] }),
  conv('a00000000005', { kind: 'ask', role: 'responder', peer: CARA, peerName: 'cara', status: 'waiting', question: 'cara asks about your code' }),
  conv('a00000000006', { kind: 'review', status: 'closed', report: 'Findings: none.' })
]

// The inbox as v0.6 computed it, from every conversation file.
function oldInbox () {
  const key = (c) => S.reportKey(c.report)
  const seen = S.readJSON(S.P.seen, {})
  const convs = S.listConvs()
  return {
    needsYou: convs.filter(c => c.status === 'waiting').map(c => ({ id: c.id, with: c.peerName, question: c.question || '' })),
    newReports: convs.filter(c => c.status === 'closed' && c.report && seen[c.id] !== key(c)).map(c => ({ id: c.id, with: c.peerName, objective: c.objective || null, updated: c.updated })),
    inProgress: convs.filter(c => c.status === 'open').map(c => ({ id: c.id, with: c.peerName, role: c.role, messages: c.turns.filter(t => t.from !== 'human').length, updated: c.updated }))
  }
}
const noKind = (box) => Object.fromEntries(Object.entries(box).map(([k, v]) => [k, v.map(r => Object.fromEntries(Object.entries(r).filter(([f]) => f !== 'kind')))]))

test('saveConv keeps one small row per conversation', () => {
  for (const c of fixtures) S.saveConv(c)
  const idx = S.readIndex()
  assert.equal(idx.v, S.INDEX_V)
  assert.equal(Object.keys(idx.convs).length, 6)
  const row = idx.convs.a00000000004
  assert.deepEqual(Object.keys(row).sort(), ['created', 'id', 'kind', 'messages', 'objective', 'peer', 'peerName', 'questionKey', 'reportKey', 'role', 'status', 'updated'])
  assert.equal(row.messages, 2)
  assert.equal(idx.convs.a00000000002.reportKey, S.reportKey('They use Python 3.12.'))
  assert.ok(!JSON.stringify(idx).includes('Agree to Thursday'), 'no question text in the index')
  const long = conv('a00000000007', { objective: 'o'.repeat(500) })
  S.saveConv(long)
  assert.equal(S.readIndex().convs.a00000000007.objective.length, 160)
  fs.rmSync(path.join(S.P.convs, 'a00000000007.json'))
})

test('a rebuild gives the same index as saving one by one', () => {
  const incremental = S.readIndex()
  delete incremental.convs.a00000000007
  S.rebuildIndex()
  assert.deepEqual(S.readIndex(), incremental)
  // A missing index is rebuilt in full on the next save, never written partially.
  fs.rmSync(S.P.index)
  S.saveConv(S.loadConv('a00000000001'))
  assert.equal(Object.keys(S.readIndex().convs).length, 6)
})

test('inbox, list and show("last") come from the index and match the old full read', () => {
  A.markSeen(S.loadConv('a00000000003'))
  assert.deepEqual(noKind(A.inbox()), oldInbox())
  const box = A.inbox()
  assert.deepEqual(box.needsYou.map(c => c.id).sort(), ['a00000000001', 'a00000000005'])
  assert.equal(box.needsYou.find(c => c.id === 'a00000000001').question, 'Agree to Thursday?')
  assert.deepEqual(box.newReports.map(c => c.id).sort(), ['a00000000002', 'a00000000006'])
  assert.equal(A.conversations().length, 6)
  assert.equal(A.conversations()[0].id, S.listIndex()[0].id)
  assert.equal(A.show('last').id, S.listIndex()[0].id)
})

test('inbox and markSeen never list the conversations folder (v0.7 fix)', () => {
  const real = fs.readdirSync
  fs.readdirSync = (p, ...a) => { if (String(p) === S.P.convs) throw new Error('read every conversation'); return real(p, ...a) }
  try {
    A.inbox()
    A.conversations()
    A.markSeen(S.loadConv('a00000000002'))
    assert.equal(A.inbox().newReports.length, 1)
  } finally { fs.readdirSync = real }
})

test('an ack reads only its own conversation (v0.7 fix)', () => {
  const real = fs.readdirSync
  fs.readdirSync = (p, ...a) => { if (String(p) === S.P.convs) throw new Error('read every conversation'); return real(p, ...a) }
  try {
    assert.equal(S.markTurnDelivered(BEN, { id: 'm00000000001', conv: 'a00000000004' }).from, 'me')
    assert.ok(S.loadConv('a00000000004').turns[1].delivered)
    assert.equal(S.markTurnDelivered(BEN, { id: 'm00000000001', conv: 'a00000000004' }), null, 'already delivered')
    assert.equal(S.markTurnDelivered(CARA, { id: 'm00000000001', conv: 'a00000000004' }), null, 'another friend\'s conversation')
    assert.equal(S.markTurnDelivered(BEN, { id: 'm00000000001', conv: '../../etc' }), null)
    assert.equal(S.markTurnDelivered(BEN, { id: 'm00000000001' }), null)
  } finally { fs.readdirSync = real }
})

test('restart recovery: chats that owe a step, asks that were never put to the owner (v0.7 fix)', () => {
  const turns = (...from) => from.map((f, i) => typeof f === 'string' ? { from: f, text: 'x', id: 'i' + i } : { text: 'x', id: 'i' + i, ...f })
  const c = (extra) => ({ id: 'x', status: 'open', role: 'responder', turns: [], ...extra })
  assert.equal(nextStep(c({ turns: turns('them') })), 'reply')
  assert.equal(nextStep(c({ turns: turns({ from: 'them', end: true }) })), 'final')
  assert.equal(nextStep(c({ turns: turns({ from: 'them', hold: true }) })), null)
  assert.equal(nextStep(c({ turns: turns('them', 'me') })), null, 'waiting on them')
  assert.equal(nextStep(c({ role: 'initiator', turns: turns('human') })), 'open')
  assert.equal(nextStep(c({ role: 'initiator', turns: turns('human', 'me', 'them', 'human') })), 'resume')
  assert.equal(nextStep(c({ status: 'waiting', turns: turns('them') })), null)
  assert.equal(nextStep(c({ kind: 'ask', turns: turns('them') })), null, 'asks are the worker\'s')

  const ben = { allow: {} }
  assert.equal(recoverAction(c({ kind: 'ask', turns: turns('them') }), ben), 'consent', 'never answered unasked')
  assert.equal(recoverAction(c({ kind: 'ask', consented: true, turns: turns('them', 'human') }), ben), 'worker', 'the owner said yes')
  // Consent is an explicit flag (Fable #1): a human turn, "always" or an open status is not enough.
  assert.equal(recoverAction(c({ kind: 'ask', turns: turns('them', 'human') }), ben), 'consent')
  assert.equal(recoverAction(c({ kind: 'ask', turns: turns('them') }), { allow: { ask: true } }), 'consent', 'onAsk applies "always"')
  assert.equal(recoverAction(c({ kind: 'review', turns: turns('them') }), ben), 'consent')
  assert.equal(recoverAction(c({ kind: 'review', consented: true, turns: turns('them') }), ben), 'worker')
  assert.equal(recoverAction(c({ kind: 'ask', turns: turns('them', 'me') }), ben), null, 'already answered')
  assert.equal(recoverAction(c({ kind: 'ask', role: 'initiator', turns: turns('human', 'me') }), ben), null)
  assert.equal(recoverAction(c({ kind: 'ask', turns: turns('them') }), null), null, 'friend removed')
  assert.equal(recoverAction(c({ turns: turns('them') }), ben), 'reply')
  // Fable #3: their answer saved but never reported, and a report never written.
  assert.equal(recoverAction(c({ kind: 'ask', role: 'initiator', turns: turns('human', 'me', { from: 'them', end: true }) }), ben), 'theirs')
  assert.equal(recoverAction(c({ kind: 'ask', role: 'initiator', turns: turns('human', 'me', { from: 'them', hold: true }) }), ben), null, 'they are asking their human')
  assert.equal(recoverAction(c({ kind: 'review', role: 'initiator', turns: turns('human', 'me', { from: 'them', end: true }) }), ben), 'theirs')
  assert.equal(recoverAction(c({ status: 'closed', report: null, turns: turns('human', 'me') }), ben), 'report')
  assert.equal(recoverAction(c({ status: 'closed', report: 'done', turns: turns('human', 'me') }), ben), null)
  assert.equal(recoverAction(c({ status: 'waiting', kind: 'ask', turns: turns('them') }), ben), null)
})

test('contacts show last seen, version and "always"; revoke asks the daemon to narrow', () => {
  const [ben, cara] = A.contacts()
  assert.deepEqual(ben.always.sort(), ['ask', 'review'])
  assert.equal(ben.agent, 'tincan/0.7.0')
  assert.equal(A.ago(ben.lastSeen), '3 h ago')
  assert.equal(A.ago(new Date().toISOString()), 'just now')
  assert.equal(A.ago(new Date(Date.now() - 20 * 60e3).toISOString()), '20 min ago')
  assert.equal(A.ago(new Date(Date.now() - 4 * 86400e3).toISOString()), '4 days ago')
  assert.deepEqual(cara.always, [])
  assert.equal(cara.lastSeen, null)

  const before = new Set(fs.readdirSync(S.P.requests))
  assert.deepEqual(A.revoke('BEN', 'ask'), { with: 'ben', what: 'ask' })
  assert.deepEqual(A.revoke('ben'), { with: 'ben', what: 'all' })
  const reqs = fs.readdirSync(S.P.requests).filter(f => !before.has(f)).map(f => S.readJSON(path.join(S.P.requests, f)))
  assert.deepEqual(reqs.map(r => [r.type, r.name, r.what]).sort(), [['revoke', 'ben', 'all'], ['revoke', 'ben', 'ask']])
  assert.throws(() => A.revoke('ben', 'everything'), /revoke one of/)
  assert.throws(() => A.revoke('nobody'), /no contact/)
  for (const f of fs.readdirSync(S.P.requests)) fs.rmSync(path.join(S.P.requests, f))
})

test('ask: checks the contact, older peers, length and secrets before anything is sent', async () => {
  await assert.rejects(A.ask('nobody', 'q?'), /no contact "nobody"/)
  await assert.rejects(A.ask('cara', 'what is the timeout?'), /cara's Tincan is older.*\/plugin update tincan@tincan, or use talk/)
  await assert.rejects(A.ask('ben', '   '), /say what to ask/)
  await assert.rejects(A.ask('ben', 'x'.repeat(A.MAX_QUESTION + 1)), /too long/)
  await assert.rejects(A.ask('ben', 'is AKIA' + 'ABCDEFGHIJKLMNOP the right key?'), /contains an AWS access key id; leave it out/)
  await assert.rejects(A.ask('ben', 'does orange-walrus-77 work?'), /contains a value you marked as never share/)
  assert.equal(fs.readdirSync(S.P.requests).length, 0, 'nothing was queued')
  const r = await A.ask('ben', 'What is the order timeout?')
  assert.equal(r.with, 'ben')
  const req = S.readJSON(path.join(S.P.requests, fs.readdirSync(S.P.requests)[0]))
  assert.deepEqual([req.type, req.peer, req.question, req.convId], ['ask', 'ben', 'What is the order timeout?', r.conversation])
  // Until the daemon picks it up, show can tell "starting" from "no such conversation".
  assert.equal(A.queued(r.conversation), true)
  assert.equal(A.queued('a00000000099'), false)
  // A friend never seen since this version (no caps): sent anyway.
  S.writeJSON(S.P.contacts, { ...S.loadContacts(), dan: { key: 'd'.repeat(64) } })
  assert.equal((await A.ask('dan', 'q?')).with, 'dan')
})

test('network line: four states, never an address', () => {
  assert.match(A.networkLine({ online: false }), /^Network: offline/)
  assert.match(A.networkLine({ online: true, firewalled: true, randomized: true }), /strict NAT/)
  assert.match(A.networkLine({ online: true, firewalled: true, randomized: false }), /firewall or NAT \(normal\)/)
  assert.match(A.networkLine({ online: true, firewalled: false }), /directly reachable/)
  assert.match(A.networkLine(null), /unknown/)
})
