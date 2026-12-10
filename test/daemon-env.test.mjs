// What the daemon (daemonEnv) and every agent run (engineEnv) inherit: only what they need to run
// and sign in. Other programs' keys and tokens stay out. Offline, throwaway home.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-env-'))
process.env.TINCAN_HOME = root
after(() => fs.rmSync(root, { recursive: true, force: true }))

// Other tools' secrets: none of these may reach the daemon or a model run.
const OTHERS = {
  OPENAI_API_KEY: 'x1', GITHUB_TOKEN: 'x2', GH_TOKEN: 'x3', AWS_SECRET_ACCESS_KEY: 'x4', AWS_ACCESS_KEY_ID: 'x5', NPM_TOKEN: 'x6',
  STRIPE_KEY: 'x7', MY_SERVICE_API_KEY: 'x8', SLACK_BOT_TOKEN: 'x9', DATABASE_URL: 'x10', SSH_AUTH_SOCK: 'x11', GOOGLE_APPLICATION_CREDENTIALS: 'x12',
  NODE_OPTIONS: '--require /tmp/evil.js', TINCAN_BOOTSTRAP: '127.0.0.1:1', TINCAN_UNPAIRED_MS: '1'
}
// What Claude Code needs to sign in (on purpose: an API key or OAuth token, a config folder) and the basics.
const CLAUDE = { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_BASE_URL: 'https://example.invalid', CLAUDE_CODE_OAUTH_TOKEN: 'k2', CLAUDE_CONFIG_DIR: '/tmp/cfg' }
Object.assign(process.env, OTHERS, CLAUDE, { LANG: 'en_US.UTF-8' })

const { engineEnv } = await import('../lib/brain.js')
const { daemonEnv } = await import('../lib/runtime.js')

test('engineEnv: no other tool\'s keys or tokens, only what claude needs; always safe mode', () => {
  const env = engineEnv()
  for (const k of Object.keys(OTHERS)) assert.equal(env[k], undefined, k)
  for (const [k, v] of Object.entries(CLAUDE)) assert.equal(env[k], v, k)
  assert.equal(env.PATH, process.env.PATH)
  assert.equal(env.LANG, 'en_US.UTF-8')
  assert.equal(env.CLAUDE_CODE_SAFE_MODE, '1')
  assert.equal(env.TINCAN_HOME, undefined, 'a model run never learns where Tincan keeps its files')
  // Nothing else slips in: every variable is on the list, starts with ANTHROPIC_, or is the safe-mode flag.
  const allowed = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|LC_CTYPE|TMPDIR|TERM|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|ANTHROPIC_\w+|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_SAFE_MODE|GIT_CONFIG_NOSYSTEM|GIT_CONFIG_COUNT|GIT_CONFIG_(KEY|VALUE)_\d)$/
  for (const k of Object.keys(env)) assert.match(k, allowed)
  // git run by claude in the reviewer's folder: no repository without a .git, no fsmonitor, no hooks.
  const cfg = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env['GIT_CONFIG_KEY_' + i], env['GIT_CONFIG_VALUE_' + i]]))
  assert.deepEqual(cfg, { 'safe.bareRepository': 'explicit', 'core.fsmonitor': 'false', 'core.hooksPath': '/dev/null' })
})

test('daemonEnv: the same, plus TINCAN_HOME and the usual install folders on PATH', () => {
  const env = daemonEnv()
  for (const k of Object.keys(OTHERS)) assert.equal(env[k], undefined, k)
  for (const [k, v] of Object.entries(CLAUDE)) assert.equal(env[k], v, k)
  assert.equal(env.TINCAN_HOME, root)
  assert.ok(env.PATH.split(path.delimiter).includes('/usr/bin'))
  const allowed = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|LC_CTYPE|TMPDIR|TERM|TINCAN_HOME|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|ANTHROPIC_\w+|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN)$/
  for (const k of Object.keys(env)) assert.match(k, allowed)
})
