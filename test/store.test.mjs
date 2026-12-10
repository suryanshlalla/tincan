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

test('clean strips every invisible format character, C0/C1 controls and ESC; keeps newlines, tabs and ordinary text', () => {
  const bad = ['​', '‌', '‍', '⁠', '﻿', '­', '‎', '‏', '؜', '‮', '⁦', '⁩',
    '\u{e0041}', '\u{e007f}', '\u001b', '\u0007', '\r', '\u0085', '\u009b', ' ', ' ', '\u0000']
  for (const ch of bad) assert.equal(S.clean('a' + ch + 'b'), 'ab', JSON.stringify(ch))
  assert.equal(S.clean('\u001b[31mred\u001b[0m'), '[31mred[0m', 'no escape sequence survives')
  assert.equal(S.clean('line one\n\tline two'), 'line one\n\tline two')
  assert.equal(S.clean('café 日本 العربية 😀'), 'café 日本 العربية 😀')
  assert.equal(S.clean(null), '')
})

test('contact lookups are not fooled by names like constructor, toString and __proto__', () => {
  S.writeJSON(S.P.contacts, { ok: { key: K1 } })
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.throws(() => S.updateContact(name, { rules: 'x' }), /no contact/, name)
    assert.throws(() => S.removeContact(name), /no contact/, name)
    assert.throws(() => S.renameContact(name, 'zed'), /no contact/, name)
    assert.equal(S.findContact(name), null, name)
  }
  assert.deepEqual(Object.keys(S.loadContacts()), ['ok'], 'nothing was written under those names')
  // A real contact may still be called "constructor".
  S.writeJSON(S.P.contacts, { constructor: { key: K2 } })
  S.updateContact('constructor', { rules: 'be nice' })
  assert.equal(S.findContact('constructor').rules, 'be nice')
  S.renameContact('constructor', 'toString')
  assert.equal(S.findContact('toString').key, K2)
  assert.equal(S.removeContact('toString'), K2)
  assert.deepEqual(S.loadContacts(), {})
})

test('lockDown also locks confirms.json (single-use confirm codes)', () => {
  fs.writeFileSync(S.P.confirms, '{}', { mode: 0o644 })
  S.lockDown()
  assert.equal(fs.statSync(S.P.confirms).mode & 0o777, 0o600)
})

test('lockDown changes nothing when TINCAN_HOME is the home folder or above it', () => {
  const user = path.join(root, 'u'); fs.mkdirSync(path.join(user, '.tincan'), { recursive: true })
  assert.equal(S.unsafeHome(user, user), true, 'the home folder itself')
  assert.equal(S.unsafeHome(root, user), true, 'a folder above it')
  assert.equal(S.unsafeHome('/', user), true, 'the disk root')
  assert.equal(S.unsafeHome(path.join(user, '.tincan'), user), false, 'the usual place')
  assert.equal(S.unsafeHome(root, path.join(os.tmpdir(), 'elsewhere')), false)
})

test('a pairing code that never comes says why it may have been replaced (tester T12)', async () => {
  await assert.rejects(A.makePairCode(300), /another session started pairing/)
  for (const f of fs.readdirSync(S.P.requests)) fs.rmSync(path.join(S.P.requests, f))
})
