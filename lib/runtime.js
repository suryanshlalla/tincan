// Starting and finding the daemon from short-lived processes (the MCP server, hooks, the CLI).
// The daemon must outlive the Claude Code session that started it, so it is spawned
// detached, with its own minimal environment, and logs to a file.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { P, HOME, CLI_PATH, ensureDirs, loadIdentity, daemonRunning, pidAlive, writeText, readJSON } from './store.js'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

// Where the daemon's own stdout/stderr go (crashes before it can open its log).
export const AGENT_OUT = path.join(HOME, 'agent.out')
// A stable launcher for launchd: plugin updates move the code to a new folder,
// so "start at login" runs this file, which always points at the latest version.
export const LAUNCHER = path.join(HOME, 'bin', 'tincan-daemon')

// Compare "0.5.0" style versions. Returns -1, 0 or 1.
export function cmpVersion (a, b) {
  const pa = String(a || '0').split('.').map(Number); const pb = String(b || '0').split('.').map(Number)
  for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d < 0 ? -1 : 1 }
  return 0
}

// Only what the daemon needs. Your other variables (API keys for other tools, tokens) stay out.
export function daemonEnv () {
  const keep = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TERM', 'TINCAN_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
    'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (keep.includes(k) || k.startsWith('ANTHROPIC_')) env[k] = v
  // The daemon runs `claude` for every reply, so make sure the usual install folders are on PATH.
  const extra = [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  const parts = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const d of extra) if (!parts.includes(d)) parts.push(d)
  env.PATH = parts.join(path.delimiter)
  return env
}

const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"

// One of Tincan's scripts in its bin folder: which node and which code folder to use. A session
// still running an older version of the plugin must not point it back at old code, so it only
// moves forward. Mode 0700 like the folder (lockDown re-applies that at every daemon start).
function writeScript (file, entry, what, gone) {
  if (/[\r\n]/.test(ROOT + HOME)) return // the "# root" line is not quoted: a line break would add a command
  let current = ''
  try { current = fs.readFileSync(file, 'utf8') } catch {}
  const had = current.match(/^# version (\S+)$/m)?.[1]
  const hadRoot = current.match(/^# root (.+)$/m)?.[1]
  if (had && cmpVersion(had, VERSION) > 0 && hadRoot && fs.existsSync(path.join(hadRoot, entry))) return
  const next = [
    '#!/bin/sh',
    `# Written by Tincan. ${what}`,
    `# version ${VERSION}`,
    `# root ${ROOT}`,
    `[ -f ${q(path.join(ROOT, entry))} ] || { ${gone}; }`,
    `NODE=${q(process.execPath)}`,
    // If that node was removed (nvm or Homebrew upgrade), use whichever node is on PATH.
    '[ -x "$NODE" ] || NODE=$(command -v node) || { echo "tincan: node not found" >&2; exit 1; }',
    `export TINCAN_HOME=${q(HOME)}`,
    `exec "$NODE" ${q(path.join(ROOT, entry))} ${entry === 'cli.js' ? '"$@"' : ''}`.trimEnd(),
    ''
  ].join('\n')
  if (next !== current) writeText(file, next)
  fs.chmodSync(file, 0o700)
}

// The launcher (launchd and the MCP server start the daemon through it) and the `tincan` command
// for the user's own terminal (CLI_PATH). Rewritten whenever the daemon is started or checked, so
// both follow plugin updates, which move the code to a new folder.
export function writeLauncher () {
  ensureDirs()
  fs.mkdirSync(path.dirname(LAUNCHER), { recursive: true, mode: 0o700 })
  // If this version's files were removed (plugin uninstalled), exit quietly: exit 0 keeps launchd from retrying.
  writeScript(LAUNCHER, 'daemon.js', 'Starts the current version of the daemon.', 'echo "tincan: code folder is gone; run \'tincan uninstall\' or reinstall" >&2; exit 0')
  writeScript(CLI_PATH, 'cli.js', 'The tincan command, for your own terminal. Follows plugin updates.', 'echo "tincan: Tincan\'s code folder is gone (the plugin was updated or removed). Open Claude Code once to update this command, or reinstall the plugin." >&2; exit 1')
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor (test, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) { const v = test(); if (v) return v; await sleep(150) }
  return test()
}

// Is this pid a Tincan daemon? A status file can outlive its daemon, and its pid can be reused by
// any other program; never signal one we can't recognise.
// 'yes', 'no' (another program, or gone), or 'unknown' (ps itself failed: missing or timed out).
export function tincanProcess (pid) {
  try {
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    return /daemon\.js|cli\.js\s+start|tincan\s+start/.test(cmd) ? 'yes' : 'no'
  } catch { return pidAlive(pid) ? 'unknown' : 'no' }
}
export const isTincanDaemon = (pid) => tincanProcess(pid) === 'yes'

// Ask a daemon to stop and wait until it has (it closes its connections first, at most ~5 s).
export async function stopDaemon (st = daemonRunning()) {
  if (!st) return true
  if (!isTincanDaemon(st.pid)) { // not ours (any more): forget the stale status, signal nothing
    try { if (readJSON(P.status, null)?.pid === st.pid) fs.rmSync(P.status, { force: true }) } catch {}
    return true
  }
  try { process.kill(st.pid, 'SIGTERM') } catch { return true }
  return waitFor(() => !pidAlive(st.pid), 10000)
}

// Restart the daemon so it picks up changes it only reads at start (the name, the config).
export async function restartDaemon () {
  if (!await stopDaemon()) return { ok: false, reason: 'the running agent did not stop; try again in a minute' }
  return ensureDaemon()
}

// The daemon's own reason for not starting (a line "tincan: ..." it wrote since `from`), or null.
function startError (from) {
  try {
    const fd = fs.openSync(AGENT_OUT, 'r')
    try {
      const buf = Buffer.alloc(4096)
      const size = fs.fstatSync(fd).size
      const n = fs.readSync(fd, buf, 0, buf.length, Math.max(from, size - buf.length))
      const line = buf.subarray(0, n).toString('utf8').split('\n').reverse().find(l => l.startsWith('tincan: '))
      return line ? line.slice(8, 300) : null
    } finally { fs.closeSync(fd) }
  } catch { return null }
}

// Make sure a daemon of this version (or newer) is running. Never throws.
// Returns { ok, started, status, reason }.
export async function ensureDaemon ({ timeoutMs = 15000 } = {}) {
  try {
    // The P2P networking library crashes Node 20 and older, so say so instead of failing silently.
    const major = Number(process.versions.node.split('.')[0])
    if (major < 22) return { ok: false, reason: `Tincan needs Node.js 22 or newer, and this is Node ${process.versions.node}. Update Node (nodejs.org, or brew upgrade node), then restart Claude Code` }
    if (!loadIdentity()) return { ok: false, reason: 'not set up' }
    writeLauncher()
    let st = daemonRunning()
    if (st) {
      const older = cmpVersion(st.version, VERSION) < 0
      const gone = st.root && !fs.existsSync(path.join(st.root, 'daemon.js'))
      if (!older && !gone) {
        if (st.starting) st = await waitFor(() => { const s = daemonRunning(); return s && !s.starting ? s : null }, timeoutMs) || st
        return { ok: true, started: false, status: st }
      }
      // An older version (after a plugin update) or one whose code was removed: replace it.
      await stopDaemon(st)
    }
    ensureDirs()
    let outStart = 0; try { outStart = fs.statSync(AGENT_OUT).size } catch {}
    const out = fs.openSync(AGENT_OUT, 'a', 0o600)
    // Start through the launcher: it points at the newest installed version, so a session that is
    // still on an older plugin version doesn't start old code.
    const child = spawn('/bin/sh', [LAUNCHER], {
      cwd: HOME, env: daemonEnv(), detached: true, stdio: ['ignore', out, out]
    })
    child.on('error', () => {})
    child.unref()
    fs.closeSync(out)
    // A launchd copy or another session may win the race; any live daemon is fine.
    // Ready means the network is up (not "starting"). A launchd copy or another session may win
    // the race to start; any live daemon is fine.
    st = await waitFor(() => { const s = daemonRunning(); return s && !s.starting ? s : null }, timeoutMs)
    return st ? { ok: true, started: true, status: st } : { ok: false, reason: startError(outStart) || `the agent did not start in time; see ${AGENT_OUT}` }
  } catch (e) {
    return { ok: false, reason: e.message }
  }
}
