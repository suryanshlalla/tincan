// Shared by the CLI and the MCP plugin.
import fs from 'node:fs'
import path from 'node:path'
import nodeCrypto from 'node:crypto'
import crypto from 'hypercore-crypto'
import b4a from 'b4a'
import {
  P, ensureDirs, writeJSON, readJSON, loadIdentity, loadContacts, findContact, listConvs, loadConv,
  dropRequest, daemonRunning, newId, now, DEFAULT_CONFIG, normalizeCode, readEvents, writeText, clean, loadConfig
} from './store.js'

export const PROFILE_TEMPLATE = `# My brief

Your agent reads this before every message. Friends' agents never see this file.

## About me
- Name:
- What I work on:

## My agent may share
- What I'm building and the tools I use
- Whether I'm free or busy (not my calendar)

## My agent must never share
- Passwords, API keys, tokens
- Money, accounts, anything financial
- Code or files I haven't sent myself

## My agent may agree to on its own
- Nothing yet. It asks me first.
`

export function init (name) {
  ensureDirs()
  let id = loadIdentity()
  if (!id) {
    const kp = crypto.keyPair()
    id = { name: String(name || 'me').replace(/[^\w.-]/g, '').slice(0, 30) || 'me', publicKey: b4a.toString(kp.publicKey, 'hex'), secretKey: b4a.toString(kp.secretKey, 'hex'), created: now() }
    // Create-if-absent in one step: two sessions setting up at once must not end up with two keys.
    const tmp = P.identity + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(id, null, 2), { mode: 0o600 })
    try { fs.linkSync(tmp, P.identity) } catch (e) { if (e.code !== 'EEXIST') throw e } finally { fs.rmSync(tmp, { force: true }) }
    id = loadIdentity()
    if (name && name !== id.name) { id.name = String(name).replace(/[^\w.-]/g, '').slice(0, 30); writeJSON(P.identity, id) }
  } else if (name && name !== id.name) {
    id.name = String(name).replace(/[^\w.-]/g, '').slice(0, 30)
    writeJSON(P.identity, id)
  }
  if (!fs.existsSync(P.config)) writeJSON(P.config, DEFAULT_CONFIG, 0o644)
  if (!fs.existsSync(P.profile)) writeText(P.profile, PROFILE_TEMPLATE)
  return { name: id.name, address: id.publicKey, profile: P.profile }
}

export function whoami () {
  const id = loadIdentity()
  return id ? { name: id.name, address: id.publicKey, daemon: !!daemonRunning() } : null
}

export function contacts () {
  const st = daemonRunning()
  return Object.entries(loadContacts()).map(([name, c]) => ({ name, address: c.key, online: !!st?.online?.includes(name) }))
}

export function addContact (name, key) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('address must be 64 hex characters (from `tincan whoami` on their Mac)')
  const all = loadContacts()
  const n = String(name).replace(/[^\w.-]/g, '').slice(0, 30)
  if (!n || n.startsWith('__')) throw new Error('name must use letters, digits, . _ - (not starting with __)')
  all[n] = { key, added: now() }
  writeJSON(P.contacts, all)
  dropRequest({ type: 'add', key })
}

// No code: make a new one (you read it to your friend). With a code: join theirs.
export function pair (code) {
  if (code && String(code).trim()) normalizeCode(code) // throws on a bad code
  dropRequest({ type: 'pair', code: code ? String(code) : '' })
}

export function removeContact (name) { if (!findContact(name)) throw new Error('no contact ' + name); dropRequest({ type: 'remove', name: findContact(name).name }) }
export function renameContact (name, to) { if (!findContact(name)) throw new Error('no contact ' + name); dropRequest({ type: 'rename', name: findContact(name).name, to }) }

// Usage metrics, computed from the local events log (never leaves this machine).
export function stats () {
  const ev = readEvents()
  const closes = ev.filter(e => e.type === 'close')
  const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }
  const p95 = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] }
  const deliv = ev.filter(e => e.type === 'delivered').map(e => e.ms)
  return {
    conversations: closes.length,
    finishedWithoutYou: closes.length ? Math.round(100 * closes.filter(c => !c.asks).length / closes.length) + '%' : null,
    needsYouPerConversation: closes.length ? +(closes.reduce((n, c) => n + (c.asks || 0), 0) / closes.length).toFixed(2) : null,
    medianMessages: median(closes.map(c => c.turns)),
    hitMessageCap: closes.filter(c => c.capped).length,
    medianMinutesToResult: closes.length ? +(median(closes.map(c => c.ms)) / 60000).toFixed(1) : null,
    deliveryP95Seconds: deliv.length ? +(p95(deliv) / 1000).toFixed(1) : null,
    unreadableReplies: ev.filter(e => e.type === 'parse_fail').length,
    droppedOverLimit: ev.filter(e => e.type === 'quota_drop').length,
    yourAnswers: ev.filter(e => e.type === 'answer').length
  }
}

export const NAME_RE = /^(?!__)[\w.-]{1,30}$/
export const MAX_OBJECTIVE = 2000
export const MAX_ANSWER = 2000

// First-time setup (or a rename): the name friends see, the address, and the brief template.
export function setup (name) {
  const n = String(name || '').trim()
  if (!NAME_RE.test(n)) throw new Error('name must be 1-30 letters, digits, dot, dash or underscore (no spaces), e.g. "asha"')
  const r = init(n)
  const id = loadIdentity()
  if (!id.setup) { id.setup = true; writeJSON(P.identity, id) }
  return r
}

// New conversations this Mac started in the last hour (including ones still queued for the daemon).
function recentStarts () {
  const hourAgo = Date.now() - 3600e3
  const started = readEvents().filter(e => e.type === 'start' && Date.parse(e.at) > hourAgo).length
  let queued = 0
  try { queued = fs.readdirSync(P.requests).filter(f => readJSON(P.requests + '/' + f, {})?.type === 'talk').length } catch {}
  return started + queued
}

export function talk (peer, objective, maxTurns) {
  const c = findContact(peer)
  if (!c) throw new Error(`no contact "${peer}". Known: ${Object.keys(loadContacts()).join(', ') || 'none (pair first)'}`)
  objective = String(objective || '').trim()
  if (!objective) throw new Error('say what your agent should find out or agree')
  if (objective.length > MAX_OBJECTIVE) throw new Error(`objective is too long (${objective.length} characters, max ${MAX_OBJECTIVE})`)
  if (maxTurns != null && (!Number.isInteger(Number(maxTurns)) || maxTurns < 2 || maxTurns > 30)) throw new Error('max_turns must be a whole number from 2 to 30')
  const limit = Number(loadConfig().startsPerHour) || 20
  if (recentStarts() >= limit) throw new Error(`already started ${limit} conversations in the last hour; try again later`)
  const convId = newId()
  dropRequest({ type: 'talk', peer: c.name, objective, maxTurns: maxTurns ? Number(maxTurns) : undefined, convId })
  return { conversation: convId, with: c.name }
}

// ---------- inbox: what needs the user, what is new ----------
const reportKey = (c) => nodeCrypto.createHash('sha256').update(String(c.report)).digest('hex').slice(0, 16)
function loadSeen () { return readJSON(P.seen, {}) }
export function markSeen (conv) {
  if (!conv?.report) return
  const seen = loadSeen(); seen[conv.id] = reportKey(conv)
  // Keep the file small: drop entries for conversations that no longer exist.
  const ids = new Set(listConvs().map(c => c.id))
  for (const k of Object.keys(seen)) if (!ids.has(k)) delete seen[k]
  writeJSON(P.seen, seen)
}

export function inbox () {
  const seen = loadSeen()
  const convs = listConvs()
  return {
    needsYou: convs.filter(c => c.status === 'waiting').map(c => ({ id: c.id, with: c.peerName, question: c.question || '' })),
    newReports: convs.filter(c => c.status === 'closed' && c.report && seen[c.id] !== reportKey(c)).map(c => ({ id: c.id, with: c.peerName, objective: c.objective || null, updated: c.updated })),
    inProgress: convs.filter(c => c.status === 'open').map(c => ({ id: c.id, with: c.peerName, role: c.role, messages: c.turns.filter(t => t.from !== 'human').length, updated: c.updated }))
  }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// Make a pairing code (the daemon must be running). Resolves with { code, until }.
export async function makePairCode (timeoutMs = 10000) {
  const t0 = Date.now()
  const reqId = newId() // the daemon echoes it, so we never return an older or someone else's code
  dropRequest({ type: 'pair', code: '', reqId })
  const file = P.status + '.pair'
  while (Date.now() - t0 < timeoutMs) {
    const st = readJSON(file, null)
    if (st?.reqId === reqId && st.code) return { code: st.code, until: st.until }
    await sleep(200)
  }
  throw new Error('the daemon did not make a code; is it running?')
}

// Join a friend's code. Resolves when the daemon reports the pairing, or says it is still trying.
export async function joinPairCode (code, timeoutMs = 45000) {
  const want = normalizeCode(code).match(/.{4}/g).join('-') // throws on a malformed code
  const reqId = newId()
  dropRequest({ type: 'pair', code: want, reqId })
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const st = readJSON(P.status + '.pair', null)
    if (st?.reqId === reqId && st.paired) return { paired: true, name: st.paired.name, safety: st.paired.safety }
    await sleep(500)
  }
  return { paired: false }
}

export function answer (convId, text) {
  text = String(text || '').trim()
  if (!text) throw new Error('empty answer')
  if (text.length > MAX_ANSWER) throw new Error(`answer is too long (max ${MAX_ANSWER} characters)`)
  const conv = loadConv(String(convId || ''))
  if (!conv) throw new Error('no conversation ' + convId)
  if (conv.status !== 'waiting') throw new Error(`conversation ${conv.id} is not waiting for an answer (it is ${conv.status})`)
  dropRequest({ type: 'answer', conv: convId, text: String(text) })
}

export function end (convId) {
  const conv = loadConv(String(convId || ''))
  if (!conv) throw new Error('no conversation ' + convId)
  if (conv.status === 'closed') throw new Error(`conversation ${conv.id} has already ended`)
  dropRequest({ type: 'end', conv: conv.id })
}

export function conversations () {
  return listConvs().map(c => ({ id: c.id, with: c.peerName, role: c.role, status: c.status, messages: c.turns.length, updated: c.updated, objective: c.objective || undefined }))
}

export function show (idOrLast) {
  const conv = (!idOrLast || idOrLast === 'last') ? listConvs()[0] : loadConv(idOrLast)
  if (!conv) return null
  return conv
}

export function formatConv (conv) {
  const lines = [`Conversation ${conv.id} with ${conv.peerName}'s agent (${conv.role}, ${conv.status})`]
  if (conv.objective) lines.push(`Objective: ${conv.objective}`)
  lines.push('')
  for (const t of conv.turns) lines.push(`${t.from === 'me' ? 'My agent' : t.from === 'human' ? 'Me (private, to my agent)' : conv.peerName + "'s agent"}: ${clean(t.text)}`, '')
  if (conv.report) lines.push('--- REPORT ---', conv.report)
  else if (conv.status === 'waiting') lines.push(`--- YOUR AGENT NEEDS YOU ---\n${conv.question}\nAnswer: tincan answer ${conv.id} "..."`)
  else if (conv.status === 'open') lines.push('(still going: agents reply within a minute or so; offline friends get it when they come online)')
  return lines.join('\n')
}

export function status () {
  return { daemon: daemonRunning(), pendingRequests: fs.readdirSync(P.requests).length, outbox: fs.readdirSync(P.outbox).map(f => ({ to: f.slice(0, 8), queued: readJSON(P.outbox + '/' + f, []).length })) }
}

// ---------------- handoffs (v0.6) ----------------
// Two steps on purpose: the first call returns exactly what would be sent and a confirm code;
// only a second call with that code sends. The code is derived from the content, so changing
// the files or the note gives a different code.
const confirmCode = (obj) => nodeCrypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 6).toUpperCase()
const fmtKB = (n) => Math.max(1, Math.round(n / 1024)) + ' KB'

export async function handoff ({ contact, kind, paths, repo, base, note, confirm, cwd }) {
  const { collectFiles, scanFiles, makePatch, scanText, annotatePatch } = await import('./scan.js')
  const { neverShareValues, leaksSecret } = await import('./brain.js')
  const c = findContact(contact)
  if (!c) throw new Error(`no contact "${contact}". Known: ${Object.keys(loadContacts()).join(', ') || 'none (pair first)'}`)
  if (c.proto && c.proto < 3) throw new Error(`${c.name}'s Tincan is an older version that can't receive files. Ask ${c.name} to run /plugin update tincan@tincan.`)
  note = String(note || '').trim()
  if (note.length > MAX_OBJECTIVE) throw new Error(`note is too long (max ${MAX_OBJECTIVE} characters)`)
  const neverShare = neverShareValues()
  // The note goes to the friend too: same checks as the files.
  const noteProblem = scanText(note, { neverShare }) || (leaksSecret(note, neverShare) ? 'something from your never-share list' : null)
  if (noteProblem) throw new Error(`the note contains ${noteProblem}; leave it out`)
  let payload, lines, skipped = []
  if (kind === 'review') {
    const p = await makePatch(repo || cwd, { base: base || 'main', neverShare })
    // The reviewer gets the patch with new-file line numbers, so its file:line findings are real.
    payload = { patch: { text: annotatePatch(p.patch), name: 'change.patch.txt' } }
    lines = [`The changes on ${p.head || 'this branch'} against ${p.base}: ${p.files.length} file(s), ${fmtKB(Buffer.byteLength(p.patch))}.`, ...p.files.slice(0, 30).map(f => '  ' + f), p.files.length > 30 ? `  ... and ${p.files.length - 30} more` : '']
  } else {
    if (!Array.isArray(paths) || !paths.length) throw new Error('name the files or folders to send')
    const files = await collectFiles(paths, { cwd })
    const r = await scanFiles(files, { neverShare })
    skipped = [...(files.skipped || []), ...r.refused]
    if (!r.ok.length) throw new Error('nothing left to send: ' + skipped.map(x => `${x.rel} (${x.reason})`).join(', '))
    // The hash of each file goes into the confirm code and the request, so the daemon sends exactly
    // what the user approved (a file that changes in between is refused).
    payload = { files: r.ok.map(f => ({ rel: f.rel, abs: f.abs, sha256: nodeCrypto.createHash('sha256').update(fs.readFileSync(f.abs)).digest('hex') })) }
    const total = r.ok.reduce((n, f) => n + f.size, 0)
    lines = [`${r.ok.length} file(s), ${fmtKB(total)}:`, ...r.ok.slice(0, 30).map(f => `  ${f.rel} (${fmtKB(f.size)})`), r.ok.length > 30 ? `  ... and ${r.ok.length - 30} more` : '']
  }
  const code = confirmCode({ to: c.key, kind, note, payload: payload.patch ? payload.patch.text : payload.files.map(f => [f.rel, f.sha256]) })
  if (String(confirm || '').toUpperCase() !== code) {
    return { sent: false, code, summary: [`Ready to send to ${c.name} for ${kind === 'review' ? 'review' : 'a check'}:`, ...lines.filter(Boolean),
      skipped.length ? 'Not sent (look private): ' + skipped.map(x => `${x.rel} (${x.reason})`).join(', ') : '',
      confirm ? 'The confirm code did not match (the files or the note changed).' : ''].filter(Boolean).join('\n') }
  }
  const convId = newId()
  dropRequest({ type: 'handoff', peer: c.name, kind, note, ...payload, convId })
  return { sent: true, conversation: convId, with: c.name }
}

// Move a received handoff out of quarantine into its own new folder inside the one the user
// chose (moving frees the friend's quarantine quota). Files that would configure an AI agent or
// a tool in that project (.claude/, CLAUDE.md, .mcp.json, git hooks...) are left in quarantine.
const AGENT_CONFIG = /(^|\/)(\.claude|\.cursor|\.vscode|\.idea|\.husky|\.github|\.githooks|\.devcontainer)(\/|$)|(^|\/)(CLAUDE(\.local)?\.md|AGENTS\.md|\.mcp\.json|\.envrc|\.tool-versions)$/i
export async function acceptHandoff ({ id, dest, overwrite, cwd }) {
  const { safeRelPath } = await import('./scan.js')
  const conv = loadConv(String(id || ''))
  if (!conv || conv.role !== 'responder' || !conv.attachments?.length) throw new Error('no received files in conversation ' + id)
  if (!dest) throw new Error('say which folder to copy the files into')
  const base = path.resolve(cwd, String(dest))
  const target = path.join(base, `from-${conv.peerName}-${conv.id}`)
  if (fs.existsSync(target) && !overwrite) throw new Error(`${target} already exists. Nothing was moved.`)
  const moved = []; const kept = []
  for (const att of conv.attachments) {
    for (const rel of att.files) {
      const safe = safeRelPath(rel)
      const from = path.join(att.dir, safe)
      if (!fs.existsSync(from)) continue // already taken
      if (AGENT_CONFIG.test(safe)) { kept.push(safe); continue }
      const to = path.join(target, safe)
      if (!to.startsWith(target + path.sep)) throw new Error('refused a path outside the folder: ' + rel)
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to, overwrite ? 0 : fs.constants.COPYFILE_EXCL)
      fs.chmodSync(to, 0o644) // never executable
      fs.rmSync(from, { force: true })
      moved.push(safe)
    }
  }
  if (!moved.length && !kept.length) throw new Error('these files were already taken out of quarantine')
  return { dest: target, copied: moved, kept }
}
