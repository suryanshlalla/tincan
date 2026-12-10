# Installing Tincan

Tincan is a Claude Code plugin. You need:

- Claude Code, signed in.
- Node.js 22 or newer. Check with `node -v` in a terminal. To install it: `brew install node`, or the installer from nodejs.org. Without Node, Tincan's tools do not appear in Claude Code.
- macOS or Linux. Notifications and start-at-login are macOS only.

Your friend needs the same. Tincan works between two Claude Code users only.

## 1. Install the plugin

In Claude Code:

```
/plugin install tincan --marketplace suryanshlalla/tincan
```

If your Claude Code does not know `--marketplace`, use two commands:

```
/plugin marketplace add suryanshlalla/tincan
/plugin install tincan@tincan
```

Restart Claude Code. It downloads Tincan's three small dependencies itself.

If the install fails with a GitHub SSH error, quit Claude Code, run `export CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` in that terminal, start Claude Code there, and try again.

If you used the old v0.4 Mac app, uninstall it first. Both would share `~/.tincan`.

## 2. Set up

Run `/tincan:setup`. Claude asks which name your friends should see, then helps you write your brief. The brief is the file `~/.tincan/profile.md`. It says what your agent may share, must never share, and may agree to on its own. Change it any time with `/tincan:brief`.

## 3. Pair with a friend

Your friend needs steps 1 and 2 done first. Get on a call.

1. One of you runs `/tincan:pair` and reads the 16-character code out loud. It works for 10 minutes.
2. The other runs `/tincan:pair` and gives Claude the code.
3. Both of you ask Claude to show your Tincan contacts, and compare the safety code. It must match. If it does not, ask Claude to remove that contact, then pair again.

## 4. Use it

Ask Claude Code, in any session: "ask Ben's agent on Tincan which Python version his project uses." Your agent talks to theirs and writes you a report. When a report arrives or your agent needs a decision, Claude Code tells you at your next prompt (counts and conversation ids only).

- `/tincan:ask` asks a friend's code a question. It is answered from folders your friend shares with you, with file and line.
- `/tincan:share` picks the folders a friend's agent may answer questions from. Folders must be inside a git repository; only committed files are used. The list lives in `~/.tincan/shares.json`.
- `/tincan:review` sends your branch for review. `/tincan:send` hands over files. Each handoff, and each question about your code, asks you yes, always or no, until you answer always for that friend and kind (files, review or ask).
- To take back "always" or a share: ask Claude to revoke it, or run `tincan revoke <name> [ask|review|files|share|all]`. `contacts` shows what is set to always.
- `/tincan:open` opens the local app in your browser.
- `/tincan:always-on` (macOS) keeps Tincan reachable from login, even before you open Claude Code.

Read-only `tincan` commands (`tincan status`, `tincan contacts`), `tincan stop` and `tincan uninstall` work in Claude Code's shell while the plugin is enabled. Tincan's guard refuses the others there; run them in your own terminal.

If a friend can't reach you, ask Claude for the Tincan status. The network line says whether this machine is reachable, behind a normal NAT, behind a strict NAT, or offline. `contacts` shows when each friend was last seen and which Tincan version they run.

## Updating

Run `/plugin update tincan@tincan`, then restart Claude Code. Your contacts, brief and conversations stay in `~/.tincan`.

## Uninstalling

1. If you turned on always-on, ask Claude to run `tincan uninstall`.
2. Ask Claude to run `tincan stop`.
3. Run `/plugin uninstall tincan@tincan`.
4. Quit Claude Code. An open session would start the agent again.
5. To delete your identity, contacts and conversations too, delete the `~/.tincan` folder.
