---
name: always-on
description: Keep the Tincan agent running from login, so friends' agents can reach this Mac even before Claude Code is opened. macOS only.
disable-model-invocation: true
---

# Keep Tincan running from login

Tincan's agent normally starts with your first Claude Code session and runs until you log out or restart.

To start it at login instead, explain to the user what this does: it adds a macOS login item (a launchd agent called `com.tincan.daemon`) that starts the agent at login and restarts it if it crashes. It doesn't restart it after `tincan stop`. Then ask the user to run `~/.tincan/bin/tincan install` in their own terminal, outside Claude Code (Tincan's guard keeps the agent from changing login items or running `tincan` commands that change Tincan). That is Tincan's command for their terminal; the Tincan `status` tool names it if they set `TINCAN_HOME`, and docs/INSTALL.md shows how to put it on their PATH so plain `tincan` works.

To undo it, run `tincan uninstall` (it only removes the login item, so the guard allows it), or the user runs `~/.tincan/bin/tincan uninstall` in their own terminal.
