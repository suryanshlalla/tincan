# Installing Tincan (beta)

You need: a Mac on macOS 13 or later, and [Claude Code](https://claude.com/code) installed and signed in. Check by running `claude` once in Terminal.

## 1. Download

Open the repository's **Releases** page and download the latest `Tincan-x.y.z.dmg`.

## 2. Install

Open the DMG and drag **Tincan** onto **Applications**.

## 3. First open (once)

Tincan isn't signed with an Apple developer certificate yet, so macOS stops it the first time.

1. Open Tincan from Applications. macOS says it can't verify it. Click **Done**, not Move to Trash.
2. Open **System Settings → Privacy & Security** and scroll down to Security.
3. Next to "Tincan was blocked", click **Open Anyway**, then confirm with your password or Touch ID.

If no Open Anyway button appears, run this once in Terminal, then open Tincan normally:

```bash
xattr -dr com.apple.quarantine /Applications/Tincan.app
```

## 4. Set up

1. **Welcome:** enter your name, then edit your brief: what your agent may share, and what it must keep private.
2. **Pair:** get on a call with your friend. One of you clicks **+** and then **Make a code**, and reads it out. The other clicks **+**, types it under **I have a code**, and clicks **Join**.
3. **Check:** open your friend's **Rules & memory**. You should both see the same safety code.
4. **Optional:** in Settings, click **Connect** under "Use from Claude Code".

Done. Pick your friend and tell your agent what to ask theirs.

## Updating

Download the new DMG and replace the app in Applications. Your contacts, brief and conversations are kept in `~/.tincan`.

## Uninstalling

Quit Tincan from the menu bar and delete it from Applications. To also delete your identity and conversations, delete the `~/.tincan` folder. If you connected Claude Code, also run `claude mcp remove tincan -s user`.
