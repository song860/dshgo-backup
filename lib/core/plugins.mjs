// Native plugin discovery and staging copy (backup side).
//
// `plugin.mjs` publishes the backup plugin itself; this module is about the
// plugins *installed* in the profiles, which a reinstall has to put back.
// Only profile-registered native plugins (a `dshGo` block) are candidates —
// a stale directory under dsh-go/plugins/ that no profile names is exactly the
// case that used to register a second panel with the same id. npm-installed
// plugins are recorded by name@version and never packed: `dsh plugin add`
// downloads them on restore (plan §4.2).
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isInside, isSafeArchivePath } from './paths.mjs'
import { readJson } from './report.mjs'

/** Never shipped: dev trees and installed dependencies (opt-in for the latter). */
export const PLUGIN_SKIP_DIRS = new Set([
  'node_modules', 'test', '.git', 'tmp', 'logs', '.cache', '__pycache__', '.venv', 'coverage',
])
export const PLUGIN_SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db'])
export const PLUGIN_SKIP_FILE_SUFFIXES = ['.log']
/** How many skipped entries a report keeps per plugin (counts are exact). */
export const PLUGIN_SKIP_LIMIT = 50

export const PLUGIN_SKIP_REASONS = {
  excluded: '开发目录或日志（默认排除）',
  'symlink-outside': '符号链接指向包外（不跟随）',
  'symlink-broken': '符号链接已失效',
  cycle: '符号链接循环（只保留一份）',
  special: '设备/管道等特殊文件',
  'unsafe-name': '文件名不适合打包',
  unreadable: '无法读取',
  changed: '复制期间文件发生变化',
  missing: '复制前文件已消失',
}
/** A skipped entry that leaves the package incomplete, so it is not restorable. */
const PROBLEM_REASONS = new Set(['symlink-outside', 'symlink-broken', 'special', 'unreadable', 'changed', 'missing'])
/** Official packages follow the DSH version and can be reinstalled by name. */
const OFFICIAL_PLUGIN_PREFIXES = ['@deepseek-ai/']
const OFFICIAL_PLUGIN_NAMES = new Set(['dsh-go-bridge'])

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function bump(counts, reason) {
  counts[reason] = (counts[reason] ?? 0) + 1
}

function countProblems(counts) {
  let total = 0
  for (const [reason, count] of Object.entries(counts)) {
    if (PROBLEM_REASONS.has(reason)) total += count
  }
  return total
}

export function isOfficialPlugin(name) {
  if (typeof name !== 'string' || name === '') return true
  return OFFICIAL_PLUGIN_PREFIXES.some((prefix) => name.startsWith(prefix))
    || OFFICIAL_PLUGIN_NAMES.has(name)
}

/**
 * Package name → single path segment. `@song860/dshgo-backup` becomes
 * `song860-dshgo-backup` (leading `@` dropped, not turned into a leading dash);
 * everything outside [A-Za-z0-9._-] is folded to `-`. Returns null when nothing
 * usable is left.
 */
export function safePluginName(raw) {
  if (typeof raw !== 'string') return null
  let name = raw.trim().replace(/^@/, '')
  name = name.replace(/[\\/]+/g, '-').replace(/[^A-Za-z0-9._-]+/g, '-')
  name = name.replace(/-{2,}/g, '-').slice(0, 80)
  name = name.replace(/^[.-]+/, '').replace(/[.-]+$/, '')
  return name === '' ? null : name
}

/** Allocate a unique `plugins/<safeName>` segment within one archive. */
export function allocateSafeName(raw, used) {
  const base = safePluginName(raw) ?? 'plugin'
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}-${n}`
    n++
  }
  used.add(candidate)
  return candidate
}

/** The panel and session-action ids a native plugin registers (for dedupe). */
export function pluginContributionIds(pkg) {
  const contributes = plainObject(pkg?.dshGo?.contributes) ? pkg.dshGo.contributes : {}
  const readIds = (list) => {
    if (!Array.isArray(list)) return []
    const out = []
    for (const item of list) {
      if (plainObject(item) && typeof item.id === 'string' && item.id !== '') out.push(item.id)
    }
    return out
  }
  return {
    panels: readIds(contributes.panels),
    sessionActions: readIds(contributes['session.actions']),
  }
}

function contributionKeys(ids) {
  return [
    ...ids.panels.map((id) => `panel:${id}`),
    ...ids.sessionActions.map((id) => `action:${id}`),
  ]
}

/**
 * Why `dsh plugin add <dir>` would not load this package (S2): a declared
 * `dsh.bundle.patch` whose file is missing makes the install an ordinary
 * dependency, and a same-name replacement even drops the package out of
 * `dsh.profile.bundles` — both exit 0, so the restore has to check first.
 */
export function pluginBundleProblem(pkg, source) {
  if (!plainObject(pkg)) return 'package.json 无法解析'
  const patch = pkg.dsh?.bundle?.patch
  if (typeof patch !== 'string' || patch === '') {
    return 'package.json 没有 dsh.bundle.patch，dsh plugin add 会当作普通依赖（插件不会加载）'
  }
  if (!isSafeArchivePath(patch)) return `dsh.bundle.patch 路径不安全：${patch}`
  const root = resolve(source)
  const patchPath = resolve(root, patch)
  if (!isInside(root, patchPath)) return `dsh.bundle.patch 指向包外：${patch}`
  let patchStat
  try { patchStat = statSync(patchPath) } catch { return `缺少补丁文件：${patch}` }
  if (!patchStat.isFile()) return `dsh.bundle.patch 不是文件：${patch}`
  const main = pkg.main
  if (typeof main === 'string' && main !== '') {
    const mainPath = resolve(root, main)
    if (!isInside(root, mainPath)) return `main 指向包外：${main}`
    let mainStat
    try { mainStat = statSync(mainPath) } catch { return `缺少入口文件：${main}` }
    if (!mainStat.isFile()) return `入口不是文件：${main}`
  }
  return null
}

/** Human summary of skip counts, e.g. "开发目录或日志 2、符号链接指向包外 1". */
export function describePluginSkips(counts) {
  return Object.entries(counts)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => `${PLUGIN_SKIP_REASONS[reason] ?? reason} ${count}`)
    .join('、')
}

/**
 * Walk one plugin package and list what a backup should contain. Symlinks are
 * dereferenced only while they stay inside the package — the source may itself
 * be a link: install, but a link to /etc or a shared tree must not pull foreign
 * files into the archive. Special files are never followed.
 */
export function collectPluginFiles(source, { includeNodeModules = false } = {}) {
  const root = resolve(source)
  const rootReal = realpathSync(root)
  if (!statSync(rootReal).isDirectory()) throw new Error(`插件源码不是目录：${source}`)
  const skipDirs = new Set(PLUGIN_SKIP_DIRS)
  if (includeNodeModules) skipDirs.delete('node_modules')
  const files = []
  const dirs = []
  const skipped = []
  const skippedCounts = {}
  const visited = new Set([rootReal])
  const record = (path, reason) => {
    bump(skippedCounts, reason)
    if (skipped.length < PLUGIN_SKIP_LIMIT) skipped.push({ path, reason })
  }
  const visit = (dir, rel) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      record(rel === '' ? '.' : rel, 'unreadable')
      return
    }
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (!isSafeArchivePath(childRel)) {
        record(childRel, 'unsafe-name')
        continue
      }
      const full = join(dir, entry.name)
      let info
      try { info = lstatSync(full) } catch { record(childRel, 'unreadable'); continue }
      let target = full
      let stat = info
      if (info.isSymbolicLink()) {
        try { target = realpathSync(full) } catch { record(childRel, 'symlink-broken'); continue }
        if (!isInside(rootReal, target)) { record(childRel, 'symlink-outside'); continue }
        try { stat = statSync(target) } catch { record(childRel, 'unreadable'); continue }
      }
      if (stat.isDirectory()) {
        if (skipDirs.has(entry.name)) {
          record(childRel, 'excluded')
          continue
        }
        if (visited.has(target)) {
          record(childRel, 'cycle')
          continue
        }
        visited.add(target)
        dirs.push(childRel)
        visit(target, childRel)
        continue
      }
      if (!stat.isFile()) {
        record(childRel, 'special')
        continue
      }
      if (PLUGIN_SKIP_FILES.has(entry.name) || PLUGIN_SKIP_FILE_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
        record(childRel, 'excluded')
        continue
      }
      files.push({ rel: childRel, from: target, bytes: stat.size, exec: (stat.mode & 0o111) !== 0 })
    }
  }
  visit(rootReal, '')
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0))
  dirs.sort()
  return {
    source: root,
    files,
    dirs,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    skipped,
    skippedCounts,
    problemSkips: countProblems(skippedCounts),
  }
}

/**
 * Copy a collected plan into `destRoot`, re-checking each source file while it
 * is copied (same rule as the workspace copy: a file that changes under us is
 * retried, then recorded instead of silently shipped half-written).
 */
export function copyPluginPlan(plan, destRoot) {
  mkdirSync(destRoot, { recursive: true, mode: 0o700 })
  for (const rel of plan.dirs) mkdirSync(join(destRoot, rel), { recursive: true, mode: 0o700 })
  const copied = []
  const skipped = []
  const skippedCounts = {}
  let bytes = 0
  for (const file of plan.files) {
    const target = join(destRoot, file.rel)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    let done = false
    let reason = 'unreadable'
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      try {
        const before = statSync(file.from)
        if (!before.isFile()) {
          reason = 'special'
          break
        }
        copyFileSync(file.from, target)
        const after = statSync(file.from)
        const written = statSync(target)
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || written.size !== before.size) {
          reason = 'changed'
          continue
        }
        chmodSync(target, file.exec ? 0o700 : 0o600)
        copied.push({ rel: file.rel, bytes: written.size, exec: file.exec })
        bytes += written.size
        done = true
      } catch (error) {
        if (error.code === 'ENOSPC') throw error
        reason = error.code === 'ENOENT' ? 'missing' : 'unreadable'
      }
    }
    if (!done) {
      bump(skippedCounts, reason)
      if (skipped.length < PLUGIN_SKIP_LIMIT) skipped.push({ path: file.rel, reason })
    }
  }
  return { copied, bytes, skipped, skippedCounts, problemSkips: countProblems(skippedCounts) }
}

// --- discovery -------------------------------------------------------------

/** Every profile directory that may carry a package.json, sorted. */
export function profileDirectories(dshHome) {
  try {
    return readdirSync(join(dshHome, 'profiles'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dshHome, 'profiles', entry.name))
      .sort()
  } catch {
    return []
  }
}

function readProfilePackage(profileDir) {
  const pkg = readJson(join(profileDir, 'package.json'), null)
  return plainObject(pkg) ? pkg : null
}

/**
 * A link:/file: install leaves the source elsewhere; a registry install leaves
 * it under node_modules. Both are resolved through realpath, so a pnpm store
 * path is recorded instead of a symlink.
 */
function resolvePluginSource(profileDir, dshHome, name, spec) {
  const candidates = [join(profileDir, 'node_modules', name)]
  if (typeof spec === 'string' && /^(link|file):/.test(spec)) {
    candidates.push(resolve(profileDir, spec.slice(spec.indexOf(':') + 1)))
  }
  candidates.push(join(dshHome, 'dsh-go', 'plugins', name))
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate)
      if (statSync(real).isDirectory() && statSync(join(real, 'package.json')).isFile()) return real
    } catch { /* not installed here */ }
  }
  return null
}

/** Native plugins under dsh-go/plugins/ that no profile registers. */
function scanUnregistered(dshHome, knownNames) {
  let entries
  try {
    entries = readdirSync(join(dshHome, 'dsh-go', 'plugins'), { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(dshHome, 'dsh-go', 'plugins', entry.name)
    const pkg = readJson(join(dir, 'package.json'), null)
    if (!plainObject(pkg) || !plainObject(pkg.dshGo)) continue
    const name = typeof pkg.name === 'string' && pkg.name !== '' ? pkg.name : entry.name
    if (knownNames.has(name) || knownNames.has(entry.name) || isOfficialPlugin(name)) continue
    out.push({ dir, name, pkg })
  }
  out.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return out
}

/**
 * Discover the packages a backup should carry.
 *
 * - only non-official, profile-registered names;
 * - native App plugins (a `dshGo` block) and, from 0.2.9, plain profile
 *   bundles such as presets and themes (`bundle: true`, no contributions);
 * - `link:`/`file:` or dsh-go/plugins sources are packed whole ("local"),
 *   registry installs are recorded as name@version only ("npm");
 * - two packages registering the same panel/action id are deduplicated.
 *
 * Returns { plugins, ignored, unregistered, warnings }; `plugins` is already
 * deduplicated and sorted by first registration.
 */
export function discoverNativePlugins({ dshHome }) {
  const warnings = []
  const ignored = []
  const byName = new Map()
  const packages = new Map()
  for (const profileDir of profileDirectories(dshHome)) {
    const profile = basename(profileDir)
    const profilePkg = readProfilePackage(profileDir)
    if (profilePkg === null) continue
    const dependencies = plainObject(profilePkg.dependencies) ? profilePkg.dependencies : {}
    const bundles = Array.isArray(profilePkg.dsh?.profile?.bundles)
      ? profilePkg.dsh.profile.bundles.filter((name) => typeof name === 'string' && name !== '')
      : []
    const names = [...new Set([...Object.keys(dependencies), ...bundles])].sort()
    for (const name of names) {
      const spec = typeof dependencies[name] === 'string' ? dependencies[name] : null
      if (isOfficialPlugin(name)) {
        ignored.push({ name, profile, reason: 'official' })
        continue
      }
      const source = resolvePluginSource(profileDir, dshHome, name, spec)
      if (source === null) {
        ignored.push({ name, profile, reason: 'not-installed' })
        warnings.push(`插件 ${name} 在本机找不到源码（profile ${profile}），无法确认是否原生插件，已跳过`)
        continue
      }
      const pkg = readJson(join(source, 'package.json'), null)
      if (!plainObject(pkg)) {
        ignored.push({ name, profile, reason: 'unreadable-package' })
        warnings.push(`插件 ${name} 的 package.json 无法解析，已跳过`)
        continue
      }
      const registeredBundle = bundles.includes(name)
      // A profile bundle loads code without contributing App panels: presets,
      // themes and UI extensions. It is exactly as easy to lose as a native
      // plugin on a reset, so it travels in the same list (bundle: true).
      if (!plainObject(pkg.dshGo) && !registeredBundle) {
        ignored.push({ name, profile, reason: 'not-native' })
        continue
      }
      const version = typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : null
      const fromPluginsDir = isInside(join(dshHome, 'dsh-go', 'plugins'), source)
      const kind = (typeof spec === 'string' && /^(link|file):/.test(spec)) || fromPluginsDir ? 'local' : 'npm'
      const record = {
        name,
        kind,
        version,
        source: kind === 'npm'
          ? `npm:${name}${version === null ? '' : `@${version}`}`
          : (spec !== null ? spec : `dir:${source}`),
        sourcePath: source,
        engines: plainObject(pkg.engines) && typeof pkg.engines.dsh === 'string' ? { dsh: pkg.engines.dsh } : null,
        contributes: pluginContributionIds(pkg),
        dependencies: plainObject(pkg.dependencies)
          ? Object.fromEntries(Object.entries(pkg.dependencies).filter(([, value]) => typeof value === 'string'))
          : {},
        registered: { profiles: [profile], bundles: registeredBundle, dependency: spec },
        restorable: true,
        problem: null,
        bundle: !plainObject(pkg.dshGo),
      }
      packages.set(name, pkg)
      const existing = byName.get(name)
      if (existing === undefined) {
        byName.set(name, record)
        continue
      }
      // the same package registered in two profiles: one entry, first wins
      if (!existing.registered.profiles.includes(profile)) existing.registered.profiles.push(profile)
      if (bundles.includes(name)) existing.registered.bundles = true
      if (existing.registered.dependency === null && spec !== null) existing.registered.dependency = spec
      if (existing.sourcePath !== source) {
        warnings.push(`插件 ${name} 在不同 profile 里指向不同目录，已使用 ${existing.sourcePath}（忽略 ${source}）`)
      } else if (existing.version !== version) {
        warnings.push(`插件 ${name} 在不同 profile 里版本不同，已使用 ${existing.version ?? '未知版本'}`)
      }
    }
  }

  for (const plugin of byName.values()) {
    const problem = pluginBundleProblem(packages.get(plugin.name), plugin.sourcePath)
    if (problem !== null) {
      plugin.problem = problem
    } else if (plugin.kind === 'npm' && plugin.version === null) {
      plugin.problem = '无法确定 npm 版本（本机 package.json 没有 version）'
    }
    plugin.restorable = plugin.problem === null
  }

  const selected = []
  const owners = new Map()
  for (const plugin of byName.values()) {
    const keys = contributionKeys(plugin.contributes)
    const clash = keys.find((key) => owners.has(key))
    if (clash !== undefined) {
      warnings.push(`插件 ${plugin.name} 与 ${owners.get(clash)} 贡献相同的 ${clash}，已跳过 ${plugin.name}`)
      ignored.push({ name: plugin.name, reason: 'duplicate-contribution', detail: clash })
      continue
    }
    for (const key of keys) owners.set(key, plugin.name)
    selected.push(plugin)
  }

  const knownNames = new Set([...byName.keys(), ...ignored.map((entry) => entry.name)])
  const unregistered = scanUnregistered(dshHome, knownNames)
  if (unregistered.length > 0) {
    const names = unregistered.slice(0, 3).map((entry) => entry.name).join('、')
    warnings.push(`dsh-go/plugins 下 ${unregistered.length} 个未登记的原生插件未备份：${names}${unregistered.length > 3 ? ' 等' : ''}（只备份 profile 登记过的插件）`)
    for (const entry of unregistered) {
      const key = contributionKeys(pluginContributionIds(entry.pkg)).find((candidate) => owners.has(candidate))
      if (key !== undefined) {
        warnings.push(`未登记的插件目录 ${basename(entry.dir)} 与已备份的 ${owners.get(key)} 贡献相同的 ${key}，已跳过`)
      }
    }
  }

  return { plugins: selected, ignored, unregistered, warnings }
}