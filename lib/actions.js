// Shared by the CLI and the MCP plugin.
import fs from 'node:fs'
import crypto from 'hypercore-crypto'
import b4a from 'b4a'
import {
  P, ensureDirs, writeJSON, readJSON, loadIdentity, loadContacts, findContact, listConvs, loadConv,
  dropRequest, daemonRunning, newId, now, DEFAULT_CONFIG, normalizeCode, readEvents, writeText, clean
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
    writeJSON(P.identity, id)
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
  all[String(name).replace(/[^\w.-]/g, '').slice(0, 30)] = { key, added: now() }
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

// Beta metrics, computed from the local events log (docs/PLAN.md section 6).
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

export function talk (peer, objective, maxTurns) {
  const c = findContact(peer)
  if (!c) throw new Error(`no contact "${peer}". Known: ${Object.keys(loadContacts()).join(', ') || 'none (pair first)'}`)
  if (!objective || !String(objective).trim()) throw new Error('say what your agent should find out or agree')
  const convId = newId()
  dropRequest({ type: 'talk', peer: c.name, objective: String(objective), maxTurns: maxTurns ? Number(maxTurns) : undefined, convId })
  return { conversation: convId, with: c.name }
}

export function answer (convId, text) {
  if (!String(text || '').trim()) throw new Error('empty answer')
  dropRequest({ type: 'answer', conv: convId, text: String(text) })
}

export function end (convId) { dropRequest({ type: 'end', conv: convId }) }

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
