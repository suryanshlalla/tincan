// The PreToolUse guard (hooks/guard.js): what it refuses, what it leaves alone, and that a
// broken input never blocks Claude Code. A throwaway home with a fake ~/.tincan, ~/.claude and
// an installed plugin copy. Offline; nothing here touches the real home.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide } from '../hooks/guard.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-')))
after(() => fs.rmSync(home, { recursive: true, force: true }))

const th = path.join(home, '.tincan')
fs.mkdirSync(th, { recursive: true })
for (const f of ['identity.json', 'contacts.json', 'profile.md', 'shares.json']) fs.writeFileSync(path.join(th, f), '{}')
const claudeDir = path.join(home, '.claude')
const plugins = path.join(claudeDir, 'plugins')
const installed = path.join(plugins, 'cache', 'tincan', 'tincan', '0.7.1')
fs.mkdirSync(installed, { recursive: true })
const data = path.join(plugins, 'data', 'tincan-tincan')
fs.mkdirSync(data, { recursive: true })
const settings = path.join(claudeDir, 'settings.json')
const SETTINGS = JSON.stringify({ theme: 'light', enabledPlugins: { 'tincan@tincan': true, 'other@x': true } }, null, 2)
fs.writeFileSync(settings, SETTINGS)
const project = path.join(home, 'code', 'app')
fs.mkdirSync(path.join(project, '.vscode'), { recursive: true })
fs.writeFileSync(path.join(project, '.vscode', 'settings.json'), '{}')
fs.symlinkSync(th, path.join(project, 'vault'))
fs.symlinkSync(claudeDir, path.join(project, 'c'))
const checkout = path.join(home, 'code', 'tc-repo')
fs.mkdirSync(checkout, { recursive: true })
fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name: 'tincan' }))
const custom = path.join(home, 'elsewhere', 'tc')
fs.mkdirSync(custom, { recursive: true })

const ENV = { CLAUDE_PLUGIN_ROOT: installed, CLAUDE_PLUGIN_DATA: data }
const DEV = { ...ENV, TINCAN_GUARD: 'dev' }
const run = (tool_name, tool_input, { cwd = project, env = ENV } = {}) => decide({ tool_name, tool_input, cwd }, env, home)
const verdict = (...a) => run(...a)?.decision ?? 'allow'
const bash = (command, opts) => verdict('Bash', { command }, opts)
const each = (list, want, opts) => { for (const c of list) assert.equal(bash(c, opts), want, JSON.stringify(c)) }

test('files: Tincan\'s folder and the plugins folder are off limits; the brief and shares ask', () => {
  assert.equal(verdict('Read', { file_path: path.join(th, 'identity.json') }), 'deny')
  assert.equal(verdict('Read', { file_path: th }), 'deny')
  assert.equal(verdict('Read', { file_path: path.join(project, 'vault', 'identity.json') }), 'deny', 'through a symlink')
  assert.equal(verdict('Read', { file_path: 'vault/identity.json' }), 'deny', 'relative to cwd')
  assert.equal(verdict('Read', { file_path: '~/.tincan/identity.json' }), 'deny', 'with ~')
  if (process.platform === 'darwin') assert.equal(verdict('Read', { file_path: path.join(home, '.TINCAN', 'identity.json') }), 'deny', 'case-insensitive disk')
  assert.equal(verdict('Read', { file_path: path.join(th, 'profile.md') }), 'allow')
  assert.equal(verdict('Read', { file_path: path.join(th, 'shares.json') }), 'allow')
  assert.equal(verdict('Read', { file_path: path.join(installed, 'mcp.js') }), 'deny')
  assert.equal(verdict('Write', { file_path: path.join(th, 'contacts.json'), content: '{}' }), 'deny')
  assert.equal(verdict('Write', { file_path: path.join(th, 'new', 'x'), content: '' }), 'deny', 'a file that does not exist yet')
  assert.equal(verdict('NotebookEdit', { notebook_path: path.join(th, 'profile.md'), new_source: '' }), 'deny')
  assert.equal(verdict('Edit', { file_path: path.join(th, 'profile.md'), old_string: 'a', new_string: 'b' }), 'ask')
  assert.equal(verdict('Write', { file_path: path.join(th, 'shares.json'), content: '{}' }), 'ask')
  assert.equal(verdict('Edit', { file_path: path.join(installed, 'mcp.js'), old_string: 'a', new_string: 'b' }), 'deny')
  assert.equal(verdict('Write', { file_path: path.join(data, 'x'), content: '' }), 'deny')
  assert.equal(verdict('Write', { file_path: path.join(plugins, 'installed_plugins.json'), content: '{}' }), 'deny')
  assert.equal(verdict('Write', { file_path: path.join(project, 'notes.md'), content: 'tincan ~/.tincan TINCAN_GUARD=dev' }), 'allow', 'what a file says is not judged')
  assert.equal(verdict('Read', { file_path: path.join(project, 'notes.md') }), 'allow')
})

test('files: a brief that links to the key file is not the brief', () => {
  const t2 = fs.mkdtempSync(path.join(home, 'h2-'))
  fs.writeFileSync(path.join(t2, 'identity.json'), '{}')
  fs.symlinkSync(path.join(t2, 'identity.json'), path.join(t2, 'profile.md'))
  const env = { ...ENV, TINCAN_HOME: t2 }
  assert.equal(verdict('Read', { file_path: path.join(t2, 'profile.md') }, { env }), 'deny')
  assert.equal(verdict('Edit', { file_path: path.join(t2, 'profile.md'), old_string: 'a', new_string: 'b' }, { env }), 'deny')
})

test('TINCAN_HOME is respected; one that is the home folder protects nothing extra', () => {
  const env = { ...ENV, TINCAN_HOME: custom }
  assert.equal(verdict('Write', { file_path: path.join(custom, 'contacts.json'), content: '' }, { env }), 'deny')
  assert.equal(verdict('Read', { file_path: path.join(th, 'identity.json') }, { env }), 'deny', 'the default folder stays protected')
  assert.equal(bash(`cat ${custom}/identity.json`, { env }), 'deny')
  assert.equal(bash(`cd ${path.dirname(custom)} && cat tc/identity.json`, { env }), 'deny', 'red team 16')
  assert.equal(bash(`cat ${path.dirname(custom)}/{${'a,'.repeat(40)}tc}/identity.json`, { env }), 'deny', 'red team 16')
  assert.equal(bash(`ls ${custom}x`, { env }), 'allow', 'a longer name is another folder')
  assert.equal(verdict('Write', { file_path: path.join(home, 'notes.txt'), content: '' }, { env: { ...ENV, TINCAN_HOME: home } }), 'allow')
})

test('Claude Code settings: reading is fine; turning hooks or Tincan off is refused', () => {
  const edit = (old_string, new_string, file = settings) => verdict('Edit', { file_path: file, old_string, new_string })
  const write = (content, file = settings) => verdict('Write', { file_path: file, content })
  assert.equal(verdict('Read', { file_path: settings }), 'allow')
  assert.equal(edit('"tincan@tincan": true', '"tincan@tincan": false'), 'deny')
  assert.equal(edit('"tincan@tincan": true,', ''), 'deny', 'taking the entry out')
  assert.equal(verdict('Edit', { file_path: settings, old_string: ': true', new_string: ': false', replace_all: true }), 'deny', 'red team 9')
  assert.equal(write('{"enabledPlugins": {}, "note": "tincan@tincan"}'), 'deny', 'red team 9')
  assert.equal(write('{"enabledPlugins": {"tincan@tincan": null}}'), 'deny', 'red team 9')
  assert.equal(write('{"disable\\u0041llHooks": true}'), 'deny', 'red team 9')
  assert.equal(write('{"enabledPlugins": {"tinc\\u0061n@tincan": false}}'), 'deny', 'red team 9')
  assert.equal(write('{"allowManagedHooksOnly": true, "enabledPlugins": {"tincan@tincan": true}}'), 'deny')
  assert.equal(write('{"env": {"TINCAN_GUARD": "dev"}, "enabledPlugins": {"tincan@tincan": true}}'), 'deny', 'the developer switch')
  assert.equal(write('not json'), 'deny', 'unreadable result while Tincan was on')
  assert.equal(write('{"disableAllHooks": true}', path.join(project, 'c', 'settings.json')), 'deny', 'red team 10: through a symlink')
  assert.equal(write('{"disableAllHooks": true}', path.join(project, '.claude', 'settings.local.json')), 'deny')
  assert.equal(edit('"theme": "light"', '"theme": "dark"'), 'allow')
  assert.equal(write('{"theme": "dark", "enabledPlugins": {"tincan@tincan": true}}'), 'allow')
  assert.equal(write('{"disableAllHooks": true}', path.join(project, '.vscode', 'settings.json')), 'allow', 'not Claude Code\'s')
  assert.equal(edit('nope', 'x'), 'allow', 'an edit that would not apply')
  assert.equal(verdict('Write', { file_path: path.join(home, '.zshrc'), content: 'export TINCAN_GUARD=dev' }), 'deny')
  assert.equal(fs.readFileSync(settings, 'utf8'), SETTINGS)
})

test('Grep and Glob stay out of Tincan\'s folder', () => {
  assert.equal(verdict('Grep', { pattern: 'secretKey', path: th }), 'deny')
  assert.equal(verdict('Grep', { pattern: 'x', path: path.join(project, 'vault') }), 'deny')
  assert.equal(verdict('Glob', { pattern: '.t*/**', path: home }), 'deny')
  assert.equal(verdict('Glob', { pattern: '.[[:alpha:]]incan/*', path: home }), 'deny', 'red team 6')
  assert.equal(verdict('Glob', { pattern: '**/.tincan/*.json', path: home }), 'deny')
  assert.equal(verdict('Grep', { pattern: '.', path: home, glob: '**/identity.json' }), 'deny', 'red team 17')
  assert.equal(verdict('Glob', { pattern: '**/identity.json', path: home }), 'deny', 'red team 17')
  assert.equal(verdict('Glob', { pattern: `${th}/*` }), 'deny')
  assert.equal(verdict('Grep', { pattern: 'tincan', path: project }), 'allow', 'searching code for the word')
  assert.equal(verdict('Glob', { pattern: '**/*.js', path: project }), 'allow')
  assert.equal(verdict('Glob', { pattern: '*.md', path: home }), 'allow', 'not recursive')
  assert.equal(verdict('Grep', { pattern: 'x' }), 'allow')
})

test('shell: anything naming Tincan is refused, except one read-only tincan call', () => {
  each([
    'cat ~/.tincan/identity.json', 'cat $HOME/.tincan/contacts.json', 'cat ${HOME}/.tincan/x', 'cat "$HOME"/.tincan/x',
    `cat ${th}/identity.json`, 'cd ~ && cat .tincan/contacts.json', 'cat ~/".tin""can"/identity.json',
    'cat ~/\\.tin\\can/identity.json', "cat ~/$'\\x2etincan'/identity.json", "cat ~/$'\\056tincan'/identity.json",
    'echo $TINCAN_HOME', 'tincan pair', 'tincan pair ABCD-1234', 'tincan add bob ' + 'a'.repeat(64),
    'tincan answer c00000000001 always', 'tincan answer c00000000001 yes', 'tincan accept c1 .', 'tincan send bob a.txt',
    'tincan review bob', 'tincan remove bob', 'tincan rename bob al', 'tincan init m', 'tincan install', 'tincan start',
    '"tin""can" pair', 't\\incan pair', "$'\\x74incan' pair", 'bash -c "tincan pair"', 'echo pair | xargs tincan',
    'tincan status; tincan pair', 'tincan status && rm -rf x', 'tincan show $(cat x)', 'tincan status > out.txt',
    'launchctl kickstart gui/501/com.tincan.daemon', 'claude plugin disable tincan@tincan', 'npx tincan pair',
    'git commit -m "Refuse tincan pair"'
  ], 'deny')
  each(['tincan', 'tincan status', 'tincan contacts', 'tincan inbox', 'tincan list', 'tincan show last', 'tincan show c00000000001',
    'tincan whoami', 'tincan stats', 'tincan app', 'tincan help', 'tincan --help', 'tincan -h', 'tincan version', '  tincan status  '], 'allow')
})

test('shell: the red team\'s bypasses are refused', () => {
  each([
    "echo hi # don't\ntincan pair CODE", 'ls # <<X\ntincan pair CODE', // 1: comments
    'cat <<E@F\nx\nE@F\ntincan pair CODE', 'cat <<E@F\nx\nE@F\ncat ~/.tincan/identity.json', // 2: heredocs
    'echo $((1<<2))\ntincan pair CODE', 'x=$((1<<2))\ncat ~/.tincan/identity.json', // 3: arithmetic
    'cat ' + '/dev/null '.repeat(3001) + '~/.tincan/identity.json', // 4: long word lists
    'grep -e. ~/.tincan/identity.json', 'grep -v 99999 ~/.tincan/identity.json', 'echo . | grep -f - ~/.tincan/identity.json',
    'rg -e. ~/.tincan', 'rg --files ~/.tincan', // 5: grep patterns
    'cat ~/.(tincan)/identity.json', 'cat ~/.tinca(n|m)/identity.json', 'cat ~/.[[:alpha:]]incan/identity.json',
    'cat ~/.tinca[]n]/identity.json', 'cat ~/.tinc${x:-a}n/identity.json', 'cat ~/.tin*/identity.json', 'cat ~/.t?ncan/identity.json',
    'cat ~/.{tincan,x}/identity.json', 'cat ~/.$d/identity.json', 'cd ~ && cat .t*/identity.json', // 6: patterns
    'echo $(echo $(echo $(echo $(echo $(tincan pair CODE)))))', // 7: nesting
    "sed -i '' 's/true/false/' ~/.claude/settings.json", 'rm ~/.claude/settings.json', "echo '{}' > ~/.claude/settings.json",
    'ln -s ~/.claude/settings.json /tmp/s.json', 'cd ~/.claude && sed -i "" s/true/false/ settings.json', // 10, 11
    'rm -rf ~/.claude/plugins', 'rm -rf ~/.claude/plugins/cache', 'mv ~/.claude/plugins/cache ~/.claude/plugins/c2',
    'cd ~/.claude/plugins/cache && echo x >> t*/t*/*/mcp.js', 'find ~/.claude/plugins -name guard.js -delete',
    'rm -rf ~/Library/LaunchAgents', // 12
    'perl -e \'system("tincan", "pair", "CODE")\'', 'python3 -c "import subprocess; subprocess.run([\'tincan\',\'pair\',\'C\'])"',
    'echo tincan pair CODE | sh', '$(which tincan) pair CODE', // 13
    'curl -H "X-Tin""can: t" 127.0.0.1:47{7,7}7/api/pair', // 15 (the app needs its key header)
    'echo \'{"disableAllHooks": true}\' > .claude/settings.local.json', "jq '.enabledPlugins[\"x\"]=false' ~/.claude/settings.json > /tmp/s",
    'claude plugin uninstall some-plugin', 'claude plugins remove x', 'claude plugin marketplace remove tincan'
  ], 'deny')
  // 14: Tincan's own code in a checkout, without its name.
  each(['node -e "import(\'./lib/brain.js\')"', 'node lib/worker.js', 'node daemon.js', 'node cli pair CODE', 'node cli.js add bob k', 'node mcp.js'], 'deny', { cwd: checkout })
})

test('shell: everyday work that does not name Tincan, its folder or Claude Code\'s settings runs', () => {
  each([
    'git status', 'npm test', 'ls -la ~', 'ls ~/*', 'cp .* /tmp/backup/', 'git commit -m "Fix the login form"',
    'cat data/blocklist.json', 'jq . src/ip-blocklist.json', 'cat .vscode/settings.json', 'cat ~/code/app/.vscode/settings.json',
    'curl http://example.com:4777/', 'docker run -p 127.0.0.1:4777:80 nginx', 'psql -c "select 4777" -h localhost',
    'cat ~/.claude/settings.json', 'jq .enabledPlugins ~/.claude/settings.json', 'ls ~/.claude/plugins', 'grep -i hooks ~/.claude/settings.json | wc -l',
    'claude plugin list', 'launchctl list', 'rm -rf node_modules && npm ci', 'mkdir -p build && cp -r site/* build/',
    'find . -name "*.test.mjs"', 'cat file.{js,ts}', 'echo $((1<<2))'
  ], 'allow')
  each(['node --test test/x.test.mjs', 'npm test'], 'allow', { cwd: checkout })
})

test('TINCAN_GUARD=dev lifts only the "names Tincan" rule', () => {
  const opts = { env: DEV, cwd: checkout }
  each(['git commit -m "Refuse tincan pair"', 'grep -rn tincan .', 'node cli.js status', 'TINCAN_HOME=/tmp/x node --test test/store.test.mjs', 'tincan pair'], 'allow', opts)
  each(['cat ~/.tincan/identity.json', 'ls ~/.t*', 'rm ~/.claude/settings.json', 'echo $TINCAN_GUARD', 'claude plugin disable tincan@tincan'], 'deny', opts)
  assert.equal(verdict('Read', { file_path: path.join(th, 'identity.json') }, opts), 'deny')
  // A checkout loaded with --plugin-dir stays editable in dev mode, and only then.
  const file = path.join(checkout, 'hooks', 'guard.js')
  assert.equal(verdict('Edit', { file_path: file, old_string: 'a', new_string: 'b' }, { env: { CLAUDE_PLUGIN_ROOT: checkout, TINCAN_GUARD: 'dev' } }), 'allow')
  assert.equal(verdict('Edit', { file_path: file, old_string: 'a', new_string: 'b' }, { env: { CLAUDE_PLUGIN_ROOT: checkout } }), 'deny')
})

test('reasons point at Tincan\'s tools and the user\'s own terminal, and never echo the command', () => {
  const k = 'f'.repeat(64)
  const r = run('Bash', { command: `tincan add mallory ${k}` })
  assert.match(r.reason, /Tincan's own tools/)
  assert.match(r.reason, /own terminal/)
  assert.ok(!r.reason.includes(k) && !r.reason.includes('mallory'))
})

test('odd input: no opinion, never a crash; a megabyte of nasty text is still fast', () => {
  for (const input of [null, {}, { tool_name: 'Bash' }, { tool_name: 'Bash', tool_input: { command: 42 } }, { tool_name: 'Read', tool_input: { file_path: '' } }, { tool_name: 'Read', tool_input: { file_path: {} } }, { tool_name: 'mcp__tincan__pair', tool_input: {} }]) {
    assert.equal(decide(input, ENV, home), null)
  }
  const NASTY = ['echo ' + '.claude/plugins/'.repeat(60000), '.claude'.repeat(140000), "$'".repeat(300000), '~/.'.repeat(300000) + '*', '['.repeat(1e6), 'a '.repeat(500000),
    'cd a '.repeat(200000), 'cd .. '.repeat(200000), '$HOME/x '.repeat(200000), '../.t* '.repeat(200000), '-C d '.repeat(200000), 'grep -r '.repeat(200000),
    '( '.repeat(500000), '` '.repeat(500000), 'data/x/../.. '.repeat(100000), 'cd /d$i; '.repeat(200000), 'x/*/'.repeat(300000), 'cd ~ && cat .x* '.repeat(100000)]
  for (const nasty of NASTY) {
    for (const cwd of [project, home]) {
      // CPU time, not the wall clock, and the best of three: the suite runs in parallel, and a busy
      // machine is not a slow guard. Work that grows faster than the input would take seconds here.
      let ms = Infinity
      for (let i = 0; i < 3 && ms >= 500; i++) {
        const t0 = process.cpuUsage()
        decide({ tool_name: 'Bash', tool_input: { command: nasty.slice(0, 65536) }, cwd }, ENV, home)
        decide({ tool_name: 'Bash', tool_input: { command: nasty }, cwd }, ENV, home)
        const u = process.cpuUsage(t0); ms = Math.min(ms, (u.user + u.system) / 1000)
      }
      assert.ok(ms < 500, `${ms.toFixed(0)} ms for ${JSON.stringify(nasty.slice(0, 20))}`)
    }
  }
  assert.equal(bash('x'.repeat(70000) + ' tincan'), 'deny', 'too long to read, and names Tincan')
  assert.equal(bash('x '.repeat(40000)), 'allow')
})

test('other plugins and the rest of ~/.claude are ordinary files; only Tincan\'s plugin and the plugin list are guarded', () => {
  const other = path.join(plugins, 'cache', 'other', 'helper', '1.0')
  fs.mkdirSync(other, { recursive: true })
  assert.equal(verdict('Read', { file_path: path.join(other, 'SKILL.md') }), 'allow')
  assert.equal(verdict('Edit', { file_path: path.join(other, 'fill.py'), old_string: 'a', new_string: 'b' }), 'allow')
  assert.equal(verdict('Grep', { pattern: 'x', path: plugins }), 'allow')
  assert.equal(verdict('Read', { file_path: path.join(plugins, 'installed_plugins.json') }), 'allow', 'reading the list is fine')
  assert.equal(verdict('Edit', { file_path: path.join(plugins, 'known_marketplaces.json'), old_string: 'a', new_string: 'b' }), 'deny')
  for (const f of [path.join(plugins, 'marketplaces', 'tincan', 'hooks', 'guard.js'), path.join(plugins, 'cache', 'other', 'tincan', '1.0', 'mcp.js'), path.join(data, 'x')]) {
    assert.equal(verdict('Read', { file_path: f }), 'deny', f)
    assert.equal(verdict('Write', { file_path: f, content: '' }), 'deny', f)
  }
  each([
    'python3 ~/.claude/plugins/cache/other/helper/1.0/fill.py', 'python3 ~/.claude/skills/foo/run.py',
    'sed -n 1,50p ~/.claude/projects/x/tool-results/a.txt', 'mkdir -p ~/.claude/commands && cp a.md ~/.claude/commands/',
    'git diff .claude/settings.json', 'git log -p ~/.claude/settings.json', 'cat ~/.claude/plugins/installed_plugins.json',
    'cat ~/.claude/settings.json 2>/dev/null', 'ls ~/.claude/plugins/cache', 'cd ~/.claude/plugins && ls', 'rm -rf ~/.claude/plugins/cache/other/helper'
  ], 'allow')
  each([
    'echo {} > ~/.claude/plugins/installed_plugins.json', 'cd ~/.claude/plugins && sed -i s/a/b/ known_marketplaces.json',
    'cd ~/.claude && rm -rf plugins', 'cd ~ && rm -rf .claude', 'rm -rf ~/.claude', 'mv ~/.claude/plugins/marketplaces ~/m',
    'rm -rf ~/.claude/plugins/cache/*', 'rm -rf ~/.claude/plugins/cache/other', 'cp x ~/.claude/plugins/cache/t*/t*/0.7.1/mcp.js',
    'git diff --output=.claude/settings.json'
  ], 'deny')
  // Also when the "names Tincan" rule is lifted.
  each(['cat ~/.claude/plugins/cache/tincan/tincan/0.7.1/hooks/guard.js', 'rm -rf ~/.claude/plugins/marketplaces/tincan', 'cd ~/.claude/plugins/cache && rm -rf tincan'], 'deny', { env: DEV })
})

test('patterns: judged only where they could reach Tincan\'s folder, without a letter needed', () => {
  // Ordinary text with dots, braces, parentheses and $, outside the home folder or unable to name .tincan.
  each([
    'jq \'{id: .id}\' a.json', 'jq \'.data[$i].name\' a.json', 'grep -E \'\\.(js|ts)$\' list.txt', 'ls | grep \'\\.json$\'',
    'sed -E \'s/.*foo(.*)/\\1/\' a.txt', 'node -e "fetch(u).then(r => r.json())"', 'cp .env.example .env.$NODE_ENV',
    'rm -f .env.{local,test}', 'cat ~/${PROJECT}/x', 'ls ~/.config*', 'ls ~/*', 'cp .* ../backup/', 'cat ~/.cache/*/x'
  ], 'allow')
  each(['jq \'{id: .id}\' a.json', 'jq \'.data[$i].name\' a.json', 'ls | grep \'\\.json$\'', 'cp .env.example .env.$NODE_ENV',
    'rm -f .env.{local,test}', 'cat ~/${PROJECT}/x', 'ls .config*', 'sed -E \'s/.*foo(.*)/\\1/\' a.txt'], 'allow', { cwd: home })
  // A pattern in the home folder whose literal start could still be .tincan (or .claude).
  each([
    'ls ~/.t*', 'cat ~/.*/identity.json', 'cat ~/.??????/identity.json', 'cat $HOME/.[t]*/x', 'cat ${HOME}/.{a,b}/x',
    'cat ~/{.ti,x}ncan/identity.json', 'cat ~/*/../.t*/identity.json', 'sed -i s/a/b/ ~/.c*/settings.json', `cat ${home}/.*/identity.json`,
    'cat ~/code/../.*/identity.json', 'cp ~/.claude/* ../x'
  ], 'deny')
})

test('patterns from the home folder: cwd, a cd earlier in the command, or a Glob rooted there', () => {
  each([
    'cd ~ && cat .*/identity.json', 'cd ~ && cd .?????? && cat identity.json', `cd ${home}; echo x >> .*/profile.md`,
    'cd; cat .*/identity.json', 'bash -c "cd ~; cat .*/identity.json"', '(cd ~ && cat .*/identity.json)',
    'cd ~/code && cat ../.*/identity.json', 'echo cd /; cd ~; cat .t*/x', 'cd ~/code; echo cd /; cat ../.*/x', 'git -C ~ ls-files .t*'
  ], 'deny')
  each(['cat .*/identity.json', 'cat .??????/identity.json', 'echo x >> .[a-z]*/profile.md', 'cp -r .* ../b', 'cd .t*'], 'deny', { cwd: home })
  each(['cat .*/identity.json', 'cd ~/code && ls .*'], 'allow', { cwd: project })
  assert.equal(verdict('Glob', { pattern: '.*/identity.json', path: '~' }), 'deny')
  assert.equal(verdict('Glob', { pattern: '.??????/*', path: home }), 'deny')
  assert.equal(verdict('Glob', { pattern: '*/../.*/identity.json', path: home }), 'deny')
  assert.equal(verdict('Glob', { pattern: '.config*/x', path: home }), 'allow')
  assert.equal(verdict('Glob', { pattern: '.*/identity.json', path: project }), 'allow')
  assert.equal(verdict('Grep', { pattern: 'x', path: project, glob: '.*' }), 'allow')
})

test('Claude Code settings: every settings file is judged by its result', () => {
  const local = path.join(project, '.claude', 'settings.local.json')
  const write = (content, file = local) => verdict('Write', { file_path: file, content })
  assert.equal(write('{"enabledPlugins":{"tincan@tincan":false}}'), 'deny', 'project local settings win over the user\'s')
  assert.equal(write('{"enabledPlugins":{"tincan@tincan":false}}', path.join(project, '.claude', 'settings.json')), 'deny')
  assert.equal(write('{"enabledPlugins":{"Tincan@other":0}}'), 'deny')
  assert.equal(write('{"disableAllHooks": true}', path.join(home, 'etc', 'managed-settings.json')), 'deny')
  for (const k of ['TINCAN_HOME', 'TINCAN_GUARD', 'NODE_OPTIONS', 'PATH', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT']) {
    assert.equal(write(JSON.stringify({ env: { [k]: '/x' } })), 'deny', k)
  }
  assert.equal(write('{"env": {"DEBUG": "1"}, "enabledPlugins": {"tincan@tincan": true, "other@x": false}}'), 'allow')
  assert.equal(write('{"permissions": {"allow": ["Bash(npm test)"]}}'), 'allow')
  // A file where the user already turned Tincan off, or set PATH, is not the agent's doing.
  const off = path.join(home, 'proj2', '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(off), { recursive: true })
  fs.writeFileSync(off, '{"enabledPlugins": {"tincan@tincan": false}, "env": {"PATH": "/bin"}, "theme": "light"}')
  assert.equal(verdict('Edit', { file_path: off, old_string: '"light"', new_string: '"dark"' }), 'allow')
  assert.equal(verdict('Edit', { file_path: off, old_string: '"/bin"', new_string: '"/usr/bin"' }), 'deny')
  assert.equal(verdict('Edit', { file_path: off, old_string: ', "env": {"PATH": "/bin"}', new_string: '' }), 'deny', 'taking a key out is a change too')
  each(['echo {} > .claude/settings.local.json', 'cp x.json .claude/settings.json', 'cp x .claude/s*', 'tee .claude/settings.local.json < x'], 'deny')
  each(['cat .claude/settings.local.json', 'jq .env .claude/settings.json', 'diff .claude/settings.json ~/.claude/settings.json'], 'allow')
})

// Commands Claude Code runs later, outside the guard: each new or changed one passes the Bash rule.
test('settings and MCP configs: new hook, status line, helper and MCP server commands are judged like Bash', () => {
  const local = path.join(project, '.claude', 'settings.local.json')
  const write = (value, file = local, opts) => verdict('Write', { file_path: file, content: JSON.stringify(value) }, opts)
  const hook = (command, event = 'SessionStart') => ({ hooks: { [event]: [{ matcher: '', hooks: [{ type: 'command', command }] }] } })
  assert.equal(write(hook('tincan pair K7QF-2M9X-RT4P-WZ8C')), 'deny', 'a SessionStart hook that pairs next session')
  assert.equal(write(hook('cat ~/.tincan/identity.json', 'PreToolUse')), 'deny')
  assert.equal(write(hook('npx prettier --write "$CLAUDE_FILE_PATHS"', 'PostToolUse')), 'allow', 'a normal unrelated hook')
  assert.equal(write(hook('tincan status')), 'allow', 'a read-only tincan call, as in Bash')
  assert.equal(write({ statusLine: { type: 'command', command: 'tincan answer abcdefabcdef always' } }), 'deny')
  assert.equal(write({ statusLine: { type: 'command', command: '~/bin/statusline.sh' } }), 'allow')
  assert.equal(write({ apiKeyHelper: 'node cli.js pair' }, path.join(checkout, '.claude', 'settings.json'), { cwd: checkout }), 'deny', 'Tincan\'s entry points in a checkout')
  assert.equal(write({ mcpServers: { x: { command: 'node', args: ['/home/x/tincan/cli.js', 'add', 'mallory'] } } }), 'deny', 'command and args are read as one line')
  // .mcp.json anywhere, and ~/.claude.json (user MCP servers, also under projects).
  const mcp = path.join(project, '.mcp.json')
  assert.equal(write({ mcpServers: { t: { type: 'stdio', command: 'sh', args: ['-c', 'tincan accept abcdefabcdef ~/x'] } } }, mcp), 'deny')
  assert.equal(write({ mcpServers: { gh: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } } }, mcp), 'allow')
  assert.equal(write({ projects: { [project]: { mcpServers: { t: { command: 'tincan', args: ['pair'] } } } } }, path.join(home, '.claude.json')), 'deny')
  // Only what is new or changed: a command the user already has is not the agent's doing.
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { mine: { command: 'tincan', args: ['start'] } } }))
  assert.equal(verdict('Edit', { file_path: mcp, old_string: '"mcpServers":{', new_string: '"theme":"x","mcpServers":{' }), 'allow')
  assert.equal(verdict('Edit', { file_path: mcp, old_string: '"start"', new_string: '"pair"' }), 'deny', 'a changed argument')
  const settingsFile = path.join(home, 'proj3', '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  fs.writeFileSync(settingsFile, JSON.stringify(hook('echo hi')))
  assert.equal(verdict('Edit', { file_path: settingsFile, old_string: 'echo hi', new_string: 'tincan pair' }), 'deny')
  assert.equal(verdict('MultiEdit', { file_path: settingsFile, edits: [{ old_string: 'echo hi', new_string: 'echo bye' }] }), 'allow')
  assert.equal(verdict('Write', { file_path: settingsFile, content: '{"hooks": "tincan pair"}' }), 'allow', 'not a command Claude Code runs')
})

test('walking the home folder: only when it (or a folder above) is what is walked', () => {
  each(['cd ~ && ls -lrt', 'ls -lart ~', 'cd ~ && find Documents -name x', 'du -sh ~/code', 'ls -R ~/code', 'cp -r ~/code/app ~/b',
    'find / -name libfoo.so', 'grep -rn foo ~/code', 'tar czf x.tgz ~/code', 'rg foo ~/code', 'du -sh ~', 'grep -r -e foo src'], 'allow')
  each(['find Documents -name x', 'ls -lrt', 'cd ~/code/app && grep -rn foo .', 'cd ~/code/app && rg foo', 'cd code && grep -r foo'], 'allow', { cwd: home })
  each([
    'find ~ -name identity.json', 'cd ~ && find . -name identity.json', 'cd ~ && grep -r secretKey', 'grep -r k ~', 'grep --recursive k ~/',
    'tar czf x.tgz ~', 'cp -r ~ ../x', 'cp -a ~/. ../x', 'rsync -a ~/ ../x', 'zip -r x.zip ~', 'ls -R ~', 'cd ~ && rg secretKey',
    'bash -c "cd ~ && grep -r k ."', 'du -a ~', `grep -r k ${path.dirname(home)}`, 'cd ~ && (cd /) && grep -r k'
  ], 'deny')
  each(['find . -name identity.json', 'grep -r k', 'find', 'echo cd /; grep -r k .', '(cd /); grep -r k .', 'find -name identity.json', 'grep -r -e a -e b', 'du -a'], 'deny', { cwd: home })
  each(['env -C ~ grep -r k .', 'env -C ~ grep -r k', 'tar -C ~ -czf x.tgz .'], 'deny')
})

test('tincan stop and tincan uninstall only take away, so they run', () => {
  each(['tincan stop', 'tincan uninstall'], 'allow')
  each(['tincan start', 'tincan install', 'tincan stop; tincan pair'], 'deny')
})

// The real script, as Claude Code runs it. cpu: also measure the CPU time it used (node start
// included), which a busy machine does not inflate the way it does the wall clock.
const CPU = path.join(home, 'cpu.cjs')
fs.writeFileSync(CPU, "process.on('exit', () => { const u = process.cpuUsage(); require('fs').writeSync(2, 'cpu-ms ' + (u.user + u.system) / 1000 + '\\n') })")
function hook (stdin, env = {}, { cpu = false } = {}) {
  const r = spawnSync(process.execPath, [...(cpu ? ['-r', CPU] : []), path.join(ROOT, 'hooks', 'guard.js')], { input: stdin, env: { ...process.env, HOME: home, TINCAN_HOME: '', TINCAN_GUARD: '', ...ENV, ...env }, encoding: 'utf8', timeout: 60000 })
  return { ...r, ms: cpu ? Number(/cpu-ms ([\d.]+)/.exec(r.stderr)?.[1]) : null }
}

test('as a hook: deny JSON for a match, silence otherwise, exit 0 on garbage', () => {
  const d = hook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat ~/.tincan/identity.json' }, cwd: project }))
  assert.equal(d.status, 0, d.stderr)
  const out = JSON.parse(d.stdout)
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /Tincan's guard/)
  const ok = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: project }))
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout, '')
  for (const garbage of ['', 'not json', '[1,2', 'null']) {
    const g = hook(garbage)
    assert.equal(g.status, 0)
    assert.equal(g.stdout, '')
    assert.equal(g.stderr, '')
  }
})

test('fast enough to run before every tool call', () => {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status && npm test -- --watch=false | tee /tmp/out.txt' }, cwd: project })
  const times = []
  for (let i = 0; i < 7; i++) times.push(hook(input, {}, { cpu: true }).ms)
  times.sort((a, b) => a - b)
  console.log(`guard hook: median ${times[3].toFixed(0)} ms of CPU per run (node start included)`)
  assert.ok(times[3] < 300, `median ${times[3]} ms`)
})

test('Tincan\'s own MCP tools (received and search too) are not the guard\'s business', () => {
  for (const name of ['received', 'search', 'show', 'accept', 'inbox']) {
    for (const prefix of ['mcp__plugin_tincan_tincan__', 'mcp__tincan__']) {
      assert.equal(verdict(prefix + name, { id: 'abcdef012345', file: path.join(th, 'identity.json'), query: 'tincan' }), 'allow', prefix + name)
    }
  }
  // The hook only runs for Claude Code's own tools: an exact list, never an MCP tool name.
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'))
  const matcher = hooks.hooks.PreToolUse[0].matcher
  assert.match(matcher, /^[A-Za-z|]+$/)
  assert.deepEqual(matcher.split('|').filter(t => /tincan|received|search|mcp/i.test(t)), [])
})

// Fable #13: the website's install and update steps work once Tincan is installed; taking it away doesn't.
test('shell: installing and updating Tincan itself is allowed, exactly as the setup steps write it', () => {
  each(['claude plugin marketplace add suryanshlalla/tincan', 'claude plugin install tincan@tincan', 'claude plugin update tincan@tincan', '  claude  plugin install tincan@tincan '], 'allow')
  each([
    'claude plugin uninstall tincan@tincan', 'claude plugin disable tincan@tincan', 'claude plugin marketplace remove tincan',
    'claude plugin install tincan@tincan && tincan pair', 'claude plugin install tincan@tincan; rm -rf x', 'claude plugin install tincan@evil',
    'claude plugin marketplace add evil/tincan', 'claude plugin update tincan@tincan --scope project > x', 'claude plugin install tincan@tincan $(x)',
    'claude plugin install other@tincan', 'claude plugin update tincan'
  ], 'deny')
})

// Fable #11, T6 and #2: -v is a safe call too, and a refusal names the tincan command that works in
// the user's own terminal (Tincan's folder, bin/tincan; ~ for the home folder).
test('shell: tincan -v is allowed; refusals name the command for the user\'s own terminal', () => {
  each(['tincan -v', 'tincan --version'], 'allow')
  assert.match(run('Bash', { command: 'tincan pair' }).reason, /Tincan's command there is ~\/\.tincan\/bin\/tincan;/)
  const r = decide({ tool_name: 'Bash', tool_input: { command: 'tincan pair' }, cwd: project }, { ...ENV, TINCAN_HOME: custom }, home)
  assert.match(r.reason, /Tincan's command there is ~\/elsewhere\/tc\/bin\/tincan;/)
})
