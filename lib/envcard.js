// The environment card: a few version numbers that tell a friend's agent what this Mac
// can run ("node 22, python 3.12, no npm"). Nothing else: no package lists, no paths,
// no user names. Every value comes from a fixed command run with execFile (no shell).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

const TIMEOUT_MS = 3000

// Run a fixed command; resolve its output, or null on any failure or timeout.
function run (cmd, args) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: TIMEOUT_MS, env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.homedir() } }, (err, stdout, stderr) => {
      if (err) return resolve(null)
      resolve(String(stdout || '') + String(stderr || '')) // python 2 printed its version on stderr
    })
  })
}

// Only the version number ("v22.3.0" -> "22.3.0"), so no path or name can slip through.
export function versionOf (text) {
  const m = String(text || '').match(/\d+(?:\.\d+)+/)
  return m ? m[0] : null
}

// Where `name` resolves on PATH, or null.
function which (name) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const f = path.join(dir, name)
    try { fs.accessSync(f, fs.constants.X_OK); return f } catch {}
  }
  return null
}

// On a Mac without the Command Line Tools, /usr/bin/git and /usr/bin/python3 are stubs that
// pop up an "install developer tools" dialog. Never trigger that from a background daemon.
let cltCache
async function hasDeveloperTools () {
  if (cltCache === undefined) cltCache = (await run('/usr/bin/xcode-select', ['-p'])) !== null
  return cltCache
}

async function toolVersion (name, args = ['--version']) {
  const bin = which(name)
  if (!bin) return null
  if (process.platform === 'darwin' && bin.startsWith('/usr/bin/') && !(await hasDeveloperTools())) return null
  return versionOf(await run(bin, args))
}

async function osName () {
  if (process.platform === 'darwin') {
    const v = versionOf(await run('/usr/bin/sw_vers', ['-productVersion']))
    return v ? `macOS ${v}` : 'macOS'
  }
  return `${os.type()} ${versionOf(os.release()) || ''}`.trim()
}

// envCard() -> { os, arch, node, python, git, npm }; a missing tool is null.
export async function envCard () {
  const [osv, node, python, git, npm] = await Promise.all([
    osName(),
    toolVersion('node'),
    toolVersion('python3'),
    toolVersion('git'),
    toolVersion('npm')
  ])
  return { os: osv, arch: process.arch, node, python, git, npm }
}
