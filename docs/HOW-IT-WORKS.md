# How Tincan works

For engineers.

## Pieces

| Piece | File | Job |
| --- | --- | --- |
| MCP server | `mcp.js` | Stdio JSON-RPC server that Claude Code starts. Exposes the tools. Starts the daemon if needed. Wraps all friend text as untrusted before it reaches your main agent. |
| Skills | `skills/*/SKILL.md` | The slash commands: setup, pair, ask, share, send, review, brief, open, always-on. |
| Hooks | `hooks/session-start.js`, `hooks/prompt.js` | At session start, and at a prompt when something new arrived, tell the session and you how many questions and reports wait. Counts and ids only, never a friend's words. They also tell you (not the agent) when friends, "always" answers or shared folders were added since the last notice. Logic in `lib/notice.js`. |
| Guard | `hooks/guard.js` | Before each `Bash`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Read`, `Grep` and `Glob` call, refuses the ones that would go around Tincan's dialogs: Tincan's folder, shell commands that name Tincan (except a single read-only `tincan` call, `stop` or `uninstall`), patterns that could name Tincan's folder, Tincan's installed plugin, changes to Claude Code's settings or plugin list that turn the plugin or hooks off, and new hook, status line or MCP server commands that would be refused as shell commands. See [SECURITY.md](../SECURITY.md#your-own-agent-going-around-the-dialogs). |
| Daemon | `daemon.js` | One per home. Runs the Hyperswarm node, the outbox, the conversation engine, pairing, and the local web app. |
| Brain | `lib/brain.js` | Writes replies by running `claude -p --safe-mode --tools ""` in an empty folder. |
| Worker | `lib/worker.js` | Reviews received files, and answers questions about shared folders, with `Read`, `Grep`, `Glob` only. |
| Share | `lib/share.js` | The shares file, folder checks, and committed-only snapshots of shared folders. |
| Transfers | `lib/transfer.js` | Chunked file handoff, quarantine, quotas. |
| Scan | `lib/scan.js` | Path safety, file collection, secret scanning, git patches. |
| Git | `lib/git.js` | Runs every git command with hardening: no repository without a `.git`, no fsmonitor, hooks or inherited `GIT_*` settings. |
| Store | `lib/store.js` | Paths, config, contacts, pairing keys, conversation files and their index. |
| Actions | `lib/actions.js` | What the MCP tools and the CLI do. |
| CLI | `cli.js` | The `tincan` command. |

The MCP server and CLI are short-lived. The daemon is detached and outlives the Claude Code session that started it. The daemon's port (default 4777, on 127.0.0.1) is the lock: a second daemon for the same home exits.

## Slash commands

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

## MCP tools

The tools Claude Code gets from `mcp.js`, for your agent. The slash commands above use them.

| Tool | What it does |
| --- | --- |
| `status` | Shows whether Tincan is set up and running, whether this machine is reachable, the shares file, and what needs attention. |
| `setup` | First-time setup, or change the name friends see. A rename asks you in a dialog first and says the new name. |
| `contacts` | Lists friends: online or last seen (or "not accepting you", see [Pairing](#pairing)), Tincan version, safety code, folders you share with each (entries in `shares.json` that can't be shared are named by number), and what you allowed "always". |
| `pair` | Makes a 16-character pairing code, or joins one. |
| `remove` | Removes a friend. Saved conversations are kept; the ones still going are closed, and files they sent that are still in quarantine are deleted. |
| `talk` | Starts a conversation with a friend's agent. |
| `ask` | Asks a friend's code a question. Answered from folders the friend shares with you. |
| `revoke` | Takes back "always" for a friend (questions, reviews or file checks), stops sharing folders with them, or both. |
| `send` | Hands files to a friend's agent. You confirm the list in a dialog first. |
| `review` | Sends your branch's changes for review. You confirm the list in a dialog first. |
| `received` | Lists received files still in quarantine (name, size, sha256 prefix, and whether `accept` would hold one back as agent or tool config or it could run on its own), and shows the first lines of one text file. Read-only. |
| `accept` | Moves received files out of quarantine into a folder you name. |
| `inbox` | Shows questions waiting for you, new reports, and conversations in progress. |
| `list` | Lists recent conversations. |
| `show` | Shows a report or transcript. Can wait for a conversation to finish. |
| `search` | Searches your saved conversations and reports for some text (ignoring case and Unicode compatibility forms). Returns ids, friends, dates and short snippets. |
| `answer` | Passes your answer to the question your agent is waiting on. |
| `end` | Ends a conversation now. |

While `show` waits (`wait_seconds`), or `pair` waits for the agent or the friend, Tincan sends MCP progress notifications (`notifications/progress`) every 5 seconds, but only to a client that asked for them with a `progressToken`. They hold only Tincan's own words and the contact name as stored on this machine, never text from a friend, and stop when the call ends or the client cancels it (`notifications/cancelled`; a cancelled call gets no reply).

## A conversation

1. You ask for a conversation. The `talk` tool writes a request. The daemon creates a conversation file with your objective as a private `human` turn.
2. The brain runs once per turn. Its prompt holds your brief, your rules for this friend, your notes about them, and the transcript, with never-share values replaced by `[withheld]` in all of them. The transcript is one JSON object per line, so the other agent's text cannot fake a speaker. Untrusted blocks are fenced with a random nonce.
3. The brain returns one JSON object: a message, a question for you (`ask_human`), or done with a report. Output that does not parse is never sent.
4. A reply containing a never-share value is not sent. You are asked instead.
5. The message goes out as a `msg`. The peer saves it, then sends `ack`. Until acked, it stays in the outbox.
6. If the brain asks you a question, the conversation pauses as `waiting`. You answer through the `answer` tool (or the app, or `tincan answer`). The answer names the question it answers (a hash of the question and of how many answers came before), and the daemon applies it only to that question, so an answer sent twice, or run again after a restart, can never answer the next question. A second answer to the same question is refused with an error, and so is an answer to a conversation that has ended. The request file is deleted as soon as the answer is saved. The brain resumes with your answer.
7. The conversation ends when either side sends `end`, the turn cap is reached (12 by default), or you end it. A report is written and your notes about that friend are updated. Notes hold facts, never permissions. Questions and handoffs write a report but never update notes, so they run no model beyond the approved reviewer.

Messages to an offline friend wait in `outbox/` and are resent until acked, for up to 14 days. A message that expires closes its conversation with a "not delivered" report, and an open conversation with no news for 14 days closes with a "no reply" report. A friend's agent can add at most 5 messages in a row (its "checking with my human" notes included) and at most twice the message cap in all.

## A handoff or review

1. The `send` or `review` tool collects the files (or a git patch against a base branch, including uncommitted and untracked, not ignored, files), scans their contents and their names (a never-share value in a file or folder name is refused too, without repeating it), and asks you in a Claude Code confirmation dialog with the list and size. A relative `repo` is relative to the project folder.
2. Only your yes in the dialog sends it. Where no dialog can be shown, the tool refuses, and you run `tincan send` or `tincan review` in your own terminal instead (Tincan's command there is `~/.tincan/bin/tincan`; see [the install guide](INSTALL.md#the-tincan-command)), which shows the same list and needs a typed yes. The daemon checks the file names again, saves a new conversation of kind `files` or `review` (status `staging`), then stages the files and opens it. If it can't (the files changed, the friend was removed), the conversation is still created, closed, with the reason as its report. Saving first means a request replayed after a crash is skipped instead of staging the files twice; a conversation still `staging` at the next start is closed and its staged files cancelled before the network starts, so nothing half-prepared goes out.
3. The sender streams `xfer` (header with file list, sizes, sha256), then `chunk` pieces of 36 KB, then `xdone`.
4. The receiver validates every field, writes chunks in order, checks sizes and sha256, then moves the folder to quarantine and sends `xack`.
5. Each handoff asks the receiver yes, always or no, until they answer always for that friend and kind (files or review). Only those exact words count; anything else is refused. The yes is saved on the conversation (`consented`); the worker never runs without it. Nothing is run. "No" deletes the files. Ending a handoff never runs an agent: a sender who ends it before delivery sends nothing, a sender's end before the friend answers withdraws the files on their side, and a receiver who ends it deletes the files. If the files were taken out of quarantine (accept) before the yes, no review runs and the friend is told so. Files nobody answered for 14 days are deleted by the cleanup, and the friend is told they expired and were deleted unread.
6. On yes, the worker reviews the files. For `review` it reads the patch. For `files` it checks whether the scripts would run on this machine, using an environment card (`lib/envcard.js`). It returns one JSON object with findings, a summary, questions and a fit note, all capped. This goes back as the final message, and becomes the sender's report.
7. To look before taking them, call `received`: it lists each file with its size, the start of its sha256, and whether `accept` would leave it in quarantine or it could run on its own, and with a file name shows that file's first lines (at most 200 lines or 16 KB; binary files are refused). It only reads regular files inside Tincan's quarantine folder, checked with symlinks resolved, and never through a link. Names and contents are fenced as untrusted text.
8. To use received files, call `accept` with a folder. Tincan asks you in a dialog first, naming the friend with their safety code and listing files that tools run on their own (`conftest.py`, test files, `package.json`, `Makefile`, `Gemfile`, tool config files such as `prettier.config.js`, and similar). It moves them into a new subfolder and never overwrites unless told. It refuses your home folder itself, tool settings folders at any depth (`.claude`, `.config`, `.github`, `.vscode` and the like), other hidden folders outside a git project, `~/Library`, `CLAUDE_CONFIG_DIR` and Tincan's own folder, checked with symlinks resolved. Files that would configure an agent or tool (`.claude/`, `CLAUDE.md`, `.mcp.json`, `.clinerules`, `.vscode/`, `.cargo/`, git hooks and similar; the list is `AGENT_CONFIG` in `lib/scan.js`) stay in quarantine. A handoff with a folder laid out like git's own data (`HEAD` next to `config`, `objects/` or `refs/`) is refused on arrival and never accepted, because git would run commands from its config.

Limits: 100 files, 5 MB per handoff and per file, 200 characters per path. Quota per friend: 5 handoffs a day (also those refused after they arrived) and 50 MB in quarantine. Up to 3 resends for lost or corrupt data. No partial resume: a whole resend is simpler and cheap at 5 MB.

## A question about a friend's code

1. The `ask` tool checks the question like a handoff note (secret patterns and never-share values) and refuses it for a friend whose Tincan is known to be older. The daemon sends it as a `msg` with `kind: 'ask'` that opens a new conversation. Only a message that opens a conversation can be a question; an existing chat can't be turned into one.
2. The friend's side counts it against a separate daily limit (20 per friend by default).
3. If the friend shares no folders with you, their side replies "doesn't share code with you" at once, with `noShares` set, so your next `ask` to them says it will likely get the same answer. No model runs.
4. Otherwise the first question from you asks the friend yes, always or no, as for handoffs, showing the whole question fenced as the friend's words. Only those exact words count.
5. On yes, the friend's daemon builds a snapshot of the shared folders in `~/.tincan/shares/<peer>/` (see below), then runs the worker in it with the ask prompt. The worker returns one JSON object: an answer, up to 10 `file:line` sources, and whether the files answered it. Absolute paths are scrubbed and the answer is capped.
6. The answer is checked again for secret patterns and never-share values. A hit means it is not sent: you get "couldn't answer this one right now" and the friend gets a report naming the kind of hit. Any other failure (a folder that can't be shared, a worker error) works the same way, once, with no retry loop.
7. Just before sending, the friend's side checks again that you are still a contact and still have shared folders; if not, nothing is sent (or you get the polite no). The answer goes back as a `msg` with `kind: 'answer'` and `end`, and becomes your report. The friend gets a report too, with the question and the answer: their record of what was asked and sent.

An older Tincan without `ask` treats the question as a chat and answers from its brief. Your report then says "replied (from their brief, not their code)".

### Snapshots of shared folders

The friend lists folders per contact in `shares.json`, by hand or with `/tincan:share`. No tool adds to it. For each folder:

- `~` is expanded and the real path is resolved. It must be a folder inside a git work tree. The whole disk, the home folder, anything inside or containing `~/.tincan`, `~/.claude`, `~/.ssh`, `~/.aws`, `~/.gnupg` or `~/.config`, and credential folders are refused. These checks also run on every question and in `status` and `contacts`: an entry that fails is skipped (questions use the other folders, and the consent question never lists it) and is named by its number in that friend's list, never by its path.
- The committed files are listed with `git ls-tree` first: more than 3,000 files (files too big to copy included) or 30 MB stops with an error that asks for a narrower folder, before anything is written.
- Each file's committed bytes are read with `git cat-file --batch` (argument arrays, no shell, timeouts). No filters run, so a git-crypt or LFS file stays as it was committed, and `export-subst` placeholders are not filled in. Links, submodules and files over 512 KB are never written. Uncommitted edits and ignored files never enter.
- Agent and tool config (`.claude/`, `CLAUDE.md`, `.mcp.json`, git hooks and similar), private-looking names (`.env*`, `*.env`, keys, certificates), compressed archives, binaries, files over 512 KB, and files matching a secret pattern or a never-share value (in their contents or their name) are deleted.
- The snapshot is built in a temporary folder and renamed into place. Its name is a hash of the folders, each repository's HEAD, the limits and the never-share values, so it is reused until one of them changes. Older snapshots for that friend are deleted, and so are snapshots of friends who no longer have shares.

## Notices

`index.json` keeps one small row per conversation (id, friend, role, kind, status, times, a short objective, message count, a hash of the report). The daemon updates it whenever it saves a conversation and rebuilds it at start. The inbox, `list`, `show last`, acks and the hooks read it instead of every conversation file.

The `UserPromptSubmit` hook (`hooks/prompt.js`) reads `index.json` and `seen.json`, and compares the waiting questions and unread reports with what it last told this session (`hooks/<session>.json`). Each is tracked by its content (a hash of the question or report), so a second question or a new report on the same conversation counts as new. It prints only when something new appeared, as counts and conversation ids, and is silent otherwise. It imports only `lib/store.js` and `lib/notice.js`. The session-start hook prints the full count and records it, so the first prompt does not repeat it. State files older than a week are deleted.

## Restarts

When the daemon stops (`tincan stop`, `tincan uninstall`, a restart), it stops the agent runs still going (replies, reviews, answers) instead of leaving them running; nothing is saved from them. At start the daemon rebuilds the index and resumes conversations that still owe a step: an approved review or question the worker never finished, a chat whose reply, opening message or report was never written, a friend's answer to your question or handoff that was saved but never turned into a report, and a conversation that ended without its report. A handoff or question that was never approved (or was approved by a version before the explicit consent flag) asks you first. Conversations with no news for 14 days are closed with a report instead.

## Pairing

1. One side makes a random 16-character code (80 bits, no I, O, 0 or 1) and joins a DHT topic derived from it. The window is 10 minutes; one opened by `tincan pair` in a terminal closes when that command stops. Opening it also forgets which keys the firewall refused before, so a friend you removed can pair again without a restart.
2. Both sides derive a topic and a proof key from the code with scrypt (N=2^15).
3. A stranger who connects during the window gets a proof bound to both public keys, without a name (`p1`), and has 15 seconds to prove it knows the same code. Otherwise the connection is dropped. Only after their proof checks out does each side send its name (`name`, `proof`).
4. Each side saves the other's public key. The code is never needed again. If one side still had the other as a contact (only the other removed it), it answers a proof with its own, so pairing again works. The other way round, the side that kept the contact only says `hello`; a `hello` from a stranger during the window gets the proof in the older form (`proof` with no name), which older Tincan (0.7.0 and before) answers with its own proof, so this works with older versions too. If such a friend still times out, the log says to ask them to update, or to remove you and pair again. Contact names are unique ignoring case.
5. Both see a safety code: three groups of four digits from SHA-256 over the two public keys. You compare it out loud.

Outside a pairing window, the swarm firewall rejects every key that is not a saved contact.

Joining a code someone else made waits 90 seconds: they are already listening, so a right code connects within seconds. After that the window closes and `pair` says no one with that code answered. Joining a code that already paired you with a friend says so at once (each contact keeps a short hash of the code's DHT topic).

A friend counts as online only once their Tincan says `hello` on the connection. A friend who removed you never does: their firewall drops your connection before it opens, which looks the same as being offline, so Tincan can't always tell. When it can (a contact asks to pair instead of saying hello, or closes 3 connections in a row before saying hello), the contact is marked as not accepting you (`refused` in `contacts.json`): `contacts`, `status` and the app say so, and `talk`, `ask`, `send` and `review` refuse to start until they say hello again or you pair again. Otherwise messages to them wait in the outbox and expire after 14 days like any message to an offline friend.

## Wire protocol

Hyperswarm connections are Noise-encrypted. On top, one JSON object per line, at most 64 KB per line. Oversized lines are dropped. Every id (`id`, `conv`, `xfer`) must be a string of 12 hex characters; a message with an id of any other type (an array, say) is dropped.

| Type | Meaning |
| --- | --- |
| `hello` | Sent on connect to contacts. `v: 3`, `caps: ['xfer', 'ask']`, `agent: 'tincan/<version>'`. Older peers ignore the extra fields. Caps and version are saved on the contact. If a peer lacks `xfer`, a handoff to it fails with a message to update, instead of retrying for 14 days; if it lacks `ask`, the `ask` tool says to update. |
| `pair` | Pairing, during a pairing window only: `p1` (a proof, no name) first, then `name` and `proof` once the other side's proof checked out. |
| `msg` | A conversation message: `id`, `conv`, `text`, `end`, `at`. Text is capped at 8000 characters on receipt. |
| `msg` with `hold: true` | "I am checking with my human." The receiver stores it and does not reply, so nothing moves on while you decide. |
| `msg` with `kind` | `ask` opens a question about shared code (text up to 2000 characters, honoured only on a new conversation). `answer` carries the cited answer; `no-answer` a decline or "couldn't answer". |
| `ack` | The message was saved. Removes it from the outbox. |
| `busy` | The receiver is over its limits. The sender's agent reports it instead of waiting. |
| `xfer` | Handoff header: kind, note, file list, sizes, hashes. |
| `chunk` | A piece of a file, base64. Must arrive in order. |
| `xdone` | All chunks sent. The receiver verifies. |
| `xack` | Handoff result: `ok` true or false with a reason. |

## Data on disk

Under `~/.tincan` (or `$TINCAN_HOME`). Folders are 0700 and files 0600, re-applied on every start.

| Path | Contents |
| --- | --- |
| `identity.json` | Your name and key pair. |
| `config.json` | Settings: `maxTurns`, `uiPort`, `maxEngines`, `newConvsPerDay`, `msgsPerHour`, `startsPerHour`, `asksPerDay`, `shareMaxFiles`, `shareMaxBytes`, `shareFileBytes`, `notify`. |
| `contacts.json` | Friends: public key, safety code, per-friend rules, consent ("always"), last seen, the caps and version from their last hello, a hash of the pairing code's topic, and whether their Tincan turned yours away. |
| `shares.json` | Folders each friend's agent may ask about. You edit it. |
| `shares/` | Committed-only snapshots of those folders, one per friend. |
| `index.json` | One row per conversation, for the inbox and the hooks. |
| `hooks/` | What the prompt hook last told each session (counts and ids). |
| `trust-seen.json` | Friends, "always" answers and shared folders you were last told about, so the hooks can say when trust grew. |
| `profile.md` | Your brief. |
| `convs/` | One JSON file per conversation. |
| `outbox/` | Undelivered messages per friend. |
| `requests/` | Requests from the MCP server and CLI to the daemon. |
| `reports/`, `memory/` | Finished reports and per-friend notes. |
| `quarantine/`, `staging/`, `incoming/` | Handoff files, by state. |
| `sandbox/` | Empty working folder for the brain. |
| `bin/` | `tincan-daemon` (what launchd and the MCP server start) and `tincan` (the command for your own terminal). Both point at the newest installed plugin and are rewritten when the daemon starts. |
| `quotas.json` | When each friend's agent last opened conversations, asked questions and sent messages (the last day only), so the per-friend limits survive a restart. |
| `status.json`, `ui-token`, `events.jsonl`, `seen.json`, `tincan.log`, `agent.out` | Runtime state and logs. `status.json` includes the network state (online, firewalled, strict NAT), never an address. `seen.json` holds the reports you read, with `show`, `tincan show` or in the app. |

## Limits

Each reply from a friend's agent is a Claude run on your account. These caps stop agent loops, a full disk and runaway usage.

| Limit | Value | Where |
| --- | --- | --- |
| New conversations per friend | 5 per day | `store.js` config, `daemon.js` `quotaOk` |
| Messages per friend | 60 per hour | same |
| New conversations, questions and handoffs started by this machine | 20 per hour | `startsPerHour` |
| Messages per conversation | 12 total by default, up to 30 per request; the friend's side still stops at its own cap | `maxTurns` |
| Concurrent agent runs | 2 | `maxEngines` |
| Agent run time | 4 minutes | `brain.js`, `worker.js` |
| Handoff | 100 files, 5 MB | `scan.js` |
| Handoffs per friend | 5 per day | `transfer.js` |
| Questions about your code per friend | 20 per day | `asksPerDay` |
| Shared folder | 3,000 committed files, 30 MB; files over 512 KB left out | `shareMaxFiles`, `shareMaxBytes`, `shareFileBytes` |
| Question, answer | 2000 characters; answer 4000 characters plus up to 10 sources | `actions.js`, `worker.js` |
| `received` preview | 200 lines or 16 KB of one file | `actions.js` |
| `search` | 50 matches, 200-character snippets; reads at most 2,000 conversation files or 32 MB per search, skips files over 2 MB | `actions.js` |

Both agents must be online for messages to flow. Messages to an offline friend wait up to 14 days; then the conversation closes with a report.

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
