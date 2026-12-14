#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import readline from 'node:readline/promises'
import * as A from './lib/actions.js'
import { P, HOME, CLI, daemonRunning, findContact, loadContacts, nameTaken, clean, answerKey } from './lib/store.js'
import { showName } from './lib/scan.js'
import { ensureDaemon, stopDaemon, tincanProcess, writeLauncher, daemonEnv, LAUNCHER, VERSION } from './lib/runtime.js'

const argv = process.argv.slice(2)
const cmd = argv[0]

const HELP = `tincan: your Claude Code talks to a friend's Claude Code, peer to peer.

  In your own terminal this command is ${CLI}
  (to type just "tincan", see "The tincan command" in docs/INSTALL.md).

  tincan init <your-name>          create your agent's address (once)
  tincan start                     run the daemon in this window (or: install)
  tincan stop                      stop the background daemon
  tincan install | uninstall       run the daemon in the background at login (launchd)
  tincan whoami                    show your agent's address
  tincan pair                      make a pairing code; read it to your friend (valid 10 min)
  tincan pair <CODE>               join the code your friend read to you
  tincan add <name> <address>      or add a contact by their address
  tincan contacts                  list contacts (and who is online)
  tincan rename <name> <new-name>  rename a contact
  tincan remove <name>             remove a contact (their agent can no longer reach yours)
  tincan stats                     usage numbers (they never leave this machine)
  tincan talk <name> "<what to find out or agree>" [--turns N]
  tincan ask <name> "<question>"   ask a friend's code (folders they share with you)
  tincan revoke <name> [what]      take back "always" and/or shared folders for a friend;
                                   what: all (default), share, ask, review, files
  tincan app                       open the app (chat window)
  tincan answer <id> "<answer>"    answer when your agent needs you
  tincan accept <id> <folder> [--overwrite]
                                   take files a friend sent out of quarantine
  tincan send <name> <files...> [--note "..."]
                                   hand files to a friend's agent for a check
  tincan review <name> [--base <branch>] [--note "..."]
                                   get this branch reviewed by a friend's agent
                                   (run it in the project folder; base: main)
  tincan end <id>                  end a conversation and get the report
  tincan list                      list conversations
  tincan show [id|last]            transcript + report
  tincan inbox                     what needs you: questions, new reports, conversations going on
  tincan status                    daemon, queue
  tincan brief                     open your brief (what your agent may share)

  tincan version (or --version, -v)  Tincan's version
  tincan help (or --help, -h)      this help

  Adding, removing or renaming a friend, making or joining a pairing code, answering
  "always", sending files or changes, and accepting files into a project or over existing
  ones ask you to type yes, so they only work in a terminal you are typing in.
  Folders a friend may ask about: ${path.join(HOME, 'shares.json')} (or /tincan:share).

  Data: ${HOME}`

// An error: printed as "Error: ..." with exit code 1 (see the catch at the end).
const die = (msg) => { throw new Error(msg) }

// Steps that widen trust (a new friend, a lasting "always", files put into a project or over
// existing ones) need a person. The plugin puts this command on the coding agent's PATH, and text
// a friend or a web page wrote can steer that agent; its shell has no terminal, so this refuses.
// inApp: the Tincan app can do it too (it can't add by address, send or accept files).
async function confirmByHand (what, inApp = true) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) die(`${what}: this needs a person typing in a terminal. Nothing was done. Run it yourself in your own terminal, outside Claude Code (${CLI} ${cmd} ...)${inApp ? ', or use the Tincan app (/tincan:open)' : ''}.`)
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const a = await rl.question(`${what}.\nType yes to continue: `)
    if (a.trim().toLowerCase() !== 'yes') die('Not confirmed. Nothing was done.')
  } finally { rl.close() }
}

// A friend as a confirmation names them: the name and the safety code of their address.
const who = (name, key) => { const s = A.safetyOf(key); return clean(name).slice(0, 30) + (s ? ` (safety code ${s})` : '') }

// Friend or model text for a terminal: no control, escape or bidi characters. Not a terminal
// (an agent may be reading through Bash): also fenced as untrusted.
const friendText = (text) => process.stdout.isTTY ? clean(text) : A.untrusted(clean(text), 24000)

// This command as output names it: its full path in a person's terminal (the plugin's `tincan` is
// on Claude Code's PATH only); plain `tincan` when an agent reads it through Claude Code's Bash.
const me = process.stdout.isTTY ? CLI : 'tincan'

function warnDaemon () { if (!daemonRunning()) console.log(`Note: the daemon is not running. Start it with \`${me} start\` (or \`${me} install\`), or open Claude Code.`) }

// Commands that need setup first: before it there is no data folder to read (raw ENOENT errors).
const NEEDS_SETUP = new Set(['pair', 'add', 'remove', 'rename', 'stats', 'contacts', 'talk', 'ask', 'revoke', 'app', 'answer', 'accept', 'send', 'review', 'end', 'list', 'show', 'inbox', 'status', 'brief', 'install'])
const NOT_SET_UP = 'Tincan is not set up yet. Run /tincan:setup in Claude Code first.'

// Open a URL or file with the system's opener. If that fails (no desktop, unknown platform),
// print `shown` so the user can open it themselves.
async function openWith (cmd, args, what, shown) {
  const { spawn } = await import('node:child_process')
  const ok = await new Promise(resolve => {
    const ch = spawn(cmd, args, { stdio: 'ignore', detached: true })
    ch.on('error', () => resolve(false))
    ch.on('spawn', () => { ch.unref(); resolve(true) })
  })
  console.log(ok ? `Opening ${what}.` : `Open this in your browser: ${shown}`)
}
function openFile (url, what, shown) {
  if (process.platform === 'darwin') return openWith('open', [url], what, shown)
  if (process.platform === 'linux') return openWith('xdg-open', [url], what, shown)
  console.log(`Open this in your browser: ${shown}`)
}

// Each command's options; the ones in VALUE take the next argument. Anything else that looks like
// an option is refused before anything runs (an unknown flag must never be ignored: once
// "uninstall --help" uninstalled). Commands in NO_ARGS take nothing at all.
const FLAGS = { talk: ['--turns'], accept: ['--overwrite'], send: ['--note'], review: ['--base', '--note'] }
const VALUE = new Set(['--turns', '--note', '--base'])
const NO_ARGS = new Set(['start', 'stop', 'install', 'uninstall', 'whoami', 'contacts', 'stats', 'list', 'status', 'app', 'brief', 'inbox', 'version', '--version', '-v'])
const isFlag = (a) => /^--?[A-Za-z][\w-]*$/.test(a)
function parseArgs (cmd, rest) {
  const pos = []; const opt = {}
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!isFlag(a)) { pos.push(a); continue }
    if (!(FLAGS[cmd] || []).includes(a)) die(`unknown option ${clean(a).slice(0, 30)} for tincan ${clean(cmd).slice(0, 20)}. Nothing was done. See: tincan --help`)
    if (!VALUE.has(a)) { opt[a.slice(2)] = true; continue }
    if (i + 1 >= rest.length) die(`${a} needs a value. Nothing was done.`)
    opt[a.slice(2)] = rest[++i]
  }
  if (NO_ARGS.has(cmd) && pos.length) die(`tincan ${cmd} takes no arguments. Nothing was done. See: tincan --help`)
  return { args: pos, opt }
}

const LABEL = 'com.tincan.daemon'
const PLIST = path.join(os.homedir(), 'Library/LaunchAgents', LABEL + '.plist')

try {
  // Help anywhere wins, before any command runs.
  if (argv.some(a => a === '--help' || a === '-h')) { console.log(HELP); process.exit(0) }
  const { args, opt } = parseArgs(cmd, argv.slice(1))
  if (NEEDS_SETUP.has(cmd) && !A.whoami()) die(NOT_SET_UP)
  switch (cmd) {
    case 'init': {
      const r = A.init(args[0])
      console.log(`Your agent: ${r.name}\nAddress:    ${r.address}\nBrief:      ${r.profile}  <- edit this: what your agent may share\n\nNext: ${me} start   (then pair with a friend)`)
      break
    }
    case 'start':
      await import('./daemon.js')
      break
    case 'stop': {
      const st = daemonRunning(); if (!st) { console.log('Not running.'); break } // already where the user wants it
      // Only a process that is surely Tincan's daemon is signalled. Say what really happened.
      const is = tincanProcess(st.pid)
      if (is === 'unknown') die(`could not check that pid ${st.pid} is Tincan's daemon (ps did not answer), so nothing was stopped.`)
      if (is === 'no') { await stopDaemon(st); console.log(`Not running. (Tincan's status file named pid ${st.pid}, which is now another program; it was left alone and the old status file removed.)`); break }
      if (!await stopDaemon(st)) die(`still running (pid ${st.pid}).`)
      console.log('Stopped.')
      break
    }
    case 'whoami': {
      const r = A.whoami(); if (!r) die(NOT_SET_UP)
      console.log(`${r.name}\n${r.address}\ndaemon: ${r.daemon ? 'running' : 'stopped'}`)
      break
    }
    case 'version': case '--version': case '-v': console.log(VERSION); break
    case 'pair': {
      const code = args.join('')
      if (code) A.formatCode(code) // a malformed code: say so before asking anything
      if (!daemonRunning()) die(`the daemon is not running. Start it first: ${me} start (or open Claude Code)`)
      // Joining adds whoever made the code as a friend; making one opens a 10-minute window in which
      // whoever enters it becomes one. Either way, a person at a terminal says yes.
      await confirmByHand(code
        ? `Join pairing code ${A.formatCode(code)}: whoever made it becomes a Tincan friend and their agent can message yours`
        : 'Make a pairing code: whoever enters it in the next 10 minutes becomes a Tincan friend and their agent can message yours')
      // Follows the daemon's pairing state for this request (status.json.pair, matched by its id):
      // it says when pairing is done, also with a friend who is already a contact (pairing again).
      const reqId = A.pair(code)
      // Leaving early (Ctrl-C, the terminal closed, an error) closes this pairing window too, so it
      // is not left open with nobody watching. A newer window (made elsewhere) is not touched.
      let paired = false
      process.on('exit', () => { if (!paired) A.cancelPair(reqId) })
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { console.log('\nStopped. The pairing code no longer works.'); process.exit(130) })
      const wait = () => new Promise(resolve => setTimeout(resolve, 300))
      const t0 = Date.now()
      let made = null
      while (!(made = A.pairState(reqId)) && Date.now() - t0 < 15000) await wait()
      if (!made) die(`the daemon did not answer. Check: ${CLI} status`)
      console.log(code
        ? 'Joining your friend\'s code. Waiting for their computer (up to 90 seconds)...'
        : `Your pairing code:  ${made.code}\n\nRead it to your friend (call or in person, not a group chat). They run /tincan:pair in Claude Code and give it this code.\nValid for 10 minutes while this keeps running (Ctrl-C stops it). Waiting...`)
      for (;;) {
        const st = A.pairState(reqId)
        if (st?.paired) {
          paired = true
          const name = clean(st.paired.name).slice(0, 30)
          console.log(`Paired with ${name}. Safety code: ${clean(st.paired.safety)}\nCheck that your friend sees the same safety code. Then try: ${CLI} talk ${name} "..."`)
          break
        }
        if (!st) die('another pairing code replaced this one (made in the app, another session or terminal). Nothing was paired here.')
        if (st.failed) die(clean(st.failed) + '.') // joined code: no one answered, or it paired an existing friend already
        if (!daemonRunning()) die(`the daemon stopped. Nothing was paired. Start it (${CLI} start) and pair again.`)
        if (Date.now() > made.until + 5000) die(code ? 'no one with that code answered. Check the code with your friend and that both daemons are running.' : 'no one joined in 10 minutes. Check the code and that both daemons are running.')
        await wait()
      }
      break
    }
    case 'add': {
      if (!/^[a-f0-9]{64}$/.test(String(args[1] || ''))) die('address must be 64 hex characters (from `tincan whoami` on their Mac)')
      await confirmByHand(`Add ${clean(args[0]).slice(0, 30)} as a Tincan friend (address ${args[1].slice(0, 16)}...): their agent can then message yours`, false)
      A.addContact(args[0], args[1]); console.log(`Added ${clean(args[0]).slice(0, 30)}.`); warnDaemon()
      break
    }
    // Removing and renaming change who a name means (remove bob, rename mallory to bob, and every
    // later "bob" is Mallory), so they need a person too.
    case 'remove': {
      const c = findContact(String(args[0] || '')); if (!c) die('no contact ' + clean(args[0]).slice(0, 30))
      await confirmByHand(`Remove ${who(c.name, c.key)}: their agent can no longer reach yours, and files they sent that are still in quarantine are deleted`)
      A.removeContact(c.name); warnDaemon(); console.log(`Requested: the daemon removes ${c.name} within a few seconds.`)
      break
    }
    case 'rename': {
      const c = findContact(String(args[0] || '')); if (!c) die('no contact ' + clean(args[0]).slice(0, 30))
      const to = String(args[1] || '').replace(/[^\w.-]/g, '').slice(0, 30); if (!to) die('say the new name: tincan rename <name> <new-name>')
      // What the daemon would refuse, said now (it can only log it once this has printed "Requested").
      if (to.startsWith('__')) die('a name can\'t start with __. Nothing was done.')
      if (nameTaken(loadContacts(), to, c.name)) die(`you already have a contact named ${to} (names ignore case). Nothing was done.`)
      await confirmByHand(`Rename ${who(c.name, c.key)} to ${to}`)
      A.renameContact(c.name, to); warnDaemon(); console.log(`Requested: the daemon renames ${c.name} to ${to} within a few seconds.`)
      break
    }
    case 'stats': console.log(JSON.stringify(A.stats(), null, 2)); break
    case 'contacts': {
      const cs = A.contacts(); if (!cs.length) console.log(`No contacts yet. Pair first: /tincan:pair in Claude Code, or ${me} pair`)
      for (const c of cs) console.log(`${c.online ? '●' : '○'} ${clean(c.name).padEnd(16)} ${c.address.slice(0, 16)}...  ${c.refused ? 'not accepting you (they may have removed you)' : c.online ? 'online' : c.lastSeen ? 'last seen ' + A.ago(c.lastSeen) : 'not seen yet'}${c.always.length ? '  always: ' + c.always.join(', ') : ''}`)
      break
    }
    case 'talk': {
      const r = A.talk(args[0], args.slice(1).join(' '), opt.turns); warnDaemon()
      console.log(`Started conversation ${r.conversation} with ${r.with}'s agent. Follow it: ${me} show ${r.conversation}`)
      break
    }
    case 'ask': {
      const r = await A.ask(args[0], args.slice(1).join(' ')); warnDaemon()
      console.log(`Asked ${r.with}'s code as conversation ${r.conversation}. ${r.with} may need to approve the first question. Follow it: ${me} show ${r.conversation}`)
      break
    }
    case 'revoke': {
      const r = A.revoke(args[0], args[1]); warnDaemon()
      console.log('Requested: ' + (r.what === 'share' ? `stop sharing folders with ${r.with}.` : r.what === 'all' ? `take back "always" and shared folders for ${r.with}.` : `turn "always" for ${r.what} off for ${r.with}; after that, the next one asks you first.`) + ' The daemon applies it within a few seconds.')
      break
    }
    case 'app': {
      const r = await ensureDaemon(); if (!r.ok) { console.log(`The agent is not running: ${r.reason}`); process.exitCode = 1; break }
      const base = r.status.app || 'http://127.0.0.1:4777'
      let token = ''; try { token = fs.readFileSync(P.uiToken, 'utf8').trim() } catch {}
      const url = base + '/#t=' + token
      // The link carries the app's key: printed only to a person's own terminal, never to an agent
      // reading through Claude Code's Bash (with the key it could use the app's API).
      const shown = process.stdout.isTTY ? url : `${base} (it needs its key: the user runs ${CLI} app in their own terminal for the full link)`
      const chrome = '/Applications/Google Chrome.app'
      if (process.platform === 'darwin' && fs.existsSync(chrome)) await openWith('open', ['-na', chrome, '--args', `--app=${url}`, '--window-size=1080,760'], `the app at ${base}`, shown)
      else await openFile(url, `the app at ${base}`, shown)
      break
    }
    case 'answer': {
      const text = args.slice(1).join(' ')
      // "always" to a yes / always / no question is a lasting permission for that friend.
      const conv = args[0] ? A.show(args[0]) : null
      if (conv?.status === 'waiting' && conv.pending === 'consent' && A.isAlways(text)) await confirmByHand(`Answer "always" to ${who(conv.peerName, conv.peer)}: your agent will do this for them from now on without asking you, until you run ${me} revoke`)
      A.answer(args[0], text, answerKey(conv)); warnDaemon(); console.log('Sent to your agent.') // only for the question read before the typed yes
      break
    }
    case 'accept': {
      const overwrite = !!opt.overwrite
      const [id, dest] = args
      const p = await A.planAccept({ id, dest, cwd: process.cwd() })
      if (p.inGit || overwrite) {
        await confirmByHand(`Move ${p.plan.length} file(s) (${p.kb}) from ${who(p.peerName, p.peerKey)} out of quarantine into ${showName(p.target.replace(/[\r\n]+/g, ' '), 500)}` +
          (p.inGit ? '\nThat folder is inside a git project, where tests, builds and tools can run files on their own.' : '') +
          (p.risky.length ? `\n${p.risky.length} of them are the kind that test runners or build tools run automatically.` : '') +
          (overwrite ? '\nFiles already there with the same names will be replaced.' : ''), false)
      }
      const r = await A.acceptHandoff({ id, dest, overwrite, cwd: process.cwd() })
      console.log(`Moved ${r.copied.length} file(s) into ${r.dest}:`)
      console.log(friendText(r.copied.join('\n')))
      if (r.risky.length) console.log('Careful: these can run on their own when you run tests, builds or tools in a folder above them. Read them first:\n' + friendText(r.risky.join('\n')))
      if (r.kept.length) console.log('Left in quarantine (they would configure an AI agent or tool):\n' + friendText(r.kept.join('\n')))
      break
    }
    // Sending files or changes to a friend: the list is shown, then a person types yes.
    case 'send': case 'review': {
      const kind = cmd === 'review' ? 'review' : 'files'
      if (!args[0]) die(`say who to send to: tincan ${cmd} <name>${kind === 'files' ? ' <files...>' : ''}`)
      if (kind === 'review' && args.length > 1) die('tincan review takes one name; run it in the project folder. Nothing was done.')
      const prep = await A.prepareHandoff({ contact: args[0], kind, paths: args.slice(1), base: opt.base, note: opt.note, cwd: process.cwd() })
      console.log(prep.summary)
      await confirmByHand(`Send ${kind === 'review' ? 'these changes for a review' : 'these files for a check'} to the agent of ${who(prep.contact, prep.peerKey)}` + (prep.note ? ', with your note' : ''), false)
      const r = A.commitHandoff(prep); warnDaemon()
      console.log(`Requested: Tincan hands ${kind === 'review' ? 'the changes' : 'the files'} to ${r.with}'s agent as conversation ${r.conversation} (when ${r.with} is online). Follow it: ${me} show ${r.conversation}`)
      break
    }
    case 'end': A.end(args[0]); warnDaemon(); console.log('Ending; the report follows shortly.'); break
    case 'list': {
      const cs = A.conversations(); if (!cs.length) console.log('No conversations yet.')
      for (const c of cs) console.log(`${c.id}  ${c.status.padEnd(6)} ${c.role === 'initiator' ? '→' : '←'} ${clean(c.with).padEnd(14)} ${String(c.messages).padStart(2)} msgs  ${clean(c.objective).slice(0, 50)}`)
      break
    }
    case 'show': {
      const c = A.show(args[0])
      if (!c) die(!args[0] || args[0] === 'last' ? 'there are no conversations yet.' : 'no conversation ' + clean(args[0]).slice(0, 20))
      // formatConv cleans every piece. Not a terminal (an agent may be reading through Bash): fence
      // the friend's words, and no ready-made answer command.
      console.log(process.stdout.isTTY ? A.formatConv(c) : A.untrusted(A.formatConv(c, { hint: false }), 24000))
      A.markSeen(c) // read here: no longer a new report
      break
    }
    // What needs the user, like the inbox tool. Questions and objectives were written by models
    // that read a friend's words: cleaned, and fenced when an agent may be reading.
    case 'inbox': {
      const b = A.inbox()
      if (!b.needsYou.length && !b.newReports.length && !b.inProgress.length) { console.log('Nothing new.'); break }
      const name = (c) => clean(c.with).slice(0, 30)
      if (b.needsYou.length) {
        console.log(`Waiting for you (read with ${me} show <id>${process.stdout.isTTY ? `, answer with ${CLI} answer <id> "..."` : ''}):`)
        for (const c of b.needsYou) console.log(`- ${c.id} with ${name(c)}:\n` + friendText(c.question))
      }
      if (b.newReports.length) {
        console.log(`New reports (read with ${me} show <id>):`)
        for (const c of b.newReports) console.log(`- ${c.id} with ${name(c)}` + (c.objective ? ` (asked: ${clean(c.objective).slice(0, 120)})` : ''))
      }
      if (b.inProgress.length) {
        console.log('In progress:')
        for (const c of b.inProgress) console.log(`- ${c.id} with ${name(c)}, ${c.messages} message(s) so far`)
      }
      break
    }
    case 'status': console.log(JSON.stringify(A.status(), null, 2)); break
    case 'brief':
      if (!fs.existsSync(P.profile)) die('your brief file is missing. Run /tincan:setup in Claude Code to write a new one.')
      console.log(P.profile)
      if (process.platform === 'darwin') await openWith('open', ['-t', P.profile], 'your brief', P.profile)
      break
    case 'install': {
      if (process.platform !== 'darwin') die('start at login is only available on macOS for now.')
      writeLauncher() // a stable path: plugin updates move the code, the launcher follows them
      const xml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(LAUNCHER)}</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(daemonEnv().PATH)}</string><key>TINCAN_HOME</key><string>${xml(HOME)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>${xml(path.join(HOME, 'agent.out'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(HOME, 'agent.out'))}</string>
</dict></plist>`
      fs.mkdirSync(path.dirname(PLIST), { recursive: true })
      fs.writeFileSync(PLIST, plist, { mode: 0o644 })
      const { execFileSync } = await import('node:child_process')
      try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}`, PLIST], { stdio: 'ignore' }) } catch {}
      execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, PLIST])
      console.log(`Installed. The daemon now runs in the background and at login.\nLogs: ${path.join(HOME, 'tincan.log')}`)
      break
    }
    case 'uninstall': {
      const { execFileSync } = await import('node:child_process')
      try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}`, PLIST], { stdio: 'ignore' }) } catch {}
      fs.rmSync(PLIST, { force: true }); console.log('Removed the background daemon. Your address and contacts are kept.')
      break
    }
    case undefined: case 'help': console.log(HELP); break
    default: console.error(`Unknown command: ${clean(cmd).slice(0, 40)}\n`); console.error(HELP); process.exitCode = 1
  }
} catch (e) {
  console.error('Error:', e.message); process.exit(1)
}
