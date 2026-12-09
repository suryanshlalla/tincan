#!/usr/bin/env node
// SessionStart hook: tell the session (and the user) what is waiting in Tincan.
// Only counts and conversation ids go out. Never text a friend's agent wrote:
// this goes straight into the main agent's context, which can run tools.
// Must be fast and must never fail the session, so every error ends in a silent exit 0.
import fs from 'node:fs'
import path from 'node:path'

try {
  const { loadIdentity } = await import('../lib/store.js')
  const { inbox } = await import('../lib/actions.js')
  const out = (context, message) => {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
      ...(message ? { systemMessage: message } : {})
    }))
  }

  if (!loadIdentity()) {
    // Mention setup once per install, not in every session.
    const data = process.env.CLAUDE_PLUGIN_DATA
    const marker = data && path.join(data, 'intro-shown')
    if (marker && !fs.existsSync(marker)) {
      fs.mkdirSync(data, { recursive: true })
      fs.writeFileSync(marker, new Date().toISOString())
      out('The Tincan plugin is installed but not set up. If the user wants to use it, run the /tincan:setup skill.', 'Tincan is installed. Run /tincan:setup to start.')
    }
    process.exit(0)
  }

  const b = inbox()
  const parts = []
  // Only counts and ids: even friend names are chosen by the friend, so they stay out of this context.
  if (b.needsYou.length) parts.push(`${b.needsYou.length} question(s) waiting for the user (conversation ${b.needsYou.map(c => c.id).join(', ')})`)
  if (b.newReports.length) parts.push(`${b.newReports.length} new report(s)`)
  if (!parts.length) process.exit(0)
  const summary = parts.join('; ')
  out(`Tincan: ${summary}. Use the Tincan inbox and show tools to read them, and tell the user.`, `Tincan: ${summary}.`)
} catch {
  // Not set up correctly, or the data folder is unreadable: say nothing.
}
process.exit(0)
