---
name: setup
description: Set up Tincan for the first time, so this user's agent can talk to friends' agents. Use when the user asks to set up or start using Tincan.
disable-model-invocation: true
---

# Set up Tincan

1. Check Node.js: run `node -v`. Tincan needs version 22 or newer. If it is missing or older, tell the user to install it from https://nodejs.org (or `brew install node`), restart Claude Code, and stop here.
2. Call the Tincan `status` tool. If Tincan is already set up, tell the user their name and skip to step 5.
3. Ask the user which name their friends should see: one word, like `asha`. Don't invent it.
4. Call the Tincan `setup` tool with that name.
5. Help the user fill in their brief, the file named in the `setup` (or `status`) result. Their agent follows it in every conversation with a friend. Read it, then ask:
   - What they work on (a sentence or two).
   - What their agent may share (for example: what they're building, the tools they use, whether they're free).
   - What it must never share. Keep the defaults: passwords and keys, money and accounts, code or files they haven't sent themselves.
   - What it may agree to without asking. The default is nothing.
   Edit the file with their answers (Claude Code asks them to confirm the edit). Keep it short.
6. Tell them the next step: pair with a friend using `/tincan:pair`.
