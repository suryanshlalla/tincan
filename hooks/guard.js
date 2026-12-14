#!/usr/bin/env node
// PreToolUse hook: keep the main agent from going around Tincan's confirmation dialogs.
//
// Tincan asks the user (a Claude Code dialog, or a typed yes in a real terminal) before anything
// that adds trust. An agent with shell or file tools could skip that: write Tincan's folder, run
// the `tincan` command, edit the installed plugin, or turn the plugin or its hooks off. This hook
// refuses those tool calls, in every permission mode, bypass included.
//
// It is deliberately not a shell parser. A shell command that says "tincan" anywhere is refused,
// except a single read-only `tincan` call (or `stop`/`uninstall`, which only take away); a pattern
// that could reach Tincan's folder or plugin from the folder it starts in is refused; so are
// changes to Claude Code's settings and Tincan's plugin. Everything else, other plugins included,
// is left alone. A command that builds a name at run time (base64, joined variables) can still get
// by: the wall that holds is not letting an agent that talks to other people's agents run shell
// commands without asking.
//
// Only node's built-ins; linear work on the input. Input it can't parse: allow (never brick Claude
// Code). Reasons are fixed text; nothing from the command or a file is echoed.
// TINCAN_GUARD=dev (set by a person working on Tincan, in their own shell) lifts only the
// "says tincan" shell rule, and leaves a Tincan checkout loaded with --plugin-dir editable.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

const FOLD = process.platform === 'darwin' || process.platform === 'win32' // case-insensitive disks
const fold = (p) => FOLD ? p.toLowerCase() : p
// cli: Tincan's `tincan` command for the user's own terminal (its folder's bin/tincan; the plugin's
// copy is only on Claude Code's PATH), with ~ for the home folder.
const TAIL = (cli = '~/.tincan/bin/tincan') => ` Use Tincan's own tools instead; anything that adds trust asks the user in Tincan's dialog. If the user really wants this, they can run it in their own terminal, outside Claude Code (Tincan's command there is ${cli}; people working on Tincan itself can set TINCAN_GUARD=dev in their own shell).`
const WHY = {
  home: 'Tincan\'s guard: Tincan\'s data folder holds this machine\'s secret key, friends and "always" rules, and text from friends\' agents; it is used only through Tincan.',
  shell: 'Tincan\'s guard: shell commands that name Tincan are not run from inside Claude Code, except a single read-only call such as `tincan status`.',
  disguise: 'Tincan\'s guard: a folder named by a pattern or a variable could be Tincan\'s; name folders plainly.',
  plugin: 'Tincan\'s guard: Claude Code\'s settings and plugin list, and Tincan\'s plugin, are not changed from inside Claude Code.',
  command: 'Tincan\'s guard: a hook, status line, helper or MCP server command in Claude Code\'s settings or an MCP config runs later like a shell command, and this one would be refused as one.'
}
// The brief and the shares file: the user edits them through Claude on purpose (/tincan:brief,
// /tincan:share). Reading is fine; writing asks the user.
const ASK = {
  'profile.md': 'Tincan: Claude wants to change your brief (what your agent may share with friends\' agents and agree to). Allow only if you asked for this change yourself.',
  'shares.json': 'Tincan: Claude wants to change which folders friends\' agents may ask about. Allow only if you asked for this change yourself.'
}
// Read-only calls, and the two that only take away (stop the agent, remove the login item).
// Every one is a command of cli.js (test/guard.test.mjs checks).
export const SAFE_COMMANDS = ['status', 'contacts', 'inbox', 'list', 'show', 'whoami', 'stats', 'app', 'help', '--help', '-h', 'version', '--version', '-v', 'stop', 'uninstall']
const SAFE_CLI = new RegExp(`^ *tincan( +(${SAFE_COMMANDS.join('|')})( +[A-Za-z0-9_.:@/+-]+)?)? *$`)
// Installing and updating Tincan itself (the website's setup steps), exactly as written there.
// Taking it away (uninstall, disable, remove) stays refused.
const SAFE_PLUGIN = /^ *claude +plugin +(marketplace +add +suryanshlalla\/tincan|install +tincan@tincan|update +tincan@tincan) *$/
const READ_ONLY_TOOLS = new Set(['cat', 'head', 'tail', 'less', 'jq', 'grep', 'egrep', 'rg', 'wc', 'ls', 'stat', 'file', 'diff', 'cmp', 'cd', 'pushd'])
const READ_ONLY_GIT = new Set(['diff', 'log', 'show', 'status', 'blame'])
// Text that means Claude Code's plugin list, hook switches or login items: plain reads only.
const CLAUDE_TEXT = ['installed_plugins', 'known_marketplaces', 'disableallhooks', 'allowmanagedhooksonly', 'enabledplugins', 'managed-settings', 'library/launchagents']
const PLUGIN_INDEX = ['installed_plugins.json', 'known_marketplaces.json']
// Settings keys that would turn Tincan or its guard off, or run something else in its place.
const ENV_KEYS = ['TINCAN_HOME', 'TINCAN_GUARD', 'NODE_OPTIONS', 'PATH', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT']

// ---------- paths ----------

function real (p, depth = 0) {
  try { return fs.realpathSync.native(p) } catch {}
  const parent = path.dirname(p)
  return parent === p || depth > 64 ? p : path.join(real(parent, depth + 1), path.basename(p))
}
function inside (child, parent) {
  const r = path.relative(fold(parent), fold(child))
  return r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r))
}
// Lowercased absolute paths (the shell side compares lowercased text).
const under = (p, dir) => p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/')
const expandHome = (p, home) => p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p
const both = (p) => [...new Set([path.resolve(p), real(path.resolve(p))])]

export function roots (env = process.env, home = os.homedir()) {
  const homes = both(path.join(home, '.tincan'))
  const th = env.TINCAN_HOME && path.resolve(expandHome(env.TINCAN_HOME, home))
  // A TINCAN_HOME that is the home folder or above it (a typo) must not lock the user out.
  if (th && path.isAbsolute(env.TINCAN_HOME.replace(/^~/, '/')) && !inside(home, th)) homes.push(...both(th))
  const configs = both(path.resolve(expandHome(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), home)))
  const code = []
  const pr = env.CLAUDE_PLUGIN_ROOT
  if (pr && path.isAbsolute(pr) && !inside(home, pr)) {
    const checkout = !configs.some(c => inside(real(pr), path.join(c, 'plugins')))
    if (!(checkout && env.TINCAN_GUARD === 'dev')) code.push(...both(pr))
  }
  const cli = path.join(th || path.join(home, '.tincan'), 'bin', 'tincan')
  const shown = cli.startsWith(home + path.sep) ? '~' + cli.slice(home.length) : cli
  return { home, homes: [...new Set(homes)], configs, code, dev: env.TINCAN_GUARD === 'dev', cli: /^[\w~./-]+$/.test(shown) ? shown : `'${cli.replace(/'/g, "'\\''")}'` }
}

// Tincan's plugin: CLAUDE_PLUGIN_ROOT, and any copy Claude Code keeps of it (plugins/cache/*/tincan*,
// plugins/marketplaces/*tincan*, plugins/data/tincan-*). Other plugins are not Tincan's business.
function tincanPlugin (f, R) {
  if (R.code.some(r => inside(f, r))) return true
  return R.configs.some(c => {
    const pl = path.join(c, 'plugins')
    return inside(f, pl) && fold(path.relative(pl, f)).split(path.sep).slice(0, 3).some(s => s.includes('tincan'))
  })
}

// { kind: 'home', file } (file: 'profile.md' or 'shares.json' when it is exactly that file, links
// resolved), { kind: 'plugin' }, { kind: 'index' } (Claude Code's plugin list: reading is fine), or null.
export function classify (p, cwd, R) {
  if (typeof p !== 'string' || !p) return null
  const abs = path.resolve(cwd || '/', expandHome(p, R.home))
  const forms = [...new Set([abs, real(abs)])]
  const rel = []
  for (const f of forms) for (const h of R.homes) if (inside(f, h)) rel.push(fold(path.relative(h, f)))
  if (rel.length) return { kind: 'home', file: Object.hasOwn(ASK, rel[0]) && rel.every(r => r === rel[0]) && forms.every(f => R.homes.some(h => inside(f, h))) ? rel[0] : null }
  if (forms.some(f => tincanPlugin(f, R))) return { kind: 'plugin' }
  if (forms.some(f => PLUGIN_INDEX.includes(fold(path.basename(f))) && R.configs.some(c => fold(path.dirname(f)) === fold(path.join(c, 'plugins'))))) return { kind: 'index' }
  return null
}

// ---------- patterns ----------

// Folders that hold something of Tincan's or Claude Code's (lowercased), and the names in them a
// pattern must not be able to reach. any: every pattern is refused there.
function parentsOf (R) {
  const m = new Map()
  const add = (dir, name) => {
    const k = dir.toLowerCase(); const e = m.get(k) || { names: [], any: false, shallow: false }
    if (name) e.names.push(name.toLowerCase()); else e.any = e.shallow = true
    m.set(k, e)
  }
  for (const h of R.homes) add(path.dirname(h), path.basename(h))
  const cache = new Set()
  for (const c of R.configs) {
    add(path.dirname(c), path.basename(c))
    for (const n of ['settings.json', 'settings.local.json', 'managed-settings.json', 'plugins']) add(c, n)
    m.get(c.toLowerCase()).shallow = true
    const pl = path.join(c, 'plugins')
    for (const d of [pl, path.join(pl, 'cache'), path.join(pl, 'marketplaces'), path.join(pl, 'data')]) add(d)
    cache.add(path.join(pl, 'cache').toLowerCase())
  }
  const any = { names: [], any: true, shallow: true }
  // A marketplace folder in the cache holds plugins of any name.
  return { at: (d) => m.get(d) || (cache.has(path.dirname(d)) ? any : null), names: [...new Set([...R.homes, ...R.configs].map(p => path.basename(p).toLowerCase()))], homeNames: [...new Set(R.homes.map(p => path.basename(p).toLowerCase()))] }
}

const SPECIAL = /[*?[\]{}()$]/
// Could a pattern segment (its literal start: `prefix`) name `n`? A hidden name needs a written
// leading dot, or one that braces could make.
const couldName = (n, seg, prefix) => n.startsWith('.') && !seg.startsWith('.') ? /[{,]\./.test(seg) : n.startsWith(prefix)
const could = (e, seg, prefix) => e.any || e.names.some(n => couldName(n, seg, prefix))

// A word written as a pattern that could reach a protected name: judged in the folder its literal
// start names (`here`: the folders a bare pattern may be read in; `from`: bases for a relative
// folder part). After a pattern the folder is unknown, so a later segment that could be the name
// of Tincan's folder (or Claude Code's) counts anywhere (src/*/../.t*).
function reaches (word, here, from, P, lost = false) {
  const k = word.search(SPECIAL)
  if (k < 0) return false
  const cut = word.lastIndexOf('/', k)
  const dir = cut < 0 ? '' : word.slice(0, cut) || '/'
  const rest = word.slice(cut + 1).split('/')
  const dirs = !dir ? here : dir.startsWith('/') ? [path.resolve(dir)] : from.map(b => path.resolve(b, dir))
  if (dirs.some(d => { const e = P.at(d); return e && could(e, rest[0], word.slice(cut + 1, k)) })) return true
  if (lost && !dir.startsWith('/') && P.names.some(n => couldName(n, rest[0], word.slice(cut + 1, k)))) return true
  for (let i = 1; i < rest.length; i++) {
    const s = rest[i]; const j = s.search(SPECIAL)
    if (j < 0 ? P.homeNames.includes(s) : P.names.some(n => couldName(n, s, s.slice(0, j)))) return true
  }
  return false
}

// ---------- shell ----------

// In a Tincan checkout, `node cli.js pair` runs Tincan without saying its name.
const RUNNER = /(^|[^a-z0-9_-])(node|nodejs|bun|deno|tsx)([^a-z0-9_-]|$)/
const MODULE = /(^|[\s/(.])(cli|mcp|daemon)(\.js)?([\s)]|$)|lib\/[a-z-]+\.js/
function inCheckout (cwd) {
  let dir = cwd || '/'
  for (let i = 0; i < 8; i++) {
    try { if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === 'tincan') return true } catch {}
    const up = path.dirname(dir); if (up === dir) break; dir = up
  }
  return false
}

// Tools that walk or copy a whole folder, and the flag letters that make them (none: always).
const WALK = { find: '', rg: '', ag: '', ack: '', tar: '', '7z': '', ditto: '', du: 'a', rsync: 'ra', zip: 'r', scp: 'r', grep: 'rR', egrep: 'rR', cp: 'rRa', ls: 'R', rm: 'rR', chmod: 'R', chown: 'R' }
// Walkers that walk the working folder when no folder is given, and how many words their pattern takes.
const CWD_DEFAULT = { find: 0, du: 0, ls: 0, grep: 1, egrep: 1, rg: 1, ag: 1, ack: 1 }
// How many folders a walker was given: find's start paths; for the others, words that are not
// options, option values or the pattern.
function folderArgs (tool, args) {
  if (tool === 'find') { const i = args.findIndex(a => /^[-(!]/.test(a)); return i < 0 ? args.length : i }
  let n = 0; let pattern = CWD_DEFAULT[tool]
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^-[efgmtABCT]$|^--(regexp|file|glob|type|max-count|context|after-context|before-context)$/.test(a)) { if (/^-[ef]$|^--(regexp|file)$/.test(a)) pattern = 0; i++ } else if (!a.startsWith('-')) n++
  }
  return Math.max(0, n - pattern)
}
const WRAP = new Set(['sudo', 'command', 'exec', 'nohup', 'time', 'env', 'nice', 'xargs', 'builtin'])
// `flags`: the letters of the command's short options, plus R for --recursive and a for --archive.
const flagsOf = (ws) => ws.filter(w => /^-[A-Za-z]+$/.test(w)).join('') + (ws.includes('--recursive') ? 'R' : '') + (ws.includes('--archive') ? 'a' : '')
const walks = (tool, flags) => Object.hasOwn(WALK, tool) && (!WALK[tool] || [...WALK[tool]].some(l => flags.includes(l) || (l === 'r' && flags.includes('R'))))
const cleanTool = (w) => (w || '').replace(/^[({!]+/, '').split('/').pop().toLowerCase()

export function checkBash (command, R, cwd) {
  if (typeof command !== 'string' || !command.trim()) return null
  if (command.length > 65536) return command.toLowerCase().includes('tinc') ? WHY.shell : null
  // Undo the cheap disguises: $'\x2e' and $'\056' escapes, quotes, backslashes, ~ and $HOME.
  const raw = command
    .replace(/\$'([^']*)'/g, (_, b) => b.replace(/\\x([0-9a-fA-F]{1,2})|\\([0-7]{1,3})/g, (m, x, o) => String.fromCharCode(x ? parseInt(x, 16) : parseInt(o, 8) & 0xff)))
    .replace(/\\\n/g, '').replace(/["'\\]/g, '')
    .replace(/\$\{home\}|\$home(?![a-z0-9_])/gi, () => R.home)
    .replace(/(^|[\s=:;|&(<>`])~(?=[/\s;|&)<>`]|$)/g, (_, pre) => pre + R.home)
  const text = raw.toLowerCase()
  const home = R.home.toLowerCase()
  // Tincan's folders, plainly named.
  if (/\.tincan(?![a-z0-9_-])|\$\{?tincan_home|tincan_guard|com\.tincan/.test(text)) return WHY.home
  for (const p of [...R.homes, ...R.code]) {
    const lp = p.toLowerCase()
    for (let i = text.indexOf(lp); i >= 0; i = text.indexOf(lp, i + 1)) if (!/[a-z0-9_.-]/.test(text[i + lp.length] || '')) return R.code.includes(p) ? WHY.plugin : WHY.home
  }
  const P = parentsOf(R)
  const homes = R.homes.map(h => h.toLowerCase())
  const code = R.code.map(h => h.toLowerCase())
  const plugins = R.configs.map(c => path.join(c, 'plugins').toLowerCase())
  const tops = R.homes.map(h => path.dirname(h).toLowerCase()) // walking one of these (or above) walks Tincan's folder
  const near = [...P.names, 'plugins', 'cache', 'marketplaces', 'data', 'tincan']
  const wd = cwd.toLowerCase()
  // Where the command may run: the working folder and every `cd` target, wherever `cd` appears
  // (`echo cd /tmp` too: more places only means more is judged). Past 5 folders, `lost`: patterns
  // are judged as if they could start anywhere.
  const from = []; let lost = false
  const here = new Set() // those of them that hold something protected
  const visit = (d) => { if (P.at(d)) here.add(d); if (!from.includes(d)) { if (from.length < 5) from.push(d); else lost = true } }
  visit(wd)
  // Where a walker with no folder (grep -r x) runs: the last plain `cd`, and any `cd` in a subshell,
  // after -c or not in command position.
  let cur = wd; const side = []; let cds = 0
  let touch = false // names Claude Code's plugin folders, settings or plugin list (plain reads are fine)
  let readOnly = !/`|\$\(/.test(text) && !/>/.test(text.replace(/\d*>>?\s*\/dev\/null|\d*>&\d/g, ''))
  const parts = raw.split(/([;&|\n`]|\$\()/)
  let depth = 0; let tick = false
  for (let pi = 0; pi < parts.length; pi += 2) {
    const cmd = parts[pi]
    const ws = cmd.split(/\s+/).filter(Boolean)
    const sub = depth > 0 || tick || (ws[0] || '').startsWith('(')
    let t = 0
    while (t < ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[t]) || WRAP.has(ws[t]))) t++
    const tool = cleanTool(ws[t])
    const args = ws.slice(t + 1)
    if (tool && !READ_ONLY_TOOLS.has(tool) && !(tool === 'git' && READ_ONLY_GIT.has(args[0]) && !args.some(a => a.startsWith('--output')))) readOnly = false
    const flags = flagsOf(ws)
    const walking = ws.some(w => walks(cleanTool(w), flags))
    let cdNext = 0 // 1: a plain `cd` goes to the next word; 2: another `cd` or -C does
    for (let i = 0; i < ws.length; i++) {
      const lw = ws[i].replace(/^[({!]+/, '').toLowerCase()
      if (lw === 'cd' || lw === 'pushd') { cdNext = !sub && (i === t || /^-[a-z]*c$/.test(ws[i - 1] || '') || ws[i - 1] === 'eval') ? 1 : 2; continue }
      if (ws[i] === '-C') { cdNext = 2; continue }
      const target = lw && !lw.startsWith('-') ? cdNext : 0
      if (target) cdNext = 0
      for (const w of lw.split(/[<>=]+/)) {
        if (!w) continue
        if (SPECIAL.test(w)) {
          if (reaches(w, [...here], from, P, lost)) return WHY.disguise
          continue
        }
        if (w.startsWith('-')) continue
        const rel = !w.startsWith('/')
        if (rel && lost && w.split('/').some(s => P.homeNames.includes(s))) return WHY.home
        if (!rel || /(^|\/)\.\.?(\/|$)/.test(w) || near.some(n => w.includes(n))) {
          for (const abs of rel ? from.map(d => path.resolve(d, w)) : [path.resolve(w)]) {
            if (homes.some(h => under(abs, h))) return WHY.home
            if (code.some(c => under(abs, c)) || plugins.some(pl => under(abs, pl) && abs.slice(pl.length).split('/').slice(0, 4).some(s => s.includes('tincan')))) return WHY.plugin
            if (P.at(abs)?.shallow) touch = true
          }
        }
        if (walking) for (const abs of rel ? [cur, ...side].map(r => path.resolve(r, w)) : [path.resolve(w)]) if (abs !== '/' && tops.some(d => under(d, abs))) return WHY.home
      }
      if (target && !SPECIAL.test(lw)) {
        // A path longer than the system allows: the real cd fails and stays put.
        const abs = lw.startsWith('/')
        const to = abs ? path.resolve(lw) : path.resolve(cur, lw)
        if (to.length <= 1024) { if (target === 1) cur = to; else if (side.length < 4) side.push(to); else lost = true }
        // Once lost (or past 64 cd's: no ordinary command), patterns are judged everywhere anyway.
        if (++cds > 64) lost = true
        if (!lost) for (const d of abs ? [to] : from.map(d => path.resolve(d, lw))) if (d.length <= 1024) visit(d)
      }
    }
    if (cdNext) { if (cdNext === 1) cur = home; else if (side.length < 4) side.push(home); else lost = true; visit(home) } // a bare `cd` goes home
    // A walker with no folder given walks the one it runs in.
    if (Object.hasOwn(CWD_DEFAULT, tool) && walks(tool, flags) && !folderArgs(tool, args) && (lost || [cur, ...side].some(r => tops.some(d => under(d, r))))) return WHY.home
    for (const ch of cmd) if (ch === '(') depth++; else if (ch === ')') depth = Math.max(0, depth - 1)
    if (parts[pi + 1] === '$(') depth++
    if (parts[pi + 1] === '`') tick = !tick
  }
  // Claude Code's settings and plugin list: plain reads only.
  if (!touch) {
    touch = CLAUDE_TEXT.some(t => text.includes(t)) ||
      ((text.includes('.claude') || R.configs.some(c => text.includes(c.toLowerCase()))) && /settings(\.local)?\.json|\.claude\/[^\s/]*[*?[{$]/.test(text))
  }
  if (touch && !readOnly) return WHY.plugin
  for (const s of text.split(/[;&|\n]+/)) {
    const w = s.trim().split(/\s+/)
    if (w[0].split('/').pop() === 'claude' && (w.includes('plugin') || w.includes('plugins')) && w.some(x => ['disable', 'uninstall', 'remove', 'rm'].includes(x))) return WHY.plugin
  }
  // Anything else that says tincan, unless it is one safe tincan call with plain arguments.
  if (!R.dev && text.includes('tincan') && !((SAFE_CLI.test(command.trim()) || SAFE_PLUGIN.test(command.trim())) && !/[;&|<>`$()\n]/.test(command))) return WHY.shell
  // In a Tincan checkout: a JavaScript runner and one of Tincan's entry points or modules, anywhere.
  if (!R.dev && ((RUNNER.test(text) && (MODULE.test(text) || /\s\.(\s|$)/.test(text))) || /(^|[\s;&|(])\.\/(cli|mcp|daemon)\.js/.test(text)) && inCheckout(cwd)) return WHY.shell
  return null
}

// ---------- Claude Code settings files ----------

function isSettings (p, R) {
  return [p, real(p)].some(f => {
    const b = path.basename(f).toLowerCase()
    if (b === 'managed-settings.json') return true
    if (!/^settings(\.local)?\.json$/.test(b)) return false
    const dir = path.dirname(f)
    return path.basename(dir).toLowerCase() === '.claude' || R.configs.some(c => fold(c) === fold(dir))
  })
}
const parse = (t) => { try { return JSON.parse(t) } catch { return undefined } }
const obj = (x) => x && typeof x === 'object' ? x : {}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// The settings text after this edit; null when the edit would not apply.
function settingsAfter (tool, ti, before) {
  if (tool === 'Write') return String(ti.content ?? '')
  const edits = tool === 'MultiEdit' ? (Array.isArray(ti.edits) ? ti.edits : []) : [ti]
  let t = before
  for (const e of edits) {
    const a = String(e?.old_string ?? ''); const b = String(e?.new_string ?? '')
    if (!a || !t.includes(a)) return null
    t = e.replace_all ? t.split(a).join(b) : t.replace(a, () => b)
  }
  return t
}
// Any Claude Code settings file (user, project, local, managed) can turn Tincan off for this
// session, so each one is judged by its result.
function settingsEdit (tool, ti, file, R, cwd) {
  let before = ''
  try { before = fs.readFileSync(file, 'utf8') } catch {}
  const afterText = settingsAfter(tool, ti, before)
  if (afterText === null) return null
  const was = obj(parse(before))
  const now = parse(afterText)
  if (now === undefined || now === null || typeof now !== 'object') return /tincan@/i.test(before) ? WHY.plugin : null
  if (now.disableAllHooks || now.allowManagedHooksOnly) return WHY.plugin
  if (ENV_KEYS.some(k => !same(obj(was.env)[k], obj(now.env)[k]))) return WHY.plugin
  const a = obj(was.enabledPlugins); const b = obj(now.enabledPlugins)
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (/^tincan@/i.test(k) && b[k] !== true && !same(a[k], b[k])) return WHY.plugin
  return newCommands(was, now, R, cwd)
}

// Strings Claude Code runs as commands later, outside this guard: hook commands, the status line,
// helper commands, and MCP servers (command and args, as one line). Anywhere in the file, at any depth.
const HELPERS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper']
function commands (x, out = new Set(), depth = 0) {
  if (!x || typeof x !== 'object' || depth > 32) return out
  if (typeof x.command === 'string') out.add([x.command, ...(Array.isArray(x.args) ? x.args.filter(a => typeof a === 'string') : [])].join(' '))
  if (depth === 0) for (const k of HELPERS) if (typeof x[k] === 'string') out.add(x[k])
  for (const v of Object.values(x)) commands(v, out, depth + 1)
  return out
}
// Each command that is new or changed must pass the same rule as a Bash call (a hook running
// `tincan pair X` next session would go around the dialogs).
function newCommands (was, now, R, cwd) {
  const old = commands(was)
  for (const c of commands(now)) if (!old.has(c) && checkBash(c, R, cwd)) return WHY.command
  return null
}
// .mcp.json (a project's MCP servers) and ~/.claude.json (the user's): judged by their commands.
const isMcpConfig = (p) => [p, real(p)].some(f => ['.mcp.json', '.claude.json'].includes(path.basename(f).toLowerCase()))
function mcpEdit (tool, ti, file, R, cwd) {
  let before = ''
  try { before = fs.readFileSync(file, 'utf8') } catch {}
  const afterText = settingsAfter(tool, ti, before)
  const now = afterText === null ? undefined : parse(afterText)
  return now && typeof now === 'object' ? newCommands(obj(parse(before)), now, R, cwd) : null
}

// ---------- the decision ----------

const deny = (reason, R) => ({ decision: 'deny', reason: reason + TAIL(R?.cli) })

// null (no opinion: the normal permission rules apply) or { decision: 'deny' | 'ask', reason }.
export function decide (input, env = process.env, home = os.homedir()) {
  const tool = input?.tool_name
  const ti = input?.tool_input
  if (typeof tool !== 'string' || !ti || typeof ti !== 'object') return null
  const cwd = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : process.cwd()
  const R = roots(env, home)
  const no = (why) => deny(why, R)
  if (tool === 'Bash') { const why = checkBash(ti.command, R, cwd); return why ? no(why) : null }
  if (tool === 'Read') {
    const c = classify(ti.file_path, cwd, R)
    return c && c.kind !== 'index' && !(c.kind === 'home' && c.file) ? no(c.kind === 'home' ? WHY.home : WHY.plugin) : null
  }
  if (tool === 'Grep' || tool === 'Glob') {
    const root = typeof ti.path === 'string' && ti.path ? ti.path : cwd
    const c = classify(root, cwd, R)
    if (c && c.kind !== 'index') return no(c.kind === 'home' ? WHY.home : WHY.plugin)
    const abs = path.resolve(cwd, expandHome(root, home))
    const bases = [...new Set([abs, real(abs)])]
    // A search that walks a folder holding Tincan's: Grep always does, Glob with **.
    const holds = bases.some(b => R.homes.some(h => inside(h, b)))
    if (tool === 'Grep' && holds) return no(WHY.home)
    const glob = expandHome(String((tool === 'Glob' ? ti.pattern : ti.glob) ?? ''), home)
    if (!glob) return null
    if (glob.toLowerCase().includes('tincan')) return no(WHY.home)
    const lb = bases.map(b => b.toLowerCase())
    if (reaches(glob.toLowerCase(), lb, lb, parentsOf(R))) return no(WHY.disguise)
    const full = path.isAbsolute(glob) ? glob : path.join(abs, glob)
    const lit = classify(full.replace(/[*?[{].*$/, '') || '/', cwd, R)
    if (lit && lit.kind !== 'index') return no(WHY.home)
    if (glob.includes('**') && holds) return no(WHY.home)
    return null
  }
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const file = ti.file_path ?? ti.notebook_path
    if (typeof file !== 'string' || !file) return null
    const c = classify(file, cwd, R)
    if (c?.kind === 'home') return c.file && tool !== 'NotebookEdit' ? { decision: 'ask', reason: ASK[c.file] } : no(WHY.home)
    if (c) return no(WHY.plugin)
    const abs = path.resolve(cwd, expandHome(file, home))
    // The developer switch is set by a person, never by the agent in a shell or settings file.
    const startup = path.basename(abs).startsWith('.') || inside(abs, path.join(home, '.config')) || fold(path.dirname(abs)) === fold(home)
    if (startup && /tincan_guard/i.test(JSON.stringify(ti))) return no(WHY.plugin)
    if (tool !== 'NotebookEdit' && isSettings(abs, R)) { const why = settingsEdit(tool, ti, real(abs), R, cwd); if (why) return no(why) }
    if (tool !== 'NotebookEdit' && isMcpConfig(abs)) { const why = mcpEdit(tool, ti, real(abs), R, cwd); if (why) return no(why) }
  }
  return null
}

export const output = (d) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason } })

// Run as a hook (not when imported by the tests).
if (process.argv[1] && import.meta.url === pathToFileURL(real(process.argv[1])).href) {
  let input = null
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch {}
  if (input && typeof input === 'object') {
    let d = null
    // A bug here must not open the door for exactly the calls it guards.
    try { d = decide(input) } catch { if (/tincan/i.test(JSON.stringify(input.tool_input ?? ''))) d = deny(WHY.home) }
    if (d) process.stdout.write(output(d))
  }
  process.exit(0)
}
