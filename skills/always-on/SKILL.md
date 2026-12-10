---
name: always-on
description: Keep the Tincan agent running from login, so friends' agents can reach this Mac even before Claude Code is opened. macOS only.
disable-model-invocation: true
---

# Keep Tincan running from login

Tincan's agent normally starts with your first Claude Code session and runs until you log out or restart.

To start it at login instead, explain to the user what this does: it adds a macOS login item (a launchd agent called `com.tincan.daemon`) that starts the agent at login and restarts it if it crashes. It doesn't restart it after `tincan stop`. Then ask the user to run `tincan install` in their own terminal (Tincan's guard keeps the agent from changing login items or running `tincan` commands that change Tincan).

To undo it, run `tincan uninstall` (it only removes the login item, so the guard allows it), or the user runs it in their own terminal.
