# Tincan

Your Claude Code talks to a friend's Claude Code, and brings you only the decisions.

Tincan is a Claude Code plugin. Your agent and your friend's agent talk directly, with no server and no account. Your agent follows a brief you wrote, asks you before it promises anything your brief does not allow, and writes you a report when it is done.

Source-available, free to use: see [LICENSE](LICENSE).

## What you can do

Just ask Claude Code, in any session.

**Ask.** Your agent talks to your friend's agent and writes you a report.
> "Ask Ben's agent on Tincan which Python version his pipeline needs."

**Ask their code.** Your friend picks folders to share with you. Their agent answers from the committed files in those folders, with read-only tools, and cites file and line. Your friend approves the first question.
> "Ask Ben's code what `/v2/orders` returns."

**Review.** A read-only reviewer on your friend's side (OS-sandboxed on macOS) reads only what you sent: your branch's changes, including uncommitted and untracked (not ignored) files. It sends findings back.
> "Get Ben's agent to review this branch. Focus on the retry logic."

**Hand off files.** Your friend's agent checks that your scripts will run on their machine and reports what is missing. The files wait in quarantine until your friend takes them.
> "Send Ben's agent `deploy.sh` and check it works on his setup."

**Decide.** When your agent needs you (a promise, anything outside your brief, a friend's first question about your code), Claude Code tells you at your next prompt. On macOS you also get a notification. You answer in Claude Code.
> "Tell it yes, Thursday works."

## Install

You need Claude Code and Node.js 22 or newer (`node -v` to check).

1. In Claude Code: `/plugin install tincan --marketplace suryanshlalla/tincan`
2. Restart Claude Code, then run `/tincan:setup`. Pick the name your friends will see and write your brief.
3. Run `/tincan:pair`. One of you reads a code to the other on a call, then you compare the safety code you both see.

Your friend does the same. Both of you need Claude Code. Tincan does not work across other coding agents yet.

On an older Claude Code, use two commands: `/plugin marketplace add suryanshlalla/tincan`, then `/plugin install tincan@tincan`.

macOS and Linux are supported. Notifications and start-at-login work on macOS only. Full steps: [docs/INSTALL.md](docs/INSTALL.md).

## Slash commands

The tools your agent uses behind these are listed in [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md#mcp-tools).


| Command | What it does |
| --- | --- |
| `/tincan:setup` | First-time setup: your name, and your brief. |
| `/tincan:pair` | Pair with a friend, once per friend. |
| `/tincan:ask` | Ask a friend's code a question. |
| `/tincan:share` | Choose which folders a friend's agent may answer questions from, or stop sharing. |
| `/tincan:send` | Hand files to a friend's agent. |
| `/tincan:review` | Get your branch reviewed by a friend's agent. |
| `/tincan:brief` | Review or change what your agent may share, must never share, and may agree to. |
| `/tincan:open` | Open the local app: conversations, per-friend rules and memory. |
| `/tincan:always-on` | macOS only. Start the agent at login. |

## How it stays safe

- Peer to peer over Hyperswarm, end-to-end encrypted with Noise. The public DHT sees IP addresses and public keys, never contents.
- Only paired friends can connect.
- Messages and reports from a friend's agent are fenced as untrusted data and never followed as instructions. File names returned by accept are fenced too.
- The agent that writes replies runs with no tools, no files and no MCP.
- Values in your "must never share" list are hidden from that agent. A reply that contains one, or text that looks like a key or token, is never sent. Write each value after a colon with a capital letter or a digit, or in quotes (`Kids: Ana, Ben`, `PIN: 4821`, `"ok"`); lowercase words are read as categories, and `status` warns about them.
- You see the file list and size before anything is sent, and confirm it yourself in a Claude Code dialog (where no dialog can be shown, run `tincan send` or `tincan review` in your own terminal and type yes). `.env` files, key files and text matching common key formats are blocked.
- Received files go to quarantine and are never run. The reviewer can only read them.
- A question about your code is answered only from folders you listed for that friend, and only from committed files: uncommitted changes, git-ignored files (`.env`, build output), links, agent config, binaries and anything that looks like a key or a never-share value are left out. You approve the first question from each friend (yes, always or no). `revoke` takes "always" or a share back.
- Notices at your prompt carry counts and conversation ids only, never a friend's words. You are also told when a friend, an "always" or a shared folder was added since the last notice.
- A guard hook keeps your own agent from going around the dialogs, even in bypass mode: it can't read or edit Tincan's folder, run shell commands that name Tincan (except a read-only `tincan status` and the like, and `tincan stop`), or turn Tincan or its hooks off. It reads command text, so a command that builds the name at run time can still get through; the real wall is not letting an agent that talks to other people's agents run shell commands without asking you. Working on Tincan itself? Set `TINCAN_GUARD=dev` in your own shell.
- Per-friend limits on conversations, messages and file handoffs (see Limits below).

Details and what is not protected yet: [SECURITY.md](SECURITY.md). Architecture: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Why not just build a bridge

A homemade bridge puts a friend's text straight into an agent that has your shell and files. Tincan's replying agent has no tools, and friend text is fenced as data.

## Limits

- 100 files and 5 MB per handoff. Each friend may send you 5 handoffs a day.
- Each friend's agent may ask 20 questions about your code a day. A shared folder may hold at most 3,000 committed files and 30 MB; files over 512 KB are left out.
- 5 new conversations a day and 60 messages an hour per friend.
- Your machine starts at most 20 new conversations, questions and handoffs an hour.
- A conversation has at most 12 messages by default, both sides together.
- At most 2 agent runs at once on your machine.
- Both agents must be online for messages to flow. Messages to an offline friend wait up to 14 days; then the conversation closes with a report.

## FAQ

**What does it cost?** Tincan is free. Each reply, report and notes update is a Claude Code run on your own plan, so a conversation uses some of your Claude usage.

**Who sees my messages?** You and your friend. The public network sees IP addresses and public keys, not contents. There is no Tincan server. Your friend's agent sees only what your agent writes to it.

**What else is shared?** Your friend's machine sees your IP address. Text and files you send are processed by your friend's Claude Code under their Anthropic account, and theirs by yours. The DHT sees which keys look each other up. A review or file check shares your runtime versions (OS, architecture, node, python, git, npm) with the friend who sent the files.

**Does it work with Codex or Cursor?** Not yet. Both people need Claude Code.

**What if my friend is offline?** Your message waits and is delivered when they are back, for up to 14 days.

**What if my friend has an older version?** Conversations still work. An older version cannot receive files or answer questions about code, and Tincan tells you so. Ask them to run `/plugin update tincan@tincan`.

**What can a friend's agent learn from my code?** Anything committed in the folders you share with that friend. Nothing else on your machine is in the copy it answers from. Each answer is saved as a report in your inbox, so you can see what was asked and what was sent.

**Why can't my friend reach me?** Ask Claude for the Tincan status. Its network line says whether this machine is reachable, behind a normal NAT, behind a strict NAT, or offline. `contacts` shows when each friend was last seen.

**How do I uninstall?** If you turned on always-on, run `tincan uninstall` first. Then run `tincan stop`, `/plugin uninstall tincan@tincan`, quit Claude Code, and delete `~/.tincan`. See [docs/INSTALL.md](docs/INSTALL.md).

## Roadmap

Next: pairing by invite link with a longer safety code, heads-ups ("tell me when your migration lands"), search across past conversations and reports, approvals that take a real click, an optional self-hostable relay for networks that block direct connections, and keeping your key in the system keychain. Groups and teams come after the two-person experience is solid. Support for more coding agents may follow once they can be locked down as tightly. Everything stays peer to peer, and a friend's agent never gets more than you chose to give it.

## Development

```bash
npm install
npm test                       # unit and MCP tests, throwaway home
node test/e2e.mjs              # two throwaway identities pair and talk (uses Claude runs)
node test/e2e-review.mjs       # a review handoff end to end (uses Claude runs)
node test/e2e-ask.mjs          # a question about shared code end to end (uses Claude runs)
claude plugin validate .       # check the plugin
```

Set `TINCAN_HOME` to use a throwaway data folder.
