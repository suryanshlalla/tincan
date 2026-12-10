#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import * as A from './lib/actions.js'
import { P, HOME, daemonRunning, loadContacts, ensureDirs, readJSON } from './lib/store.js'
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
  tincan end <id>                  end a conversation and get the report
  tincan list                      list conversations
  tincan show [id|last]            transcript + report
  tincan status                    daemon, queue
  tincan brief                     open your brief (what your agent may share)

  Only in Claude Code (they need a confirm step or a project folder):
  send (hand over files), review (get your branch reviewed), accept (take received files).
  Folders a friend may ask about: ${path.join(HOME, 'shares.json')} (or /tincan:share).

  Data: ${HOME}`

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
      const st = daemonRunning(); if (!st) { console.log('Not running.'); break }
      console.log(await stopDaemon(st) ? 'Stopped.' : `Still running (pid ${st.pid}).`)
      break
    }
    case 'whoami': {
      const r = A.whoami(); if (!r) { console.log('Not set up. Run: tincan init <your-name>'); break }
      console.log(`${r.name}\n${r.address}\ndaemon: ${r.daemon ? 'running' : 'stopped'}`)
      break
    }
    case 'pair': {
      const code = args.join('')
      if (!daemonRunning()) { console.log('Start the daemon first: tincan start (or install)'); break }
      const pairFile = P.status + '.pair'
      fs.rmSync(pairFile, { force: true })
      A.pair(code)
      const t0 = Date.now()
      let made = null
      while (!made && Date.now() - t0 < 15000) { await new Promise(r => setTimeout(r, 300)); made = readJSON(pairFile, null) }
      fs.rmSync(pairFile, { force: true })
      if (!made) { console.log('The daemon did not answer. Check: tincan status'); break }
      console.log(code
        ? 'Joining your friend\'s code. Waiting for their Mac (up to 10 minutes)...'
        : `Your pairing code:  ${made.code}\n\nRead it to your friend (call or in person, not a group chat). They run:\n  tincan pair ${made.code}\nValid for 10 minutes. Waiting...`)
      const before = new Set(Object.keys(loadContacts()))
      while (Date.now() - t0 < 10 * 60 * 1000) {
        await new Promise(r => setTimeout(r, 2000))
        const added = Object.keys(loadContacts()).filter(n => !before.has(n))
        if (added.length) { const c = loadContacts()[added[0]]; console.log(`Paired with ${added[0]}. Safety code: ${c.safety}\nCheck that your friend sees the same safety code. Then try: tincan talk ${added[0]} "..."`); process.exit(0) }
      }
      console.log('No one joined in 10 minutes. Check the code and that both daemons are running.')
      break
    }
    case 'add': A.addContact(args[0], args[1]); console.log(`Added ${args[0]}.`); warnDaemon(); break
    case 'remove': A.removeContact(args[0]); warnDaemon(); console.log(`Removed ${args[0]}.`); break
    case 'rename': A.renameContact(args[0], args[1]); warnDaemon(); console.log(`Renamed ${args[0]} to ${args[1]}.`); break
    case 'stats': console.log(JSON.stringify(A.stats(), null, 2)); break
    case 'contacts': {
      const cs = A.contacts(); if (!cs.length) console.log('No contacts yet. Pair first: tincan pair')
      for (const c of cs) console.log(`${c.online ? '●' : '○'} ${c.name.padEnd(16)} ${c.address.slice(0, 16)}...  ${c.online ? 'online' : c.lastSeen ? 'last seen ' + A.ago(c.lastSeen) : 'not seen yet'}${c.always.length ? '  always: ' + c.always.join(', ') : ''}`)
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
    case 'answer': A.answer(args[0], args.slice(1).join(' ')); warnDaemon(); console.log('Sent to your agent.'); break
    case 'end': A.end(args[0]); warnDaemon(); console.log('Ending; the report follows shortly.'); break
    case 'list': {
      const cs = A.conversations(); if (!cs.length) console.log('No conversations yet.')
      for (const c of cs) console.log(`${c.id}  ${c.status.padEnd(6)} ${c.role === 'initiator' ? '→' : '←'} ${c.with.padEnd(14)} ${String(c.messages).padStart(2)} msgs  ${(c.objective || '').slice(0, 50)}`)
      break
    }
    case 'show': {
      const c = A.show(args[0])
      // Not a terminal (an agent may be reading through Bash): fence the friend's words, no ready-made answer command.
      console.log(!c ? 'Not found.' : process.stdout.isTTY ? A.formatConv(c) : A.untrusted(A.formatConv(c, { hint: false }), 24000))
      break
    }
    case 'status': console.log(JSON.stringify(A.status(), null, 2)); break
    case 'brief': ensureDirs(); console.log(P.profile); if (process.platform === 'darwin') await openWith('open', ['-t', P.profile], P.profile); break
    case 'install': {
      if (process.platform !== 'darwin') { console.log('Start at login is only available on macOS for now.'); break }
      if (!A.whoami()) { console.log('Set up first: tincan init <your-name>'); break }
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
    default: console.log(HELP)
  }
} catch (e) {
  console.error('Error:', e.message); process.exit(1)
}
