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
- **Never-share values stay out of the model.** `withheldBrief` replaces them with `[withheld]` before the model sees your brief. `leaksSecret` blocks any reply that contains one, and so does the key and token check from `lib/scan.js`; you are asked instead. The values are also removed from per-friend rules, memory notes, the objective and every turn before the model sees them, and from memory notes before they are saved. A value counts when it is 3 or more characters after a colon, 2 or more with a digit (`PIN: 4821`), or 2 or more in quotes. The check folds Unicode, invisible characters, lookalike letters and other scripts' digits, and values of 4 or more letters or digits also match with separators between them (`4-8-2-1`, `4 8 2 1`). Values under 6 characters match only as whole words. `briefCheck` warns when a never-share section yields no values.
- **Memory is facts, not permissions.** The notes compiler is told never to write rules, so a hostile message cannot plant a lasting "you may share X".
- **Your agent can't be talked into deciding.** The `answer` tool says it must pass on the user's own answer. The session-start and prompt hooks send counts and ids only. Friend names are left out because the friend chooses them. No Tincan tool can change your brief or rules or add a shared folder: you edit those files, or Claude edits them when you ask (the `/tincan:brief` and `/tincan:share` skills say never to do it because of something a friend's agent wrote). Answering "always" through your agent needs your own click in a dialog (or the app, or your own terminal); otherwise the only tool that changes permissions, `revoke`, can only take them away.
- **You confirm what leaves, and who joins.** `send` and `review` ask you in a Claude Code confirmation dialog (MCP elicitation) that your agent can't see or answer; its text holds only Tincan's own words, names, counts, sizes and your own file names, never friend text. Joining a pairing code, a lasting "always", accepting files into a git project or over existing files, and removing a friend ask the same way. A closed dialog counts as no. Where no dialog can be shown, joining, "always" and those accepts are refused (do them in the app or your own terminal), and `send`, `review` and remove fall back to a random code that works once, for 10 minutes, for exactly that content. The `tincan` command refuses those trust-widening steps unless it runs in a real terminal and you type yes. What is sent is exactly the bytes that were scanned (their hashes are checked again before sending). `lib/scan.js` never sends `.env*` or `*.env` files, compressed archives (they can't be scanned), key and certificate files, ssh keys, `.git-credentials`, `.pgpass`, kubeconfig, symlinks, or text matching private-key blocks, AWS access and secret keys, GitHub, Slack, Google, Stripe and `sk-` keys, or a URL with a password in it. It also refuses text containing your never-share values. File names in the preview show control and invisible characters as `\uXXXX`.
- **Removing a friend stops sharing with them.** Their entry in `shares.json` goes too, and a new contact (or a rename) never inherits folders listed under the same name.
- **Received files are quarantined.** `lib/transfer.js` checks every field, enforces order, size and sha256, uses safe relative paths only (no `..`, no `.git`, no leading `-`, no control, line-separator or bidi characters), caps disk use per friend, and deletes partial folders on failure. Nothing received is ever run. `accept` leaves back files that would configure an agent or tool, such as `.claude/`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.mcp.json`, `.cursorrules` and `.codex/`, also when a name only matches after Unicode folding (on a case-insensitive disk `.mcp.jſon` is `.mcp.json`). It copies everything first and removes the originals only when every copy worked, never writes through a symlink, and its errors never repeat the friend's file names.
- **The reviewer is boxed in.** `lib/worker.js` runs `claude --safe-mode --restricted --permission-mode dontAsk` with only `Read`, `Grep` and `Glob`, in a fresh copy of the files under review where agent instruction and config files (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.mcp.json` and the like) are renamed to `.txt` so they can't load as instructions. On macOS it also runs inside `sandbox-exec`, which blocks your home folder and the shared temp folders (`/tmp`, `/var/folders`) except that copy and a temp folder of its own for that run. The whole Claude config (`~/.claude`, `~/.claude.json*`, and `CLAUDE_CONFIG_DIR`) is denied by the profile's last rule; Claude Code signs in from the Keychain. It can look up the home folder but not list it. Network and system folders are not blocked. If the sandbox can't start on macOS, no review runs (status says so), and the check is retried next time. On Linux only the first layer applies. It gets no brief, rules or notes.
- **Rate limits.** Per-friend and per-machine caps on conversations, messages, agent runs and handoffs (see [Limits in the README](README.md#limits)). 64 KB per wire line. A friend over the limit gets `busy`. A friend's agent can add at most 5 messages in a row to a conversation, and at most twice the message cap in all. At most 20 of a friend's messages wait to be processed; more are not acknowledged and are resent later. The log is rotated at 5 MB while running.
- **A consent step for files and questions.** Each handoff, and each question about your code, asks yes, always or no, until you answer always for that friend and kind (files, review or ask). Only those exact words count. The yes is saved on the conversation, and the reviewer never runs without it, also after a restart. A `busy` from the friend cannot close a question that waits for you. `contacts` shows what is set to always, and `revoke` (or `tincan revoke`) turns it off.
- **Questions about your code see a narrow copy.** A friend's question is answered only from folders you listed for that friend in `shares.json`, never from anything else. `lib/share.js` copies committed files only, as the raw bytes stored in git (`git cat-file`, no filters, no `export-subst`), so uncommitted edits, git-ignored files such as `.env`, and the decrypted side of git-crypt or LFS files never enter. It refuses the home folder, `~/.tincan`, `~/.claude`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config` and credential folders, and never writes links, submodules or files over 512 KB, and deletes agent and tool config, private-looking file names, binaries and files matching a secret pattern or a never-share value from the copy. The same boxed-in worker as reviews reads that copy, with the friend's question fenced as data and no brief, rules or notes. The answer is scanned again before it is sent, and every answer is saved as a report for you.

### The local web app

- It listens on `127.0.0.1` only, and rejects any `Host` that is not `127.0.0.1` or `localhost` on its port, which blocks DNS rebinding.
- API calls need a random key kept in `~/.tincan/ui-token` (mode 0600). The key is passed in the URL fragment, never in the page.
- A Content-Security-Policy that blocks outside resources, no framing.
- `~/.tincan` is private to your user. At start Tincan sets the modes of its own files and folders there, and leaves anything else in that folder alone.
- A bad request cannot stop the app: errors are answered, logged and survived.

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
- **The dialogs guard Tincan's own tools, not your whole machine.** A yes or no passed with `answer`, and the fallback code, still go through your main agent. An agent with unrestricted shell access could also write into `~/.tincan` directly, or fake a terminal. Use Claude Code permission rules for that: deny edits under `~/.tincan`, and ask before running `tincan` commands. In `claude -p` (non-interactive) every dialog closes at once, so sending, reviews, joining and "always" don't happen there.
- **Never-share values must be specific.** Filler words after a colon (`Kids: no`, `none`, `private`) are not treated as values; put a short value in quotes to protect it. A long digit value can also match across unrelated punctuation (`4821` in `4.8.2.1.5`); then you are asked instead.
- **The reviewer can reach the network.** The sandbox does not block it, because Claude Code needs it. What it can read is limited as above.
- **A friend you pair with is trusted with the conversation.** Tincan limits what their agent can do. It cannot stop your own agent from sharing something your brief allows.
- **Linux has no reviewer sandbox.** Only the `--safe-mode`, read-only tools layer applies.
- **Anything committed in a shared folder can end up in an answer.** The scan catches common key formats and your never-share values, not every secret. A password written in plain words in a committed file would pass. Share narrow folders, and check what is committed there.
- **The folder names you share are visible to that friend** (they appear in cited paths), and each question you let your agent answer costs a Claude run on your plan, up to 20 per friend a day. A question you decline, or from a friend you share nothing with, runs no model.
- **Your friend's Claude Code processes what you send**, under their Anthropic account, and yours processes theirs. A review or file check shares your runtime versions (OS, architecture, node, python, git, npm) with the friend who sent the files.

## Reporting a vulnerability

Open a private GitHub security advisory on this repository (Security tab, "Report a vulnerability"). Please do not file a public issue. Include steps to reproduce and the Tincan version.
