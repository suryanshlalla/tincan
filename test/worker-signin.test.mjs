// The reviewer's sign-in: on macOS the sandbox closes the Keychain, so the daemon finds the sign-in
// outside it and hands over only a short-lived token. A fake `security` program stands in for the
// Keychain (it serves files from a temp folder and logs how it was called); every value is made up.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tincan-signin-test-')))
process.env.TINCAN_HOME = path.join(root, 'tincan')
after(() => fs.rmSync(root, { recursive: true, force: true }))

const { reviewerSignIn, keychainNames, SIGNIN_MIN_MS, SIGNIN_STALE, SIGNIN_MISSING, REFRESH_ARGS } = await import('../lib/worker.js')

const kc = path.join(root, 'kc')
const security = path.join(kc, 'security')
fs.mkdirSync(path.join(kc, 'items'), { recursive: true })
fs.writeFileSync(security, `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$*" >> "$dir/calls.log"
svc=""
while [ $# -gt 0 ]; do [ "$1" = "-s" ] && svc="$2"; shift; done
[ -f "$dir/items/$svc" ] || { echo "security: The specified item could not be found in the keychain." >&2; exit 44; }
cat "$dir/items/$svc"; echo
`, { mode: 0o755 })
const calls = () => { try { return fs.readFileSync(path.join(kc, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean) } catch { return [] } }
const item = (service, text) => fs.writeFileSync(path.join(kc, 'items', service), text)
const fake = (tag) => `fake-${tag}-${crypto.randomBytes(8).toString('hex')}`
const login = (token, expiresAt, extra = {}) => JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: fake('refresh'), expiresAt, scopes: ['user:inference'] }, mcpOAuth: { s: { accessToken: fake('mcp') } }, ...extra })
const NOW = 1_800_000_000_000
const now = () => NOW
const home = path.join(root, 'home')
const ENV = { USER: 'alice', HOME: home, PATH: '/usr/bin:/bin' }
const noRefresh = async () => { throw new Error('refresh must not run') }

beforeEach(() => {
  fs.rmSync(path.join(kc, 'items'), { recursive: true, force: true })
  fs.mkdirSync(path.join(kc, 'items'))
  fs.rmSync(path.join(kc, 'calls.log'), { force: true })
  fs.rmSync(home, { recursive: true, force: true })
})

test('keychainNames: the names Claude Code uses, also with CLAUDE_CONFIG_DIR', () => {
  assert.deepEqual(keychainNames({ USER: 'alice' }), { login: 'Claude Code-credentials', apiKey: 'Claude Code', account: 'alice' })
  const dir = '/home/alice/.claude-work'
  const h = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8)
  assert.deepEqual(keychainNames({ USER: 'alice', CLAUDE_CONFIG_DIR: dir }), { login: `Claude Code-credentials-${h}`, apiKey: `Claude Code-${h}`, account: 'alice' })
  // The same path in another Unicode form names the same entry.
  const nfd = '/home/amélie/.claude'
  assert.equal(keychainNames({ USER: 'a', CLAUDE_CONFIG_DIR: nfd }).login, keychainNames({ USER: 'a', CLAUDE_CONFIG_DIR: nfd.normalize('NFC') }).login)
  assert.equal(keychainNames({ USER: 'a b' }).account, 'claude-code-user')
})

test('a credential already in the environment is used as is, and the Keychain is not read', async () => {
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    assert.deepEqual(await reviewerSignIn({ env: { ...ENV, [k]: fake('env') }, security, refresh: noRefresh, now, home }), {}, k)
  }
  assert.deepEqual(calls(), [])
})

test('the claude.ai login: only its access token is handed over, read with exactly these arguments', async () => {
  const token = fake('access')
  item('Claude Code-credentials', login(token, NOW + 8 * 3600 * 1000))
  item('Claude Code', fake('apikey')) // an old Console key: the login wins
  const s = await reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home })
  assert.deepEqual(s, { CLAUDE_CODE_OAUTH_TOKEN: token })
  assert.deepEqual(calls(), ['find-generic-password -a alice -w -s Claude Code-credentials'])
})

test('a login without an expiry date is used', async () => {
  const token = fake('access')
  item('Claude Code-credentials', JSON.stringify({ claudeAiOauth: { accessToken: token } }))
  assert.deepEqual(await reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home }), { CLAUDE_CODE_OAUTH_TOKEN: token })
})

test('with CLAUDE_CONFIG_DIR, its own Keychain entry is read', async () => {
  const env = { ...ENV, CLAUDE_CONFIG_DIR: path.join(root, 'cfg') }
  const token = fake('access')
  item(keychainNames(env).login, login(token, NOW + 3600 * 1000))
  item('Claude Code-credentials', login(fake('other'), NOW + 3600 * 1000))
  assert.deepEqual(await reviewerSignIn({ env, security, refresh: noRefresh, now, home }), { CLAUDE_CODE_OAUTH_TOKEN: token })
})

test('a login that runs out before a review could end is refreshed first, then used', async () => {
  const stale = fake('stale'); const fresh = fake('fresh')
  item('Claude Code-credentials', login(stale, NOW + SIGNIN_MIN_MS - 1000))
  let refreshed = 0
  const refresh = async (env) => {
    refreshed++
    assert.equal(env.USER, 'alice', 'the refresh runs with the reviewer\'s environment')
    item('Claude Code-credentials', login(fresh, NOW + 8 * 3600 * 1000))
  }
  assert.deepEqual(await reviewerSignIn({ env: ENV, security, refresh, now, home }), { CLAUDE_CODE_OAUTH_TOKEN: fresh })
  assert.equal(refreshed, 1)
  // Exactly at the limit: no refresh.
  item('Claude Code-credentials', login(fresh, NOW + SIGNIN_MIN_MS))
  assert.deepEqual(await reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home }), { CLAUDE_CODE_OAUTH_TOKEN: fresh })
})

test('a login that is still stale after the refresh is refused with a clear message, never shown', async () => {
  const stale = fake('stale')
  item('Claude Code-credentials', login(stale, NOW - 1000))
  let refreshed = 0
  const refresh = async () => { refreshed++ }
  const both = await Promise.allSettled([1, 2].map(() => reviewerSignIn({ env: ENV, security, refresh: async () => { await new Promise(resolve => setTimeout(resolve, 50)); return refresh() }, now, home })))
  assert.equal(refreshed, 1, 'reviews that start together share one refresh')
  for (const r of both) {
    assert.equal(r.status, 'rejected')
    assert.equal(r.reason.message, SIGNIN_STALE)
    assert.ok(!String(r.reason.stack).includes(stale))
  }
  // A refresh that fails outright ends the same way.
  await assert.rejects(reviewerSignIn({ env: ENV, security, refresh: async () => { throw new Error('boom') }, now, home }), { message: SIGNIN_STALE })
})

test('a Console API key in the Keychain is used when there is no claude.ai login', async () => {
  const key = fake('apikey')
  item('Claude Code', key)
  assert.deepEqual(await reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home }), { ANTHROPIC_API_KEY: key })
})

test('Claude Code\'s file fallback is read when the Keychain has no login', async () => {
  const token = fake('access')
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), login(token, NOW + 3600 * 1000))
  assert.deepEqual(await reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home }), { CLAUDE_CODE_OAUTH_TOKEN: token })
})

test('no sign-in, or one that cannot be read: refused, and the stored text never appears', async () => {
  await assert.rejects(reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home }), { message: SIGNIN_MISSING })
  const junk = 'not-json-' + fake('x')
  item('Claude Code-credentials', junk)
  await assert.rejects(reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home }), (e) => e.message === SIGNIN_MISSING && !e.message.includes(junk))
  // Claude Code moved part of a large entry elsewhere and the login is not in this one.
  item('Claude Code-credentials', JSON.stringify({ keychainOverflow: { slot: 'a', key: fake('k') }, mcpOAuth: {} }))
  await assert.rejects(reviewerSignIn({ env: ENV, security, refresh: noRefresh, now, home }), { message: SIGNIN_MISSING })
  // A security program that is missing altogether.
  await assert.rejects(reviewerSignIn({ env: ENV, security: path.join(root, 'nope'), refresh: noRefresh, now, home }), { message: SIGNIN_MISSING })
})

test('the refresh run is plain claude with a fixed prompt: no tools, no settings, no MCP', () => {
  assert.equal(REFRESH_ARGS[0], '-p')
  assert.equal(REFRESH_ARGS[REFRESH_ARGS.indexOf('--tools') + 1], '')
  for (const f of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(REFRESH_ARGS.includes(f), f)
  assert.equal(REFRESH_ARGS[REFRESH_ARGS.indexOf('--setting-sources') + 1], 'project')
  assert.equal(REFRESH_ARGS.at(-1), 'Reply with the single word OK.')
})
