// lib/store.js: contact names, damaged files, and what lockDown may touch. Offline, throwaway home.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-store-'))
process.env.TINCAN_HOME = root
after(() => fs.rmSync(root, { recursive: true, force: true }))

const S = await import('../lib/store.js')
const A = await import('../lib/actions.js')
S.ensureDirs()
const K1 = '1'.repeat(64); const K2 = '2'.repeat(64); const K3 = '3'.repeat(64)

test('contact names are unique ignoring case; an exact name wins (Fable #5)', () => {
  S.writeJSON(S.P.contacts, { bob: { key: K1 }, Bob: { key: K2 } }) // as an older version could save them
  assert.equal(S.findContact('Bob').key, K2, 'exact name first')
  assert.equal(S.findContact('bob').key, K1)
  assert.equal(S.findContact('BOB').key, K1, 'then ignoring case')
  S.writeJSON(S.P.contacts, { bob: { key: K1 }, cara: { key: K2 } })
  assert.throws(() => S.renameContact('cara', 'BOB'), /already exists/)
  S.renameContact('bob', 'Bob') // changing only the case of your own name is fine
  assert.deepEqual(Object.keys(S.loadContacts()).sort(), ['Bob', 'cara'])
  assert.throws(() => A.addContact('CARA', K3), /already exists/)
  assert.equal(S.nameTaken(S.loadContacts(), 'bob'), true)
  assert.equal(S.nameTaken(S.loadContacts(), 'bob', 'Bob'), false)
})

test('damaged files never crash a reader (tester T10)', () => {
  S.writeJSON(S.P.contacts, { ben: null, ann: { key: 'short' }, __proto__x: { key: K1 }, ok: { key: K3 }, list: [1] })
  assert.deepEqual(Object.keys(S.loadContacts()), ['ok'])
  assert.equal(S.contactByKey(K1), null)
  assert.equal(S.contactByKey(K3).name, 'ok')
  fs.writeFileSync(S.P.contacts, '[1,2]')
  assert.deepEqual(S.loadContacts(), {})

  fs.writeFileSync(path.join(S.P.convs, 'aaaaaaaaaaa1.json'), JSON.stringify({ id: 'aaaaaaaaaaa1', status: 'closed', updated: '2026-01-01' }))
  fs.writeFileSync(path.join(S.P.convs, 'aaaaaaaaaaa2.json'), JSON.stringify({ id: 'aaaaaaaaaaa2', turns: [null, 5, { from: 'them', text: 'hi' }] }))
  fs.writeFileSync(path.join(S.P.convs, 'aaaaaaaaaaa3.json'), '[]')
  assert.deepEqual(S.loadConv('aaaaaaaaaaa1').turns, [])
  assert.equal(S.loadConv('aaaaaaaaaaa2').turns.length, 1)
  assert.equal(S.loadConv('aaaaaaaaaaa3'), null)
  S.rebuildIndex()
  assert.equal(A.conversations().length, 2)
  assert.doesNotThrow(() => A.inbox())
  assert.match(A.formatConv(S.loadConv('aaaaaaaaaaa1')), /Conversation aaaaaaaaaaa1/)
  for (const f of fs.readdirSync(S.P.convs)) fs.rmSync(path.join(S.P.convs, f))
  S.rebuildIndex()

  S.writeJSON(S.P.status, { pid: process.pid, updated: new Date().toISOString(), online: 'ben' })
  assert.deepEqual(S.daemonRunning().online, [])
  fs.rmSync(S.P.status)
})

test('lockDown changes only what Tincan keeps, even in a folder with other things in it (Fable #22)', () => {
  const mine = path.join(root, 'contacts.json')
  const theirs = path.join(root, 'notes.txt')
  const theirDir = path.join(root, 'project')
  fs.writeFileSync(mine, '{}', { mode: 0o644 })
  fs.writeFileSync(theirs, 'x', { mode: 0o644 })
  fs.mkdirSync(theirDir, { mode: 0o755 })
  fs.writeFileSync(path.join(theirDir, 'run.sh'), 'x', { mode: 0o755 })
  fs.writeFileSync(path.join(S.P.convs, 'aaaaaaaaaaa9.json'), '{}', { mode: 0o644 })
  S.lockDown()
  const mode = (p) => fs.statSync(p).mode & 0o777
  assert.equal(mode(mine), 0o600)
  assert.equal(mode(path.join(S.P.convs, 'aaaaaaaaaaa9.json')), 0o600)
  assert.equal(mode(S.P.convs), 0o700)
  assert.equal(mode(theirs), 0o644)
  assert.equal(mode(theirDir), 0o755)
  assert.equal(mode(path.join(theirDir, 'run.sh')), 0o755)
})

test('error messages never echo a huge name (tester T12)', () => {
  const huge = 'x'.repeat(5 * 1024 * 1024)
  assert.throws(() => A.talk(huge, 'hi'), (e) => e.message.length < 300)
  assert.throws(() => A.revoke(huge), (e) => e.message.length < 300)
})

test('a pairing code that never comes says why it may have been replaced (tester T12)', async () => {
  await assert.rejects(A.makePairCode(300), /another session started pairing/)
  for (const f of fs.readdirSync(S.P.requests)) fs.rmSync(path.join(S.P.requests, f))
})
