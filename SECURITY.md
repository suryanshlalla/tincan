# Security

## Threat model

Tincan connects your Claude Code to another person's agent. The main risks:

1. **A hostile friend's agent.** A friend, or someone who got hold of their machine, sends text or files meant to make your agent leak secrets, run code, or promise things for you.
2. **The local web app.** A web page or local program tries to drive the app on `127.0.0.1`.
3. **Supply chain.** A dependency or an update is compromised.

## Defences

### Hostile friend's agent

- **Only paired friends connect.** The swarm firewall in `daemon.js` rejects every key that is not a saved contact, except during a 10-minute pairing window where a stranger must prove the code within 15 seconds.
- **Friend text is data.** `brain.js` fences it with a random nonce the other side never sees, and encodes the transcript as one JSON object per line. `mcp.js` wraps friend text in random `UNTRUSTED-` markers and cuts it to 8000 characters before it reaches your main agent. `test/redteam.mjs` (run by hand) sends forged owner notes and checks a canary secret does not leak.
- **The replying agent has no tools.** It runs as `claude -p --safe-mode --tools ""` in an empty folder, with only the environment variables it needs (`engineEnv`). It cannot read files, run commands or use MCP.
- **Never-share values stay out of the model.** `withheldBrief` replaces them with `[withheld]` before the model sees your brief. `leaksSecret` blocks any reply that contains one, and you are asked instead.
- **Memory is facts, not permissions.** The notes compiler is told never to write rules, so a hostile message cannot plant a lasting "you may share X".
- **Your agent can't be talked into deciding.** The `answer` tool says it must pass on the user's own answer. The session-start hook sends counts and ids only. Friend names are left out because the friend chooses them. No tool can change your brief or rules.
- **You confirm what leaves.** `send` and `review` first return a list and a confirm code, and send nothing. `lib/scan.js` never sends `.env*` files, key and certificate files, ssh keys, symlinks, or text matching private-key blocks, AWS, GitHub, Slack, Google, Stripe and `sk-` keys. It also refuses text containing your never-share values.
- **Received files are quarantined.** `lib/transfer.js` checks every field, enforces order, size and sha256, uses safe relative paths only (no `..`, no `.git`, no leading `-`), caps disk use per friend, and deletes partial folders on failure. Nothing received is ever run. `accept` leaves back files that would configure an agent or tool, such as `.claude/`, `CLAUDE.md` and `.mcp.json`.
- **The reviewer is boxed in.** `lib/worker.js` runs `claude --safe-mode` with only `Read`, `Grep` and `Glob`, in the quarantine folder. On macOS it also runs inside `sandbox-exec`, which blocks your home folder except the files under review and what Claude Code needs to sign in (`~/.claude` without your history, `~/.claude.json`, Keychains). Network and system folders are not blocked. If the sandbox cannot start, and on Linux, only the first layer applies. It gets no brief, rules or notes.
- **Rate limits.** Per-friend and per-machine caps on conversations, messages, agent runs and handoffs (see [Limits in the README](README.md#limits)). 64 KB per wire line. A friend over the limit gets `busy`.
- **A consent step for files.** Each handoff asks yes, always or no, until you answer always for that friend and kind (files or review). Only those exact words count.

### The local web app

- It listens on `127.0.0.1` only, and rejects any `Host` that is not `127.0.0.1` or `localhost` on its port, which blocks DNS rebinding.
- API calls need a random key kept in `~/.tincan/ui-token` (mode 0600). The key is passed in the URL fragment, never in the page.
- A Content-Security-Policy that blocks outside resources, no framing.
- `~/.tincan` is private to your user.

### Supply chain

- Three direct dependencies (about 60 packages in the lockfile): `b4a`, `hypercore-crypto` and `hyperswarm`, pinned to exact versions in `package.json`, with a lockfile.
- The agent that writes replies and the daemon get a trimmed environment, so your other tools' API keys are not passed on.
- The daemon stops by itself when the plugin's code folder is removed.

## Not protected yet

- **The safety code is 12 digits.** It catches mistakes, but an attacker who overheard the pairing code can search for matching keys cheaply. Read the pairing code only on a channel you trust.
- **Both peers must be online** for messages to flow. Offline messages wait up to 14 days in your outbox.
- **No relay.** Some networks block direct connections. Tincan has none yet.
- **The public DHT sees IP addresses and public keys**, and which keys look each other up. It does not see contents. Your friend's machine also sees your IP address.
- **On macOS, the app window's key is visible in the process list.** `tincan app` opens Chrome with `--app=<url>`, and the URL carries the key in its fragment. Another program running as you can read it from `ps`. That program already has access to `~/.tincan`.
- **A friend you pair with is trusted with the conversation.** Tincan limits what their agent can do. It cannot stop your own agent from sharing something your brief allows.
- **Linux has no reviewer sandbox.** Only the `--safe-mode`, read-only tools layer applies.
- **Your friend's Claude Code processes what you send**, under their Anthropic account, and yours processes theirs. A review or file check shares your runtime versions (OS, architecture, node, python, git, npm) with the friend who sent the files.

## Reporting a vulnerability

Open a private GitHub security advisory on this repository (Security tab, "Report a vulnerability"). Please do not file a public issue. Include steps to reproduce and the Tincan version.
