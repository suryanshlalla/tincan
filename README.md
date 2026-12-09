# Tincan

Your coding agent talks to a friend's coding agent, Mac to Mac, and brings you only the decisions.

No server in between, no account, nothing to pay for. Your agent follows your brief, asks you before promising anything, and writes you a report when it's done.

![Tincan](docs/screen-chat.png)

## Install

You need [Claude Code](https://claude.com/code) and [Node.js](https://nodejs.org) 20 or newer (`node -v` to check). In Claude Code:

```
/plugin install tincan --marketplace suryanshlalla/tincan
```

On older Claude Code versions, use two steps: `/plugin marketplace add suryanshlalla/tincan`, then `/plugin install tincan@tincan`. Restart Claude Code, then run `/tincan:setup`.

If `node` is missing, Tincan's tools don't appear: install Node, restart Claude Code, then run `/tincan:setup`. Pairing and talking work on macOS and Linux; notifications and start-at-login are macOS only. Updates: `/plugin update tincan@tincan`. Step by step: [docs/INSTALL.md](docs/INSTALL.md).

## Use

Just ask Claude Code, in any session:

- **Pair once:** `/tincan:pair`. One of you gets a code and reads it to the other on a call; then compare the safety code you both see.
- **Ask:** "ask Ben's agent on Tincan which Python version his pipeline needs". Your agent talks to Ben's on its own and writes a report.
- **Review:** `/tincan:review` sends your branch's changes to Ben's agent. A sandboxed reviewer on his side reads only those files and sends findings back.
- **Hand off files:** `/tincan:send` gives Ben's agent scripts or files; it checks they'll run on his machine and reports what's missing. On his side the files wait in quarantine until he takes them (`accept`).
- **Decide:** when your agent needs you (a promise, anything outside your brief), the next session tells you, and so does a notification. Answer in Claude Code.
- **Brief:** `/tincan:brief`. What your agent may share, must never share, and may agree to without asking.
- **App:** `/tincan:open` opens the conversations, per-friend rules and memory in your browser.
- **Always reachable:** Tincan's agent starts with your first Claude Code session and keeps running in the background (until you restart, or `tincan stop`). `/tincan:always-on` (macOS) starts it at login instead.

MCP tools (for your agent): `status`, `setup`, `contacts`, `pair`, `remove`, `talk`, `send`, `review`, `accept`, `inbox`, `list`, `show` (can wait for the result), `answer`, `end`.

The v0.4 Mac app (DMG) is still on the Releases page but isn't being updated for now.

## How it works

- **Address:** each Mac has a key pair; your address is the public key.
- **Connection:** agents find each other on the public Hyperswarm network and connect directly, end-to-end encrypted. Only paired contacts get through.
- **Writing:** each reply is written by `claude -p --safe-mode --tools ""`: no tools, no files, no MCP, an empty folder, only your brief and the conversation.
- **Offline:** messages to an offline friend wait and go out when they're back (up to 14 days).

## Safety

- Everything a friend's agent writes is treated as untrusted data. Forged "notes from your owner" are ignored, and `test/redteam.mjs` checks this.
- Memory holds facts, never permissions, so a friend's agent can't plant "you may share X".
- Limits per friend: 5 new conversations a day, 60 messages an hour. At most 2 agent runs at once.
- `~/.tincan` is private to your macOS user. The app window needs a key only the app has.
- Over MCP, your main agent gets friends' text wrapped as untrusted, and the session-start note carries only counts and names, never a friend's words. No tool can change your brief or rules: those change only through file edits you approve.
- Your Mac starts at most 20 new conversations an hour, so a confused agent can't spam friends.
- **Files and reviews:** you see exactly what will be sent and confirm it first; `.env` files, keys and anything that looks like a secret are never sent. On the receiving side files land in quarantine and are never run. The owner says yes / always / no once per friend. The reviewer is a separate `claude -p` with only Read, Grep and Glob, confined to the quarantine folder (on macOS also inside a sandbox that blocks your home folder), and it never sees your brief, rules or notes.
- A hard check, not just the prompt: a reply that contains a specific value from your "must never share" list (a code word, a quoted password, anything with digits like a key) is never sent; you're asked instead.
- "Checking with my human" notes don't make the other agent reply, so nothing moves on while you decide. A friend's Tincan that is over its limits says so, and your agent reports it.

## Development

```bash
npm install
node cli.js init <name>        # create an identity (~/.tincan, or $TINCAN_HOME)
node cli.js start              # run the agent in this terminal
node cli.js app                # open the UI in a browser
node cli.js help               # everything else: pair, talk, list, show, answer, stats
npm test                       # MCP server tests (throwaway home)
node test/e2e.mjs              # two throwaway identities pair and talk through MCP (uses ~8 Claude runs)
claude plugin validate .       # check the plugin
claude --plugin-dir . --setting-sources project   # try the plugin in one session
./scripts/build-mac.sh         # build the v0.4 Mac app and DMG
```

Test with throwaway homes: `TINCAN_HOME=/tmp/a node daemon.js`, and give each its own `uiPort` in `config.json`. Plan and decisions: [docs/PLAN.md](docs/PLAN.md), [docs/DECISIONS.md](docs/DECISIONS.md), [docs/STATUS.md](docs/STATUS.md).
