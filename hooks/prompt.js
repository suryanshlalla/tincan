#!/usr/bin/env node
// UserPromptSubmit hook: when a reply or a question for the user arrived since this session was
// last told, say so (counts and conversation ids only). Silent otherwise.
// Runs on every prompt, so it reads two small files and imports nothing heavy.
// Every error ends in a silent exit 0: it must never block or fail a prompt.
import fs from 'node:fs'

try {
  let input = {}
  try { if (!process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}') } catch {}
  const { loadIdentity } = await import('../lib/store.js')
  if (loadIdentity()) {
    const { notice } = await import('../lib/notice.js')
    const text = notice(input?.session_id)
    if (text) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `Tincan: ${text}. Use the Tincan inbox and show tools to read them, and tell the user.` },
        systemMessage: `Tincan: ${text}.`
      }))
    }
  }
} catch {
  // Say nothing.
}
process.exit(0)
