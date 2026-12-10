#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import readline from 'node:readline/promises'
import * as A from './lib/actions.js'
import { P, HOME, daemonRunning, loadContacts, findContact, ensureDirs, readJSON, clean } from './lib/store.js'
import { showName } from './lib/scan.js'
import { ensureDaemon, stopDaemon, writeLauncher, daemonEnv, LAUNCHER } from './lib/runtime.js'

const [cmd, ...args] = process.argv.slice(2)

const HELP = `tincan: your Claude Code talks to a friend's Claude Code, peer to peer.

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
  tincan end <id>                  end a conversation and get the report
  tincan list                      list conversations
  tincan show [id|last]            transcript + report
  tincan status                    daemon, queue
  tincan brief                     open your brief (what your agent may share)

  Only in Claude Code (they need a confirm step or a project folder):
  send (hand over files), review (get your branch reviewed).
  Adding, removing or renaming a friend, joining a pairing code, answering "always"
  and accepting files into a project or over existing ones ask you to type yes, so
  they only work in a terminal you are typing in.
  Folders a friend may ask about: ${path.join(HOME, 'shares.json')} (or /tincan:share).

  Data: ${HOME}`

// An error: printed as "Error: ..." with exit code 1 (see the catch at the end).
const die = (msg) => { throw new Error(msg) }

// Steps that widen trust (a new friend, a lasting "always", files put into a project or over
// existing ones) need a person. The plugin puts this command on the coding agent's PATH, and text
// a friend or a web page wrote can steer that agent; its shell has no terminal, so this refuses.
async function confirmByHand (what) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) die(`${what}: this needs a person typing in a terminal (or use the Tincan app: tincan app). Nothing was done.`)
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

function warnDaemon () { if (!daemonRunning()) console.log('Note: the daemon is not running. Start it with `tincan start` (or `tincan install`).') }

// Open a URL or file with the system's opener. If that fails (no desktop, unknown platform),
// print it so the user can open it themselves.
async function openWith (cmd, args, shown) {
  const { spawn } = await import('node:child_process')
  const ok = await new Promise(resolve => {
    const ch = spawn(cmd, args, { stdio: 'ignore', detached: true })
    ch.on('error', () => resolve(false))
    ch.on('spawn', () => { ch.unref(); resolve(true) })
  })
  console.log(ok ? 'Opening the app.' : `Open this in your browser: ${shown}`)
}
function openFile (url) {
  if (process.platform === 'darwin') return openWith('open', [url], url)
  if (process.platform === 'linux') return openWith('xdg-open', [url], url)
  console.log(`Open this in your browser: ${url}`)
}

const LABEL = 'com.tincan.daemon'
const PLIST = path.join(os.homedir(), 'Library/LaunchAgents', LABEL + '.plist')

try {
  switch (cmd) {
    case 'init': {
      const r = A.init(args[0])
      console.log(`Your agent: ${r.name}\nAddress:    ${r.address}\nBrief:      ${r.profile}  <- edit this: what your agent may share\n\nNext: tincan start   (then pair with a friend)`)
      break
    }
    case 'start':
      await import('./daemon.js')
      break
    case 'stop': {
      const st = daemonRunning(); if (!st) { console.log('Not running.'); break } // already where the user wants it
      if (!await stopDaemon(st)) die(`still running (pid ${st.pid}).`)
      console.log('Stopped.')
      break
    }
    case 'whoami': {
      const r = A.whoami(); if (!r) die('not set up. Run: tincan init <your-name>')
      console.log(`${r.name}\n${r.address}\ndaemon: ${r.daemon ? 'running' : 'stopped'}`)
      break
    }
    case 'pair': {
      const code = args.join('')
      if (!daemonRunning()) die('the daemon is not running. Start it first: tincan start (or install)')
      // Joining adds whoever made the code as a friend.
      if (code) await confirmByHand(`Join pairing code ${A.formatCode(code)}: whoever made it becomes a Tincan friend and their agent can message yours`)
      const pairFile = P.status + '.pair'
      fs.rmSync(pairFile, { force: true })
      A.pair(code)
      const t0 = Date.now()
      let made = null
      while (!made && Date.now() - t0 < 15000) { await new Promise(r => setTimeout(r, 300)); made = readJSON(pairFile, null) }
      fs.rmSync(pairFile, { force: true })
      if (!made) die('the daemon did not answer. Check: tincan status')
      console.log(code
        ? 'Joining your friend\'s code. Waiting for their Mac (up to 10 minutes)...'
        : `Your pairing code:  ${made.code}\n\nRead it to your friend (call or in person, not a group chat). They run:\n  tincan pair ${made.code}\nValid for 10 minutes. Waiting...`)
      const before = new Set(Object.keys(loadContacts()))
      while (Date.now() - t0 < 10 * 60 * 1000) {
        await new Promise(r => setTimeout(r, 2000))
        const added = Object.keys(loadContacts()).filter(n => !before.has(n))
        if (added.length) { const c = loadContacts()[added[0]]; console.log(`Paired with ${added[0]}. Safety code: ${c.safety}\nCheck that your friend sees the same safety code. Then try: tincan talk ${added[0]} "..."`); process.exit(0) }
      }
      throw new Error('no one joined in 10 minutes. Check the code and that both daemons are running.')
    }
    case 'add': {
      if (!/^[a-f0-9]{64}$/.test(String(args[1] || ''))) die('address must be 64 hex characters (from `tincan whoami` on their Mac)')
      await confirmByHand(`Add ${clean(args[0]).slice(0, 30)} as a Tincan friend (address ${args[1].slice(0, 16)}...): their agent can then message yours`)
      A.addContact(args[0], args[1]); console.log(`Added ${clean(args[0]).slice(0, 30)}.`); warnDaemon()
      break
    }
    // Removing and renaming change who a name means (remove bob, rename mallory to bob, and every
    // later "bob" is Mallory), so they need a person too.
    case 'remove': {
      const c = findContact(String(args[0] || '')); if (!c) die('no contact ' + clean(args[0]).slice(0, 30))
      await confirmByHand(`Remove ${who(c.name, c.key)}: their agent can no longer reach yours`)
      A.removeContact(c.name); warnDaemon(); console.log(`Removed ${c.name}.`)
      break
    }
    case 'rename': {
      const c = findContact(String(args[0] || '')); if (!c) die('no contact ' + clean(args[0]).slice(0, 30))
      const to = String(args[1] || '').replace(/[^\w.-]/g, '').slice(0, 30); if (!to) die('say the new name: tincan rename <name> <new-name>')
      await confirmByHand(`Rename ${who(c.name, c.key)} to ${to}`)
      A.renameContact(c.name, to); warnDaemon(); console.log(`Renamed ${c.name} to ${to}.`)
      break
    }
    case 'stats': console.log(JSON.stringify(A.stats(), null, 2)); break
    case 'contacts': {
      const cs = A.contacts(); if (!cs.length) console.log('No contacts yet. Pair first: tincan pair')
      for (const c of cs) console.log(`${c.online ? '●' : '○'} ${clean(c.name).padEnd(16)} ${c.address.slice(0, 16)}...  ${c.online ? 'online' : c.lastSeen ? 'last seen ' + A.ago(c.lastSeen) : 'not seen yet'}${c.always.length ? '  always: ' + c.always.join(', ') : ''}`)
      break
    }
    case 'talk': {
      const ti = args.indexOf('--turns'); let turns
      if (ti !== -1) { turns = args[ti + 1]; args.splice(ti, 2) }
      const r = A.talk(args[0], args.slice(1).join(' '), turns); warnDaemon()
      console.log(`Started conversation ${r.conversation} with ${r.with}'s agent. Follow it: tincan show ${r.conversation}`)
      break
    }
    case 'ask': {
      const r = await A.ask(args[0], args.slice(1).join(' ')); warnDaemon()
      console.log(`Asked ${r.with}'s code as conversation ${r.conversation}. ${r.with} may need to approve the first question. Follow it: tincan show ${r.conversation}`)
      break
    }
    case 'revoke': {
      const r = A.revoke(args[0], args[1]); warnDaemon()
      console.log(r.what === 'share' ? `No folders are shared with ${r.with} any more.` : r.what === 'all' ? `Took back "always" and shared folders for ${r.with}.` : `"always" for ${r.what} is off for ${r.with}; the next one asks you first.`)
      break
    }
    case 'app': {
      const r = await ensureDaemon(); if (!r.ok) { console.log(`The agent is not running: ${r.reason}`); process.exitCode = 1; break }
      const st = r.status
      let token = ''; try { token = fs.readFileSync(P.uiToken, 'utf8').trim() } catch {}
      const url = (st.app || 'http://127.0.0.1:4777') + '/#t=' + token
      const chrome = '/Applications/Google Chrome.app'
      if (process.platform === 'darwin' && fs.existsSync(chrome)) await openWith('open', ['-na', chrome, '--args', `--app=${url}`, '--window-size=1080,760'], url)
      else await openFile(url)
      break
    }
    case 'answer': {
      const text = args.slice(1).join(' ')
      // "always" to a yes / always / no question is a lasting permission for that friend.
      const conv = args[0] ? A.show(args[0]) : null
      if (conv?.status === 'waiting' && conv.pending === 'consent' && A.isAlways(text)) await confirmByHand(`Answer "always" to ${who(conv.peerName, conv.peer)}: your agent will do this for them from now on without asking you, until you run tincan revoke`)
      A.answer(args[0], text); warnDaemon(); console.log('Sent to your agent.')
      break
    }
    case 'accept': {
      const overwrite = args.includes('--overwrite')
      const [id, dest] = args.filter(a => a !== '--overwrite')
      const p = await A.planAccept({ id, dest, cwd: process.cwd() })
      if (p.inGit || overwrite) {
        await confirmByHand(`Copy ${p.plan.length} file(s) (${p.kb}) from ${who(p.peerName, p.peerKey)} into ${showName(p.target.replace(/[\r\n]+/g, ' '), 500)}` +
          (p.inGit ? '\nThat folder is inside a git project, where tests, builds and tools can run files on their own.' : '') +
          (p.risky.length ? `\n${p.risky.length} of them are the kind that test runners or build tools run automatically.` : '') +
          (overwrite ? '\nFiles already there with the same names will be replaced.' : ''))
      }
      const r = await A.acceptHandoff({ id, dest, overwrite, cwd: process.cwd() })
      console.log(`Moved ${r.copied.length} file(s) into ${r.dest}:`)
      console.log(friendText(r.copied.join('\n')))
      if (r.risky.length) console.log('Careful: these can run on their own when you run tests, builds or tools in a folder above them. Read them first:\n' + friendText(r.risky.join('\n')))
      if (r.kept.length) console.log('Left in quarantine (they would configure an AI agent or tool):\n' + friendText(r.kept.join('\n')))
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
      if (!c) die('no conversation ' + clean(args[0] || 'yet').slice(0, 20))
      // formatConv cleans every piece. Not a terminal (an agent may be reading through Bash): fence
      // the friend's words, and no ready-made answer command.
      console.log(process.stdout.isTTY ? A.formatConv(c) : A.untrusted(A.formatConv(c, { hint: false }), 24000))
      break
    }
    case 'status': console.log(JSON.stringify(A.status(), null, 2)); break
    case 'brief': ensureDirs(); console.log(P.profile); if (process.platform === 'darwin') await openWith('open', ['-t', P.profile], P.profile); break
    case 'install': {
      if (process.platform !== 'darwin') die('start at login is only available on macOS for now.')
      if (!A.whoami()) die('set up first: tincan init <your-name>')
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
    case undefined: case 'help': case '--help': case '-h': console.log(HELP); break
    default: console.error(`Unknown command: ${clean(cmd).slice(0, 40)}\n`); console.error(HELP); process.exitCode = 1
  }
} catch (e) {
  console.error('Error:', e.message); process.exit(1)
}
