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
    const { notice, trustNotice } = await import('../lib/notice.js')
    const text = notice(input?.session_id)
    // Trust that grew since last told goes to the user only, not into the agent's context.
    let trust = null
    try { trust = trustNotice() } catch {}
    const message = [text && `Tincan: ${text}.`, trust].filter(Boolean).join(' ')
    if (message) {
      process.stdout.write(JSON.stringify({
        ...(text ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `Tincan: ${text}. Use the Tincan inbox and show tools to read them, and tell the user.` } } : {}),
        systemMessage: message
      }))
    }
  }
} catch {
  // Say nothing.
}
process.exit(0)
