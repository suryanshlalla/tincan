// What the hooks tell a Claude Code session about Tincan. Counts and conversation ids only:
// never names or text, because a friend chooses both and this goes straight into the main
// agent's context. Reads two small files (index.json, seen.json), never the conversations.
// Imports only store.js: it runs on every prompt and must stay fast.
import fs from 'node:fs'
import path from 'node:path'
import { P, CLI, readIndex, readJSON, writeJSON, loadContacts } from './store.js'

// { waiting: [ids], reports: [ids], keys }, or null when there is no index yet. keys name each
// question and report by its content too, so a second question or a new report on the same
// conversation is news.
export function pending () {
  const idx = readIndex()
  if (!idx) return null
  const seen = readJSON(P.seen, {})
  const rows = Object.values(idx.convs)
  const waiting = rows.filter(r => r.status === 'waiting').sort((a, b) => a.id.localeCompare(b.id))
  const reports = rows.filter(r => r.status === 'closed' && r.reportKey && seen[r.id] !== r.reportKey).sort((a, b) => a.id.localeCompare(b.id))
  return {
    waiting: waiting.map(r => r.id),
    reports: reports.map(r => r.id),
    keys: [...waiting.map(r => `w:${r.id}:${r.questionKey || r.updated}`), ...reports.map(r => `r:${r.id}:${r.reportKey}`)]
  }
}

export function summary ({ waiting, reports }) {
  const parts = []
  const ids = waiting.slice(0, 5).join(', ') + (waiting.length > 5 ? ` and ${waiting.length - 5} more` : '')
  if (waiting.length) parts.push(`${waiting.length} question(s) waiting for the user (conversation ${ids})`)
  if (reports.length) parts.push(`${reports.length} new report(s)`)
  return parts.join('; ')
}

const stateFile = (session) => path.join(P.hooks, (/^[A-Za-z0-9-]{1,64}$/.test(String(session || '')) ? session : 'default') + '.json')

// The summary for this session, or null. With onlyNew (the prompt hook) it speaks only when a
// question or report appeared that this session wasn't told about yet. Either way it records
// what the session now knows, so the next prompt doesn't repeat it.
export function notice (session, { onlyNew = true } = {}) {
  const now = pending()
  if (!now) return null
  const file = stateFile(session)
  const last = readJSON(file, null)
  const told = Array.isArray(last?.keys) ? last.keys : []
  const isNew = now.keys.some(k => !told.includes(k))
  if (JSON.stringify(told) !== JSON.stringify(now.keys)) {
    fs.mkdirSync(P.hooks, { recursive: true, mode: 0o700 })
    writeJSON(file, { keys: now.keys })
  }
  if (onlyNew && !isNew) return null
  return summary(now) || null
}

// Trust that grew since the user was last told: a friend added (or a name that now means another
// key), an "always" turned on, a folder shared. Tincan's own steps ask the user first, so this
// mostly repeats what they just did; its point is a change made around those steps (a hand edit,
// a disguised command). Said once, to the user only (systemMessage), as counts. The first run
// only records what is there.
export function trustNotice () {
  const file = P.trustSeen
  const keys = []
  for (const [name, c] of Object.entries(loadContacts())) {
    keys.push(`f:${name}:${c.key}`)
    for (const [kind, on] of Object.entries(c.allow || {})) if (on) keys.push(`a:${name}:${kind}`)
  }
  const shares = readJSON(P.shares, {})
  if (shares && typeof shares === 'object' && !Array.isArray(shares)) {
    for (const [name, folders] of Object.entries(shares)) if (Array.isArray(folders)) for (const f of folders) keys.push(`s:${name}:${f}`)
  }
  keys.sort()
  const last = readJSON(file, null)
  const told = Array.isArray(last?.keys) ? last.keys : null
  if (JSON.stringify(told) !== JSON.stringify(keys)) {
    writeJSON(file, { keys })
  }
  if (!told) return null
  const added = keys.filter(k => !told.includes(k))
  const count = (t) => added.filter(k => k.startsWith(t)).length
  const parts = []
  if (count('f:')) parts.push(`${count('f:')} friend(s) added or renamed`)
  if (count('a:')) parts.push(`${count('a:')} "always" answer(s) turned on`)
  if (count('s:')) parts.push(`${count('s:')} folder(s) newly shared`)
  if (!parts.length) return null
  return `Tincan: ${parts.join(', ')} since the last notice. If that wasn't you, run ${CLI} contacts in your own terminal.`
}
