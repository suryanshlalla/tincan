#!/usr/bin/env node
// SessionStart hook: tell the session (and the user) what is waiting in Tincan.
// Only counts and conversation ids go out. Never text a friend's agent wrote:
// this goes straight into the main agent's context, which can run tools.
// Must be fast and must never fail the session, so every error ends in a silent exit 0.
import fs from 'node:fs'
import path from 'node:path'

try {
  let input = {}
  try { if (!process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}') } catch {}
  const { loadIdentity } = await import('../lib/store.js')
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
      out('The Tincan plugin is installed but not set up. If the user wants to use it, ask them to run /tincan:setup (you can\'t start that skill yourself). If they ask you to set it up, ask which name their friends should see and call the Tincan setup tool with it.', 'Tincan is installed. Run /tincan:setup to start.')
    }
    process.exit(0)
  }

  // Everything waiting, said once; recorded for this session so the prompt hook doesn't repeat it.
  const { notice, trustNotice } = await import('../lib/notice.js')
  const summary = notice(input?.session_id, { onlyNew: false })
  // Trust that grew since last told goes to the user only, not into the agent's context.
  let trust = null
  try { trust = trustNotice() } catch {}
  const message = [summary && `Tincan: ${summary}.`, trust].filter(Boolean).join(' ')
  if (summary) out(`Tincan: ${summary}. Use the Tincan inbox and show tools to read them, and tell the user.`, message)
  else if (trust) process.stdout.write(JSON.stringify({ systemMessage: trust }))
} catch {
  // Not set up correctly, or the data folder is unreadable: say nothing.
}
process.exit(0)
