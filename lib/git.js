// Every git command Tincan runs goes through here, so no call can forget the hardening.
//
// A folder does not need to be called ".git" to be a git repository: one holding HEAD, config,
// objects/ and refs/ is one, and its config can name commands that `git status` or `git diff` run
// (core.fsmonitor, hooks). A friend can send such a folder. So every git run here:
//  - refuses a repository found without a .git folder or file (safe.bareRepository=explicit),
//  - never runs an fsmonitor command or a hook, never uses the untracked cache or a pager,
//  - skips the system-wide config, and takes no GIT_* setting from the environment (GIT_DIR,
//    GIT_WORK_TREE, GIT_CONFIG_*, GIT_EXEC_PATH... could point it elsewhere),
//  - takes no optional locks, so it never rewrites the index on its own.
// Diffs also need --no-ext-diff and --no-textconv (scan.js passes both); cat-file --batch reads raw
// blobs without filters (share.js).
import { execFile, spawn } from 'node:child_process'

export const HARDEN = ['--no-pager',
  '-c', 'safe.bareRepository=explicit',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.quotepath=off',
  '-c', 'color.ui=false']

// The same settings for git commands that other programs run (Claude Code runs git in its folder).
const CONFIG = [['safe.bareRepository', 'explicit'], ['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null']]
export function gitConfigEnv () {
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: String(CONFIG.length) }
  CONFIG.forEach(([k, v], i) => { env['GIT_CONFIG_KEY_' + i] = k; env['GIT_CONFIG_VALUE_' + i] = v })
  return env
}

// The environment for a git child: ours minus every GIT_* variable, plus the settings above.
export function gitEnv (base = process.env) {
  const env = {}
  for (const [k, v] of Object.entries(base)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

// git <HARDEN> <args>. Resolves stdout; rejects with err.stderr set, except for exit codes in okCodes.
export function runGit (args, { okCodes = [0], ...opts } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', [...HARDEN, ...args], { encoding: 'utf8', windowsHide: true, ...opts, env: gitEnv() }, (err, stdout, stderr) => {
      if (err && !okCodes.includes(err.code)) {
        err.stderr = String(stderr || '').trim()
        return reject(err)
      }
      resolve(stdout)
    })
  })
}

// The same for a long-running git that is fed on stdin (cat-file --batch).
export const spawnGit = (args, opts = {}) => spawn('git', [...HARDEN, ...args], { windowsHide: true, ...opts, env: gitEnv() })
