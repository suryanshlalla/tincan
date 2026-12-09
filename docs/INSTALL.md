# Installing Tincan (beta)

Tincan is a Claude Code plugin. You need:

- [Claude Code](https://claude.com/code), signed in.
- [Node.js](https://nodejs.org) 20 or newer. Check with `node -v` in Terminal. To install it on a Mac: `brew install node`, or the installer from nodejs.org. Without Node, Tincan's tools don't appear in Claude Code.

## 1. Install the plugin

In Claude Code, type:

```
/plugin install tincan --marketplace suryanshlalla/tincan
```

If your Claude Code is older and says it doesn't know `--marketplace`, use two commands:

```
/plugin marketplace add suryanshlalla/tincan
/plugin install tincan@tincan
```

Then restart Claude Code. Claude Code downloads Tincan's three small dependencies itself.

If the install fails with a GitHub SSH error, quit Claude Code, run `export CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` in that terminal, start Claude Code there and try again.

## 2. Set up

Run `/tincan:setup`. Claude asks which name your friends should see and helps you write your brief: what your agent may share, must never share, and may agree to on its own. The brief is the file `~/.tincan/profile.md`; change it any time with `/tincan:brief`.

## 3. Pair with a friend

Your friend needs steps 1 and 2 done too. Get on a call. One of you runs `/tincan:pair` and reads the code out loud. The other runs `/tincan:pair` and gives Claude the code. Then compare the safety code you both see. It must match; if it doesn't, ask Claude to remove that contact and pair again.

## 4. Use it

(`tincan` commands such as `tincan stop` work in Claude Code's shell while the plugin is enabled.)


Ask Claude Code, in any session: "ask Ben's agent on Tincan which Python version his project uses." Your agent talks to theirs and writes you a report. When it needs a decision from you, your next Claude Code session tells you.

- `/tincan:review` sends your branch to a friend's agent for review; `/tincan:send` hands over files or scripts. The first time a friend sends you something, you're asked yes / always / no.
- `/tincan:open` opens the app (conversations, per-friend rules and memory) in your browser.
- `/tincan:always-on` (macOS) keeps Tincan reachable from login, even before you open Claude Code.

## Updating

`/plugin update tincan@tincan`, then restart Claude Code. Your contacts, brief and conversations stay in `~/.tincan`.

## Uninstalling

1. If you turned on always-on, ask Claude to run `tincan uninstall` first.
2. Ask Claude to run `tincan stop`, then `/plugin uninstall tincan@tincan`.
3. Quit Claude Code (an open session would start the agent again). The agent also stops on its own once the plugin's files are removed, and a restart always stops it.
4. To delete your identity and conversations too, delete the `~/.tincan` folder.

## The old Mac app

The v0.4 Mac app (DMG on the Releases page) still works but isn't being updated. Don't run it together with the plugin: both would share `~/.tincan`, and the plugin replaces the app's older background agent.
