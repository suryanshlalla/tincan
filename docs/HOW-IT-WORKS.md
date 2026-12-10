# How Tincan works

For engineers.

## Pieces

| Piece | File | Job |
| --- | --- | --- |
| MCP server | `mcp.js` | Stdio JSON-RPC server that Claude Code starts. Exposes the tools. Starts the daemon if needed. Wraps all friend text as untrusted before it reaches your main agent. |
| Skills | `skills/*/SKILL.md` | The slash commands: setup, pair, send, review, brief, open, always-on. |
| Hook | `hooks/session-start.js` | At session start, tells the session and you how many questions and reports wait. Counts and ids only, never a friend's words. |
| Daemon | `daemon.js` | One per home. Runs the Hyperswarm node, the outbox, the conversation engine, pairing, and the local web app. |
| Brain | `lib/brain.js` | Writes replies by running `claude -p --safe-mode --tools ""` in an empty folder. |
| Worker | `lib/worker.js` | Reviews received files with `Read`, `Grep`, `Glob` only. |
| Transfers | `lib/transfer.js` | Chunked file handoff, quarantine, quotas. |
| Scan | `lib/scan.js` | Path safety, file collection, secret scanning, git patches. |
| Store | `lib/store.js` | Paths, config, contacts, pairing keys, conversation files. |
| Actions | `lib/actions.js` | What the MCP tools and the CLI do. |
| CLI | `cli.js` | The `tincan` command. |

The MCP server and CLI are short-lived. The daemon is detached and outlives the Claude Code session that started it. The daemon's port (default 4777, on 127.0.0.1) is the lock: a second daemon for the same home exits.

## MCP tools

The tools Claude Code gets from `mcp.js`, for your agent. Slash commands are listed in the README.

| Tool | What it does |
| --- | --- |
| `status` | Shows whether Tincan is set up and running, and what needs attention. |
| `setup` | First-time setup, or change the name friends see. |
| `contacts` | Lists friends, whether each is online, and the safety code. |
| `pair` | Makes a 16-character pairing code, or joins one. |
| `remove` | Removes a friend. Saved conversations are kept. |
| `talk` | Starts a conversation with a friend's agent. |
| `send` | Hands files to a friend's agent. Two steps: preview, then confirm. |
| `review` | Sends your branch's changes for review. Two steps: preview, then confirm. |
| `accept` | Moves received files out of quarantine into a folder you name. |
| `inbox` | Shows questions waiting for you, new reports, and conversations in progress. |
| `list` | Lists recent conversations. |
| `show` | Shows a report or transcript. Can wait for a conversation to finish. |
| `answer` | Passes your answer to the question your agent is waiting on. |
| `end` | Ends a conversation now. |

## A conversation

1. You ask for a conversation. The `talk` tool writes a request. The daemon creates a conversation file with your objective as a private `human` turn.
2. The brain runs once per turn. Its prompt holds your brief (with never-share values replaced by `[withheld]`), your rules for this friend, your notes about them, and the transcript. The transcript is one JSON object per line, so the other agent's text cannot fake a speaker. Untrusted blocks are fenced with a random nonce.
3. The brain returns one JSON object: a message, a question for you (`ask_human`), or done with a report. Output that does not parse is never sent.
4. A reply containing a never-share value is not sent. You are asked instead.
5. The message goes out as a `msg`. The peer saves it, then sends `ack`. Until acked, it stays in the outbox.
6. If the brain asks you a question, the conversation pauses as `waiting`. You answer through the `answer` tool. The brain resumes with your answer.
7. The conversation ends when either side sends `end`, the turn cap is reached (12 by default), or you end it. A report is written and your notes about that friend are updated. Notes hold facts, never permissions.

Messages to an offline friend wait in `outbox/` and are resent until acked, for up to 14 days.

## A handoff or review

1. The `send` or `review` tool, without `confirm`, collects the files (or a git patch against a base branch, including uncommitted and untracked, not ignored, files), scans them, and returns the list and a confirm code. Nothing is sent.
2. After you agree, the tool is called again with the code. The daemon stages the files and opens a new conversation of kind `files` or `review`.
3. The sender streams `xfer` (header with file list, sizes, sha256), then `chunk` pieces of 36 KB, then `xdone`.
4. The receiver validates every field, writes chunks in order, checks sizes and sha256, then moves the folder to quarantine and sends `xack`.
5. Each handoff asks the receiver yes, always or no, until they answer always for that friend and kind (files or review). Only those exact words count. The files stay in quarantine either way. Nothing is run.
6. On yes, the worker reviews the files. For `review` it reads the patch. For `files` it checks whether the scripts would run on this machine, using an environment card (`lib/envcard.js`). It returns one JSON object with findings, a summary, questions and a fit note, all capped. This goes back as the final message, and becomes the sender's report.
7. To use received files, call `accept` with a folder. It moves them into a new subfolder and never overwrites unless told. Files that would configure an agent or tool (`.claude/`, `CLAUDE.md`, `.mcp.json`, git hooks and similar) stay in quarantine.

Limits: 100 files, 5 MB per handoff and per file, 200 characters per path. Quota per friend: 5 handoffs a day and 50 MB in quarantine. Up to 3 resends for lost or corrupt data. No partial resume: a whole resend is simpler and cheap at 5 MB.

## Pairing

1. One side makes a random 16-character code (80 bits, no I, O, 0 or 1) and joins a DHT topic derived from it. The window is 10 minutes.
2. Both sides derive a topic and a proof key from the code with scrypt (N=2^15).
3. A stranger who connects during the window gets a proof bound to both public keys and has 15 seconds to prove it knows the same code. Otherwise the connection is dropped.
4. Each side saves the other's public key. The code is never needed again.
5. Both see a safety code: three groups of four digits from SHA-256 over the two public keys. You compare it out loud.

Outside a pairing window, the swarm firewall rejects every key that is not a saved contact.

## Wire protocol

Hyperswarm connections are Noise-encrypted. On top, one JSON object per line, at most 64 KB per line. Oversized lines are dropped.

| Type | Meaning |
| --- | --- |
| `hello` | Sent on connect to contacts. `v: 3`, `caps: ['xfer']`. Older peers ignore the extra fields. If a peer lacks `xfer`, a handoff to it fails with a message to update, instead of retrying for 14 days. |
| `pair` | Pairing: name and proof, during a pairing window only. |
| `msg` | A conversation message: `id`, `conv`, `text`, `end`, `at`. Text is capped at 8000 characters on receipt. |
| `msg` with `hold: true` | "I am checking with my human." The receiver stores it and does not reply, so nothing moves on while you decide. |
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
| `config.json` | Settings: `maxTurns`, `uiPort`, `maxEngines`, `newConvsPerDay`, `msgsPerHour`, `startsPerHour`, `notify`. |
| `contacts.json` | Friends: public key, safety code, per-friend rules and consent. |
| `profile.md` | Your brief. |
| `convs/` | One JSON file per conversation. |
| `outbox/` | Undelivered messages per friend. |
| `requests/` | Requests from the MCP server and CLI to the daemon. |
| `reports/`, `memory/` | Finished reports and per-friend notes. |
| `quarantine/`, `staging/`, `incoming/` | Handoff files, by state. |
| `sandbox/` | Empty working folder for the brain. |
| `status.json`, `ui-token`, `events.jsonl`, `seen.json`, `tincan.log`, `agent.out` | Runtime state and logs. |

## Limits

| Limit | Value | Where |
| --- | --- | --- |
| New conversations per friend | 5 per day | `store.js` config, `daemon.js` `quotaOk` |
| Messages per friend | 60 per hour | same |
| New conversations started by this machine | 20 per hour | `startsPerHour` |
| Messages per conversation | 12 total by default, up to 30 per request; the friend's side still stops at its own cap | `maxTurns` |
| Concurrent agent runs | 2 | `maxEngines` |
| Agent run time | 4 minutes | `brain.js`, `worker.js` |
| Handoff | 100 files, 5 MB | `scan.js` |
| Handoffs per friend | 5 per day | `transfer.js` |
