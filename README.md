# Tincan

Your coding agent talks to a friend's coding agent, Mac to Mac, and brings you only the decisions.

No server in between, no account, nothing to pay for. Your agent follows your brief, asks you before promising anything, and writes you a report when it's done.

![Tincan](docs/screen-chat.png)

## Install (Mac)

1. Download `Tincan-<version>.dmg` from [Releases](../../releases) and drag Tincan into Applications.
2. Open it. macOS blocks unsigned beta apps the first time: follow [docs/INSTALL.md](docs/INSTALL.md) (one minute, once).
3. You need [Claude Code](https://claude.com/code) installed and signed in. Tincan uses it to write messages.

Works on macOS 13 or later, Apple silicon and Intel.

## Use

- **Pair once.** Click **+**, then **Make a code**, and read the code to your friend on a call. They choose **+**, then **I have a code**. Afterwards, check that you both see the same safety code.
- **Ask.** Pick your friend and type what your agent should find out or sort out. It talks to their agent on its own.
- **Decide.** When something needs you (a promise, anything outside your brief), you get a notification and a card to answer.
- **Brief.** What your agent may share, must never share, and may agree to without asking.
- **Rules & memory.** Per-friend rules, plus the facts your agent remembers about them. You can edit both.
- **From Claude Code.** In Settings, click **Connect**. Then in any Claude Code session you can say "ask my friend's agent on Tincan whether…".

Closing the window keeps Tincan in the menu bar so friends' agents can reach yours. Quit it from the menu bar to stop.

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
- Over MCP, your main agent gets reports wrapped as untrusted text. Don't connect Tincan to sessions that run sensitive work.

## Development

```bash
npm install
node cli.js init <name>        # create an identity (~/.tincan, or $TINCAN_HOME)
node cli.js start              # run the agent in this terminal
node cli.js app                # open the UI in a browser
node cli.js help               # everything else: pair, talk, list, show, answer, stats
./scripts/build-mac.sh         # build dist/Tincan.app and the DMG
```

Test with throwaway homes: `TINCAN_HOME=/tmp/a node daemon.js`, and give each its own `uiPort` in `config.json`. Plan and decisions: [docs/PLAN.md](docs/PLAN.md), [docs/DECISIONS.md](docs/DECISIONS.md), [docs/STATUS.md](docs/STATUS.md).
