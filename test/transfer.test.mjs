// lib/transfer.js: two instances with separate temp homes, joined by an in-memory pipe.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createTransfers, CHUNK, REASONS } from '../lib/transfer.js'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const roots = []
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }) })

function tmp () { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-xfer-')); roots.push(d); return d }
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const mode = (p) => fs.statSync(p).mode & 0o777
const tick = () => new Promise(resolve => setImmediate(resolve))

// Two sides. Messages are JSON round-tripped and delivered asynchronously, like a real socket.
// link.up = false: send() returns false and the message is lost (peer offline).
// link.full(n): send() returns false (buffer full) but still delivers, like stream.write.
// link.tap(fn): inspect or rewrite messages A -> B (return null to drop).
function pair ({ quotaB, quotaA, clock } = {}) {
  const homeA = tmp(); const homeB = tmp()
  const queue = []
  const link = { up: true, fullEvery: 0, count: 0, tap: null, sent: [], toA: [] }
  const received = { A: [], B: [] }
  const sides = {}
  const mk = (me, other, home, quota) => createTransfers({
    home,
    quota,
    clock,
    onReceived: (r) => received[me === A ? 'A' : 'B'].push(r),
    send: (peer, obj) => {
      assert.equal(peer, other)
      if (!link.up) return false
      let msg = JSON.parse(JSON.stringify(obj))
      assert.ok(JSON.stringify(obj).length < 64 * 1024, 'every line fits the wire limit')
      if (me === A) { link.sent.push(msg); if (link.tap) msg = link.tap(msg) }
      if (msg) queue.push({ to: other, from: me, msg })
      link.count++
      return !(link.fullEvery && link.count % link.fullEvery === 0)
    }
  })
  sides.a = mk(A, B, homeA, quotaA)
  sides.b = mk(B, A, homeB, quotaB)
  async function settle () {
    for (let rounds = 0; rounds < 5; rounds++) {
      while (queue.length) {
        const { to, from, msg } = queue.shift()
        if (to === A) link.toA.push(msg)
        ;(to === A ? sides.a : sides.b).handle(from, msg)
      }
      await tick()
    }
  }
  return { ...sides, homeA, homeB, link, received, settle, queue }
}

function makeFiles () {
  const src = tmp()
  const files = {
    'README.md': Buffer.from('# hello\n'),
    'src/big.bin': crypto.randomBytes(CHUNK * 3 + 123), // several chunks, last one partial
    'src/empty.txt': Buffer.alloc(0)
  }
  for (const [rel, buf] of Object.entries(files)) {
    fs.mkdirSync(path.join(src, path.dirname(rel)), { recursive: true })
    fs.writeFileSync(path.join(src, rel), buf, { mode: 0o755 }) // executable on purpose: must not stay so
  }
  return { src, files, list: Object.keys(files).map(rel => ({ rel, abs: path.join(src, rel) })) }
}

function walk (dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name)
    out.push(f); if (e.isDirectory()) walk(f, out)
  }
  return out
}

const header = (over = {}) => ({ t: 'xfer', id: 'abcdefabcdef', conv: null, kind: 'files', note: '', total: 3, files: [{ path: 'a.txt', size: 3, sha256: sha(Buffer.from('abc')) }], ...over })

// Feeds raw messages to B as if from A, and returns B's replies.
function rawB (p, ...msgs) {
  for (const m of msgs) p.b.handle(A, m)
  const replies = p.queue.filter(q => q.to === A).map(q => q.msg)
  p.queue.length = 0
  return replies
}

test('three files arrive identical, private, never executable', async () => {
  const p = pair()
  const { files, list } = makeFiles()
  const id = p.a.stage({ peer: B, conv: '0123456789ab', kind: 'files', note: 'take a look', files: list })
  assert.equal(p.a.status(id).state, 'queued')
  p.a.pump(B)
  await p.settle()

  assert.equal(p.received.B.length, 1)
  const r = p.received.B[0]
  assert.equal(r.xfer, id); assert.equal(r.conv, '0123456789ab'); assert.equal(r.kind, 'files'); assert.equal(r.note, 'take a look'); assert.equal(r.peer, A)
  assert.equal(r.dir, path.join(p.homeB, 'quarantine', A.slice(0, 16), id))
  for (const [rel, buf] of Object.entries(files)) assert.deepEqual(fs.readFileSync(path.join(r.dir, rel)), buf, rel)
  for (const f of walk(r.dir)) assert.equal(mode(f), fs.statSync(f).isDirectory() ? 0o700 : 0o600, f)
  assert.equal(mode(path.join(p.homeB, 'quarantine')), 0o700)

  assert.equal(p.a.status(id).state, 'done')
  assert.equal(p.b.status(id, A).state, 'done')
  assert.ok(!fs.existsSync(path.join(p.homeA, 'staging', id)), 'staging deleted after ack')
  assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'incoming')), [])
  assert.equal(mode(path.join(p.homeA, 'xfers', id + '.json')), 0o600)
})

test('patch transfer arrives as one file', async () => {
  const p = pair()
  const text = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n'
  const id = p.a.stage({ peer: B, kind: 'review', note: 'review my branch', patch: { text, name: 'feature.patch' } })
  p.a.pump(B)
  await p.settle()
  assert.equal(p.received.B.length, 1)
  assert.equal(p.received.B[0].kind, 'review')
  assert.deepEqual(p.received.B[0].files.map(f => f.path), ['feature.patch'])
  assert.equal(fs.readFileSync(path.join(p.received.B[0].dir, 'feature.patch'), 'utf8'), text)
  assert.equal(p.a.status(id).state, 'done')
})

test('disconnect mid-transfer, then pump again on reconnect completes', async () => {
  const p = pair()
  const { files, list } = makeFiles()
  const id = p.a.stage({ peer: B, kind: 'files', files: list })
  let n = 0
  p.link.tap = (m) => { if (++n === 3) p.link.up = false; return p.link.up ? m : null } // drops from the 3rd message on
  p.a.pump(B)
  await p.settle()
  assert.equal(p.received.B.length, 0)
  assert.equal(p.b.status(id, A).state, 'receiving')

  p.link.tap = null; p.link.up = true
  p.a.pump(B, { restart: true }) // the daemon does this when the peer connects
  await p.settle()
  assert.equal(p.received.B.length, 1)
  assert.deepEqual(fs.readFileSync(path.join(p.received.B[0].dir, 'src/big.bin')), files['src/big.bin'])
  assert.equal(p.a.status(id).state, 'done')
  assert.equal(p.a.status(id).sends, 2)
})

test('corrupted chunk gets xack false, partial deleted, retried at most 3 times', async () => {
  const p = pair()
  const { list } = makeFiles()
  const id = p.a.stage({ peer: B, kind: 'files', files: list })
  p.link.tap = (m) => {
    if (m.t === 'chunk' && m.i === 1 && m.off === 0) { const b = Buffer.from(m.data, 'base64'); b[0] ^= 0xff; m.data = b.toString('base64') }
    return m
  }
  for (let k = 0; k < 6; k++) {
    p.a.pump(B)
    await p.settle()
  }
  assert.equal(p.received.B.length, 0)
  const acks = p.link.toA.filter(m => m.t === 'xack')
  assert.equal(acks.length, 3)
  assert.ok(acks.length >= 1 && acks.every(a => a.ok === false && a.reason === REASONS.checksum))
  const st = p.a.status(id)
  assert.equal(st.state, 'failed'); assert.equal(st.reason, REASONS.checksum); assert.equal(st.sends, 3)
  assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'incoming')), [])
  assert.ok(!fs.existsSync(path.join(p.homeB, 'quarantine', A.slice(0, 16), id)))
  assert.ok(!fs.existsSync(path.join(p.homeA, 'staging', id)))
})

test('a corrupted first attempt succeeds on the resend', async () => {
  const p = pair()
  const { files, list } = makeFiles()
  p.a.stage({ peer: B, kind: 'files', files: list })
  let corrupt = true
  p.link.tap = (m) => {
    if (corrupt && m.t === 'chunk' && m.i === 1) { corrupt = false; m.data = Buffer.alloc(Buffer.from(m.data, 'base64').length).toString('base64') }
    return m
  }
  p.a.pump(B); await p.settle()
  assert.equal(p.received.B.length, 0)
  p.a.pump(B); await p.settle()
  assert.equal(p.received.B.length, 1)
  assert.deepEqual(fs.readFileSync(path.join(p.received.B[0].dir, 'src/big.bin')), files['src/big.bin'])
})

test('traversal and unsafe paths in a header are refused, nothing written', () => {
  const p = pair()
  const bad = ['../evil', '/etc/passwd', 'a/../../b', 'a\\b', '.git/config', '-rf', 'a//b', 'x\u0000y', '', 'a'.repeat(201), './a.txt']
  for (const bp of bad) {
    const replies = rawB(p, header({ files: [{ path: bp, size: 3, sha256: sha(Buffer.from('abc')) }] }))
    assert.deepEqual(replies, [{ t: 'xack', xfer: 'abcdefabcdef', ok: false, reason: REASONS.badPath }], JSON.stringify(bp))
  }
  // Collisions on a case-insensitive disk, and a file that is also a folder.
  for (const pair2 of [['A.txt', 'a.txt'], ['a', 'a/b']]) {
    const replies = rawB(p, header({ total: 0, files: pair2.map(x => ({ path: x, size: 0, sha256: sha(Buffer.alloc(0)) })) }))
    assert.equal(replies[0].reason, REASONS.badPath)
  }
  assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'incoming')), [])
  assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'quarantine')), [])
})

test('oversize transfers are refused on both sides', () => {
  const p = pair()
  const big = 5 * 1024 * 1024 + 1
  const h = sha(Buffer.alloc(0))
  assert.equal(rawB(p, header({ total: big, files: [{ path: 'a', size: big, sha256: h }] }))[0].reason, REASONS.tooBig)
  assert.equal(rawB(p, header({ total: 1e15, files: [{ path: 'a', size: 1e15, sha256: h }] }))[0].reason, REASONS.tooBig)
  const many = Array.from({ length: 101 }, (_, k) => ({ path: 'f' + k, size: 0, sha256: h }))
  assert.equal(rawB(p, header({ total: 0, files: many }))[0].reason, REASONS.tooMany)
  // Two 3 MB files: each fine, together over 5 MB.
  const three = 3 * 1024 * 1024
  assert.equal(rawB(p, header({ total: 2 * three, files: [{ path: 'a', size: three, sha256: h }, { path: 'b', size: three, sha256: h }] }))[0].reason, REASONS.tooBig)
  // total must match the sum (no lying low to pass the quota check)
  assert.equal(rawB(p, header({ total: 1, files: [{ path: 'a', size: three, sha256: h }] }))[0].reason, REASONS.tooBig)

  const src = tmp()
  fs.writeFileSync(path.join(src, 'huge'), Buffer.alloc(big))
  assert.throws(() => p.a.stage({ peer: B, kind: 'files', files: [{ rel: 'huge', abs: path.join(src, 'huge') }] }), /over/)
  assert.deepEqual(fs.readdirSync(path.join(p.homeA, 'staging')), [], 'failed stage leaves nothing behind')
  fs.symlinkSync(path.join(src, 'huge'), path.join(src, 'link'))
  assert.throws(() => p.a.stage({ peer: B, kind: 'files', files: [{ rel: 'link', abs: path.join(src, 'link') }] }))
  assert.throws(() => p.a.stage({ peer: B, kind: 'files', files: [{ rel: '../x', abs: path.join(src, 'huge') }] }))
  assert.deepEqual(fs.readdirSync(path.join(p.homeA, 'staging')), [])
})

test('a duplicate of a completed transfer is acked again with a single onReceived', async () => {
  const p = pair()
  const { list } = makeFiles()
  const id = p.a.stage({ peer: B, kind: 'files', files: list })
  p.a.pump(B)
  await p.settle()
  assert.equal(p.received.B.length, 1)
  const replay = p.link.sent.slice()
  const replies = rawB(p, ...replay)
  assert.deepEqual(replies, [{ t: 'xack', xfer: id, ok: true }, { t: 'xack', xfer: id, ok: true }]) // header and xdone
  assert.equal(p.received.B.length, 1)
  assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'incoming')), [])
})

test('per-peer daily limit and quarantine quota are enforced before anything is written', async () => {
  const p = pair({ quotaB: { perDay: 2 } })
  const src = tmp(); fs.writeFileSync(path.join(src, 'f.txt'), 'hi')
  const one = () => p.a.stage({ peer: B, kind: 'files', files: [{ rel: 'f.txt', abs: path.join(src, 'f.txt') }] })
  const ids = [one(), one(), one()]
  p.a.pump(B); await p.settle()
  assert.equal(p.received.B.length, 2)
  // Staged in the same millisecond, so which one loses is not fixed; exactly one does.
  assert.deepEqual(ids.map(i => p.a.status(i).reason || p.a.status(i).state).sort(), [REASONS.daily, 'done', 'done'])

  const q = pair({ quotaB: { bytes: 1000 } })
  fs.writeFileSync(path.join(src, 'g.bin'), Buffer.alloc(600))
  const g = () => q.a.stage({ peer: B, kind: 'files', files: [{ rel: 'g.bin', abs: path.join(src, 'g.bin') }] })
  const x1 = g(); const x2 = g()
  q.a.pump(B); await q.settle()
  assert.deepEqual([x1, x2].map(i => q.a.status(i).reason || q.a.status(i).state).sort(), ['done', REASONS.quota])
  assert.deepEqual(fs.readdirSync(path.join(q.homeB, 'incoming')), [])
  // Headers alone count too: a peer cannot open many unfinished transfers to fill the disk.
  const r = pair({ quotaB: { bytes: 5000 } })
  const h = sha(Buffer.alloc(0))
  assert.deepEqual(rawB(r, header({ id: '111111111111', total: 4000, files: [{ path: 'a', size: 4000, sha256: h }] })), [])
  assert.equal(rawB(r, header({ id: '222222222222', total: 4000, files: [{ path: 'a', size: 4000, sha256: h }] }))[0].reason, REASONS.quota)
  // Restarting the same id does not count against itself.
  assert.deepEqual(rawB(r, header({ id: '111111111111', total: 4000, files: [{ path: 'a', size: 4000, sha256: h }] })), [])
})

test('backpressure: send() returning false pauses, the next pump resumes', async () => {
  const p = pair()
  const { files, list } = makeFiles()
  const id = p.a.stage({ peer: B, kind: 'files', files: list })
  p.link.fullEvery = 1 // every write reports a full buffer
  let pumps = 0
  while (p.a.status(id).state !== 'done' && pumps < 20) { p.a.pump(B); pumps++; await p.settle() }
  assert.equal(p.a.status(id).state, 'done')
  assert.ok(pumps >= 5, 'one message per pump') // header, 4 chunks, xdone
  assert.equal(p.a.status(id).sends, 1, 'resumed, not restarted')
  assert.deepEqual(fs.readFileSync(path.join(p.received.B[0].dir, 'src/big.bin')), files['src/big.bin'])
  assert.equal(p.received.B.length, 1)
})

test('malicious peer: unknown chunks, early xdone, bad numbers, bad base64, prototype keys', () => {
  const p = pair()
  const id = 'abcdefabcdef'
  const data = Buffer.from('abc').toString('base64')
  // Chunks and xdone for a transfer that was never announced.
  assert.deepEqual(rawB(p, { t: 'chunk', xfer: id, i: 0, off: 0, data }), [])
  assert.deepEqual(rawB(p, { t: 'xdone', xfer: id }), [{ t: 'xack', xfer: id, ok: false, reason: REASONS.unknown }])
  // xdone before any chunk: incomplete, partial deleted.
  assert.deepEqual(rawB(p, header()), [])
  assert.equal(fs.readdirSync(path.join(p.homeB, 'incoming')).length, 1)
  assert.equal(rawB(p, { t: 'xdone', xfer: id })[0].reason, REASONS.incomplete)
  assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'incoming')), [])

  const bad = [
    { i: -1, off: 0, data }, { i: 0.5, off: 0, data }, { i: '0', off: 0, data }, { i: 0, off: -3, data }, { i: 0, off: 1.5, data },
    { i: 5, off: 0, data }, { i: 0, off: 0, data: 'not base64!' }, { i: 0, off: 0, data: 'YWJj\n' }, { i: 0, off: 0, data: 'YWI' },
    { i: 0, off: 0, data: Buffer.from('abcd').toString('base64') }, // past the declared size
    { i: 0, off: 0, data: 'A'.repeat(70000) }, { i: 0, off: 0, data: '' }, { i: 0, off: 0, data: 42 }
  ]
  for (const c of bad) {
    rawB(p, header())
    const replies = rawB(p, { t: 'chunk', xfer: id, ...c })
    assert.equal(replies[0]?.reason, REASONS.badChunk, JSON.stringify(c).slice(0, 80))
    assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'incoming')), [])
  }

  // Bad header fields.
  for (const over of [
    { id: 'ABCDEFABCDEF' }, { id: ['abcdefabcdef'] }, { kind: 'exec' }, { kind: ['files'] }, { note: 'x'.repeat(2001) }, { note: 5 },
    { conv: '../x' }, { files: [] }, { files: 'a.txt' }, { files: [null] }, { total: -3 }, { total: 3.5 }, { total: '3' },
    { files: [{ path: 'a.txt', size: 3, sha256: 'xyz' }] }, { files: [{ path: 'a.txt', size: -1, sha256: sha(Buffer.alloc(0)) }] },
    { files: [{ path: 'a.txt', size: 1.5, sha256: sha(Buffer.alloc(0)) }] }
  ]) {
    const replies = rawB(p, header(over))
    if (typeof over.id === 'string' || Array.isArray(over.id)) assert.deepEqual(replies, [], 'no answer to an invalid id')
    else assert.equal(replies[0]?.ok, false, JSON.stringify(over).slice(0, 80))
  }
  // Prototype keys from JSON.parse are plain own properties and change nothing.
  const proto = JSON.parse('{"t":"xfer","id":"abcdefabcdef","kind":"files","total":3,"files":[{"path":"__proto__","size":3,"sha256":"' + sha(Buffer.from('abc')) + '","__proto__":{"size":99}}],"__proto__":{"polluted":1}}')
  assert.deepEqual(rawB(p, proto), [])
  assert.deepEqual(rawB(p, { t: 'chunk', xfer: id, i: 0, off: 0, data }, { t: 'xdone', xfer: id }), [{ t: 'xack', xfer: id, ok: true }])
  assert.equal(({}).polluted, undefined)
  assert.equal(fs.readFileSync(path.join(p.homeB, 'quarantine', A.slice(0, 16), id, '__proto__'), 'utf8'), 'abc')
  // Garbage message shapes never throw.
  for (const m of [null, [], 'x', 5, { t: 'xfer' }, { t: 'chunk' }, { t: 'xdone', xfer: {} }, { t: 'xack', xfer: id, ok: 'yes' }]) assert.doesNotThrow(() => p.b.handle(A, m))
})

test('out-of-order and duplicate chunks are ignored and end as incomplete', () => {
  const p = pair()
  const id = 'abcdefabcdef'
  const content = crypto.randomBytes(CHUNK + 10)
  const h = header({ total: content.length, files: [{ path: 'x.bin', size: content.length, sha256: sha(content) }] })
  const c0 = { t: 'chunk', xfer: id, i: 0, off: 0, data: content.subarray(0, CHUNK).toString('base64') }
  const c1 = { t: 'chunk', xfer: id, i: 0, off: CHUNK, data: content.subarray(CHUNK).toString('base64') }
  assert.equal(rawB(p, h, c1, c0, { t: 'xdone', xfer: id })[0].reason, REASONS.incomplete)
  assert.deepEqual(rawB(p, h, c0, c0, c1, c1, { t: 'xdone', xfer: id }), [{ t: 'xack', xfer: id, ok: true }])
})

test('a new header restarts an in-progress transfer', () => {
  const p = pair()
  const id = 'abcdefabcdef'
  const data = Buffer.from('abc').toString('base64')
  rawB(p, header(), { t: 'chunk', xfer: id, i: 0, off: 0, data: Buffer.from('zzz').toString('base64') })
  assert.deepEqual(rawB(p, header(), { t: 'chunk', xfer: id, i: 0, off: 0, data }, { t: 'xdone', xfer: id }), [{ t: 'xack', xfer: id, ok: true }])
  assert.equal(p.received.B.length, 1)
})

test('xack from the wrong peer is ignored; xack without xdone resend after timeout', async () => {
  let t = Date.now()
  const p = pair({ clock: () => t })
  const src = tmp(); fs.writeFileSync(path.join(src, 'f.txt'), 'hi')
  const id = p.a.stage({ peer: B, kind: 'files', files: [{ rel: 'f.txt', abs: path.join(src, 'f.txt') }] })
  p.a.handle('c'.repeat(64), { t: 'xack', xfer: id, ok: true })
  assert.equal(p.a.status(id).state, 'queued')
  p.link.tap = (m) => m.t === 'xdone' ? null : m // the xdone is lost
  p.a.pump(B); await p.settle()
  assert.equal(p.a.status(id).state, 'sent')
  p.a.pump(B); await p.settle()
  assert.equal(p.a.status(id).sends, 1, 'waits for the ack')
  p.link.tap = null
  t += 3 * 60 * 1000
  p.a.pump(B); await p.settle()
  assert.equal(p.a.status(id).state, 'done')
  assert.equal(p.a.status(id).sends, 2)
})

test('cleanup expires stale staging and wipes leftover partial folders', () => {
  let t = Date.now()
  const homeA = tmp()
  const mk = () => createTransfers({ home: homeA, send: () => false, clock: () => t })
  const a = mk()
  const src = tmp(); fs.writeFileSync(path.join(src, 'f.txt'), 'hi')
  const id = a.stage({ peer: B, kind: 'files', files: [{ rel: 'f.txt', abs: path.join(src, 'f.txt') }] })
  fs.mkdirSync(path.join(homeA, 'incoming', 'leftover'))
  mk() // a restart wipes partial incoming data
  assert.deepEqual(fs.readdirSync(path.join(homeA, 'incoming')), [])
  t += 15 * 24 * 3600 * 1000
  a.cleanup()
  assert.equal(a.status(id).state, 'failed'); assert.equal(a.status(id).reason, 'expired')
  assert.deepEqual(fs.readdirSync(path.join(homeA, 'staging')), [])
})

test('a quarantine folder left without its record (a crash in between) is replaced or cleaned up, never stuck (Fable #20)', async () => {
  const p = pair()
  const abc = Buffer.from('abc')
  // A stranded folder under the id the sender will use, with no record: as if B crashed after the move.
  const stranded = path.join(p.homeB, 'quarantine', A.slice(0, 16), 'abcdefabcdef')
  fs.mkdirSync(stranded, { recursive: true }); fs.writeFileSync(path.join(stranded, 'a.txt'), 'old')
  const replies = rawB(p, header(), { t: 'chunk', xfer: 'abcdefabcdef', i: 0, off: 0, data: abc.toString('base64') }, { t: 'xdone', xfer: 'abcdefabcdef' })
  assert.deepEqual(replies.at(-1), { t: 'xack', xfer: 'abcdefabcdef', ok: true })
  assert.equal(fs.readFileSync(path.join(stranded, 'a.txt'), 'utf8'), 'abc')
  assert.equal(p.received.B.length, 1)
  // Another stranded folder: cleanup removes it, so it stops counting against the quota.
  const other = path.join(p.homeB, 'quarantine', A.slice(0, 16), '0000000000ff')
  fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, 'x'), 'x')
  p.b.cleanup()
  assert.equal(fs.existsSync(other), false)
  assert.equal(fs.existsSync(stranded), true, 'a recorded folder stays')
})

test('a header with a folder laid out like git\'s own data (HEAD with config, objects, refs) is refused, nothing written', () => {
  const p = pair()
  const h = sha(Buffer.alloc(0))
  const sets = [['proj/HEAD', 'proj/config', 'proj/refs/heads/main'], ['HEAD', 'objects/info/packs'], ['x/head', 'x/Refs/heads/main'], ['a/HEAD', 'a/commondir']]
  for (const set of sets) {
    const replies = rawB(p, header({ total: 0, files: set.map(x => ({ path: x, size: 0, sha256: h })) }))
    assert.deepEqual(replies, [{ t: 'xack', xfer: 'abcdefabcdef', ok: false, reason: REASONS.gitData }], JSON.stringify(set))
  }
  // A .git folder in any case is an unsafe path.
  assert.equal(rawB(p, header({ total: 0, files: [{ path: 'src/.GIT/config', size: 0, sha256: h }] }))[0].reason, REASONS.badPath)
  // A file called HEAD alone, or config files elsewhere, are fine.
  assert.deepEqual(rawB(p, header({ total: 0, files: ['docs/HEAD', 'config', 'src/refs.js'].map(x => ({ path: x, size: 0, sha256: h })) })), [])
  assert.deepEqual(fs.readdirSync(path.join(p.homeB, 'quarantine')), [])
})

test('a refused id sent again gets the same refusal, without its bytes being taken or the owner asked again', () => {
  const home = tmp(); const replies = []; let asked = 0
  const t = createTransfers({ home, quota: { perDay: 5 }, send: (peer, m) => { replies.push(m); return true }, onReceived: () => { asked++; return false } })
  const data = Buffer.from('abc')
  const h = header({ id: '444444444444', total: 3, files: [{ path: 'a.txt', size: 3, sha256: sha(data) }] })
  for (let i = 0; i < 4; i++) {
    t.handle(A, h)
    t.handle(A, { t: 'chunk', xfer: h.id, i: 0, off: 0, data: data.toString('base64') })
    t.handle(A, { t: 'xdone', xfer: h.id })
  }
  assert.equal(asked, 1)
  assert.deepEqual(replies.filter(r => r.ok === false && r.reason !== REASONS.unknown).map(r => r.reason), Array(4).fill(REASONS.refused))
  assert.equal(fs.readdirSync(path.join(home, 'xfers')).length, 1)
  assert.deepEqual(fs.readdirSync(path.join(home, 'quarantine')).flatMap(d => fs.readdirSync(path.join(home, 'quarantine', d))), [])
})

test('transfers refused after they arrived count toward the daily limit, so xfers/ cannot grow without end', () => {
  const home = tmp(); const replies = []
  const t = createTransfers({ home, quota: { perDay: 2 }, send: (peer, m) => { replies.push(m); return true }, onReceived: () => false })
  const h = sha(Buffer.alloc(0))
  for (const id of ['111111111111', '222222222222', '333333333333']) {
    t.handle(A, header({ id, total: 0, files: [{ path: 'a', size: 0, sha256: h }] }))
    t.handle(A, { t: 'xdone', xfer: id })
  }
  assert.deepEqual(replies.map(r => r.reason), [REASONS.refused, REASONS.refused, REASONS.daily, REASONS.unknown])
  assert.equal(fs.readdirSync(path.join(home, 'xfers')).length, 2)
})
