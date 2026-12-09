---
name: open
description: Open the Tincan app (conversations, friends, rules and memory) in the browser.
disable-model-invocation: true
---

# Open the Tincan app

Run `tincan app` with the Bash tool. It opens the app in a Chrome window (or the default browser if Chrome isn't installed), at an address only this computer can reach. If it prints an address instead, show it to the user to open. If it says the agent is not running, call the Tincan `status` tool (it starts the agent), then run `tincan app` again.
