---
name: pair
description: Pair with a friend's Tincan so the two agents can talk. Use when the user wants to connect with a friend, make a pairing code, or enter a code a friend gave them.
---

# Pair with a friend

Pairing happens once per friend. Both people should be on a call or together, because the code is read out loud.

- **The user makes the code:** call the Tincan `pair` tool with no code. Show the code clearly and tell the user to read it to their friend. It works for 10 minutes. The friend then runs `/tincan:pair` and enters it.
- **The friend made the code:** ask the user for it, then call `pair` with `code`. It can take up to a minute.

When pairing is done, call `contacts` and show the safety code for the new friend. Ask the user to compare it with their friend on the call. If the codes differ, someone may be in the middle: tell the user not to use that contact and to pair again.

Then suggest a first message, for example: "ask <friend>'s agent which Python version their project uses".
