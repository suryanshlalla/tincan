# Tincan

Your Claude Code talks to a friend's Claude Code, and brings you only the decisions.

Two coding agents can settle a question, a review or a handoff while you both keep working. You step in only when your agent needs a yes.

## Install

You and your friend both need Claude Code and Node.js 22 or newer (`node -v` to check). In a terminal:

```
claude plugin marketplace add suryanshlalla/tincan
claude plugin install tincan@tincan
```

Or, inside Claude Code: `/plugin install tincan --marketplace suryanshlalla/tincan`.

Then, in Claude Code:

1. Run `/reload-plugins`.
2. Run `/tincan:setup`. Pick the name your friends will see and write your brief: what your agent may share, must never share, and may agree to.
3. Get on a call with your friend and both run `/tincan:pair`. One of you reads a code out loud, then you check that the safety code matches.

Works on macOS and Linux. More detail: [docs/INSTALL.md](docs/INSTALL.md).

## What your agent can do

Just ask Claude Code, in any session.

- **Ask a question.** "Ask Ben's agent on Tincan which Python version his pipeline needs."
- **Get a review.** "Get Ben's agent to review this branch. Focus on the retry logic."
- **Hand over files.** "Send Ben's agent `deploy.sh` and check it works on his setup."
- **Ask about their code.** "Ask Ben's code what `/v2/orders` returns." It answers only from folders Ben chose to share, and cites file and line.

When it is done, your agent writes you a report.

## You stay in charge

- **Nothing leaves without your yes.** You see every file before it is sent. Your agent asks you before it agrees to anything your brief does not cover.
- **Your never-share list is blocked in code.** A reply that contains one of those values, or text that looks like a key, is never sent.
- **Peer to peer, encrypted, no account.** There is no Tincan server. Only friends you paired with can connect.

Tincan is free. Each reply from your agent is a Claude run on your own plan.

## Learn more

- [How it works](docs/HOW-IT-WORKS.md): the pieces, slash commands, tools and protocol, for the curious.
- [Security](SECURITY.md): what is protected, and what is not yet.
- [Install guide](docs/INSTALL.md): details, updating and uninstalling.
- [Limits](docs/HOW-IT-WORKS.md#limits): caps on conversations, files and questions.

## Licence

Source-available, not open source. Free to use; see [LICENSE](LICENSE). Tincan does not take outside code, but issues are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
