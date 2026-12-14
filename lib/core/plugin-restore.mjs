// Native plugin restore (phase H).
//
// `plugins.mjs` is the backup side; this module is the install side: which
// archived plugins may be put back, where they land, what `dsh plugin add` is
// told, and how a failed install is undone. The archive is NOT trusted here, so
// only `safeName` decides the target path — `sourcePath`/`source` are display
// data (a merge request that rewrites them must not be able to write anywhere).
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isSafeArchivePath } from './paths.mjs'
import { pluginBundleProblem, profileDirectories } from './plugins.mjs'
import { readJson } from './report.mjs'

/**
 * `dsh plugin add` forwards to pnpm and then reconciles `dsh.profile.bundles`
 * (`lib/bin.js`), so it is not a pure pnpm call. On a phone the first install of
 * a package with dependencies can take minutes: 120 s is not enough (plan §4.4).
 */
export const PLUGIN_INSTALL_TIMEOUT_MS = 300_000

// --- version ranges --------------------------------------------------------

/**
 * Parse `X.Y.Z[-pre]` (an optional leading `v`). Returns null for anything else:
 * an unreadable `engines.dsh` must not block a restore, because `dsh plugin add`
 * performs its own check and rejects what really does not fit (spike S2).
 */
export function parseDshVersion(value) {
  if (typeof value !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** Semver ordering, including prerelease precedence (`0.3.0-0` < `0.3.0`). */
export function compareDshVersions(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  return comparePrerelease(left.pre, right.pre)
}

function comparePrerelease(left, right) {
  // a release outranks any prerelease of the same tuple
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      if (Number(a) !== Number(b)) return Number(a) < Number(b) ? -1 : 1
      continue
    }
    // numeric identifiers sort below alphanumeric ones
    if (aNumeric) return -1
    if (bNumeric) return 1
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

function versionOf(major, minor, patch, pre = []) {
  return { major, minor, patch, pre }
}

/** The half-open window a `^` or `~` comparator stands for. */
function boundedRange(op, wanted) {
  if (op === '~') return [wanted, versionOf(wanted.major, wanted.minor + 1, 0, ['0'])]
  if (wanted.major > 0) return [wanted, versionOf(wanted.major + 1, 0, 0, ['0'])]
  if (wanted.minor > 0) return [wanted, versionOf(0, wanted.minor + 1, 0, ['0'])]
  return [wanted, versionOf(0, 0, wanted.patch + 1, ['0'])]
}

function matchComparator(token, current) {
  const parsed = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token)
  if (parsed === null) return null
  const op = parsed[1] ?? '='
  const wanted = parseDshVersion(parsed[2])
  if (wanted === null) return null
  const cmp = compareDshVersions(current, wanted)
  switch (op) {
    case '>': return cmp > 0
    case '>=': return cmp >= 0
    case '<': return cmp < 0
    case '<=': return cmp <= 0
    case '=': return cmp === 0
    default: {
      const [low, high] = boundedRange(op, wanted)
      return compareDshVersions(current, low) >= 0 && compareDshVersions(current, high) < 0
    }
  }
}

/**
 * Does `version` satisfy a space-separated comparator set?
 * Returns true/false, or null when the answer is unknown (`*`, an unparseable
 * range, an unknown installed version) — the caller then lets `dsh` decide.
 */
export function satisfiesDshRange(range, version) {
  const current = parseDshVersion(version)
  if (current === null) return null
  if (typeof range !== 'string') return null
  const text = range.trim()
  if (text === '' || text === '*' || text === 'x') return true
  if (text.includes('||')) {
    const results = text.split('||').map(part => part.trim() ? satisfiesDshRange(part, version) : null)
    return results.includes(true) ? true : results.includes(null) ? null : false
  }
  const tokens = text.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  for (const token of tokens) {
    const result = matchComparator(token, current)
    if (result === null) return null
    if (!result) return false
  }
  return true
}

// --- selection -------------------------------------------------------------

const plainName = (value) => typeof value === 'string' && value !== ''

/**
 * Which archived plugins this run may install.
 *
 * - `none` (default) → nothing, so `restore` and `--all` never install a plugin
 *   without an explicit ask (plan §4.4 step 4);
 * - `auto` → every entry that is restorable; entries flagged `restorable: false`
 *   are skipped with their reason and make the task partial (they are in the
 *   archive only to keep their source);
 * - a comma list of package names → exactly those. A name the archive does not
 *   have, or one that cannot be restored, is a usage error: the user named it.
 *
 * `self` is the caller's own package name, passed only when this host already
 * has the plugin installed: reinstalling it would replace the copy that is doing
 * the restoring, which nobody asked for. On a fresh host (right after an app
 * reinstall) the caller passes null, so `auto` puts the plugin back like any
 * other. Naming it explicitly always works.
 */
export function selectPluginsForRestore({ plugins, value, self = null }) {
  const all = Array.isArray(plugins) ? plugins : []
  const skipped = []
  const notes = []
  if (value === undefined || value === null || String(value) === 'none') {
    return { selected: [], skipped, notes }
  }
  const text = String(value).trim()
  if (text === 'auto') {
    const selected = []
    for (const entry of all) {
      if (entry.restorable === false) {
        skipped.push({ name: entry.name, reason: `不可恢复：${entry.problem ?? '包不完整'}`, problem: true })
        continue
      }
      if (self !== null && entry.name === self) {
        // `self` lets the caller write one actionable warning instead of the
        // generic "插件未安装" line telling the same story twice
        skipped.push({ name: entry.name, reason: '当前备份插件自身，auto 已跳过', problem: false, self: true })
        continue
      }
      selected.push(entry)
    }
    return { selected, skipped, notes }
  }
  const names = [...new Set(text.split(',').map((name) => name.trim()).filter(Boolean))]
  if (names.length === 0) throw new Error('--plugins 需要 none、auto 或包名')
  const byName = new Map(all.filter((entry) => plainName(entry.name)).map((entry) => [entry.name, entry]))
  const selected = []
  for (const name of names) {
    const entry = byName.get(name)
    if (entry === undefined) {
      const known = [...byName.keys()].slice(0, 3).join('、')
      throw new Error(`归档里没有这个插件：${name}${known === '' ? '' : `（有 ${known}）`}`)
    }
    if (entry.restorable === false) throw new Error(`插件 ${name} 不可恢复：${entry.problem ?? '包不完整'}`)
    selected.push(entry)
  }
  return { selected, skipped, notes }
}

// --- targets and conflicts -------------------------------------------------

/** Where one plugin package lives on this host; `safeName` is a single segment. */
export function pluginTargetPath(dshHome, safeName) {
  if (!isSafeArchivePath(safeName) || safeName.includes('/')) {
    throw new Error(`插件目录名不安全：${String(safeName)}`)
  }
  return join(dshHome, 'dsh-go', 'plugins', safeName)
}

/** The profile that should receive the package: the first one that exists here. */
export function chooseProfile(dshHome, profiles) {
  const known = Array.isArray(profiles) ? profiles.filter((name) => /^[A-Za-z0-9._-]{1,40}$/.test(String(name))) : []
  const local = new Set(profileDirectories(dshHome).map((dir) => basename(dir)))
  const existing = known.find((name) => local.has(name))
  if (existing !== undefined) return existing
  // `dsh plugin --profile <name>` initializes the profile on first use, so a name
  // recorded at backup time is still the right target on a fresh machine
  return known[0] ?? 'web'
}

/**
 * What every profile already registers: package name → the registration that
 * makes a second install a conflict. `dsh plugin add` would silently relink it
 * (spike S2), so the skip has to be decided here.
 */
export function registeredPlugins(dshHome) {
  const out = new Map()
  for (const profileDir of profileDirectories(dshHome)) {
    const pkg = readJson(join(profileDir, 'package.json'), null)
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) continue
    const profile = basename(profileDir)
    const dependencies = pkg.dependencies !== null && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
      ? pkg.dependencies
      : {}
    const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.filter(plainName) : []
    for (const [name, spec] of Object.entries(dependencies)) {
      const previous = out.get(name) ?? {}
      out.set(name, {
        profile: previous.profile ?? profile,
        dependency: previous.dependency ?? (typeof spec === 'string' ? spec : null),
        bundle: previous.bundle === true || bundles.includes(name),
      })
    }
    for (const name of bundles) {
      const previous = out.get(name)
      if (previous === undefined) out.set(name, { profile, dependency: null, bundle: true })
    }
  }
  return out
}

/** `<path>.bak-<stamp>`, with -1/-2 appended when that name is taken too. */
function uniqueBackupPath(targetPath, stamp) {
  const base = `${targetPath}.bak-${stamp}`
  let candidate = base
  for (let counter = 1; existsSync(candidate); counter++) candidate = `${base}-${counter}`
  return candidate
}

/**
 * Decide between installing and skipping. A conflict is either a directory that
 * is already there or a profile that already registers the package. `--force`
 * moves the old directory aside first — never overwrites it in place, because a
 * half-finished `dsh plugin add` would then have destroyed the running copy.
 */
export function planPluginTarget({ targetPath, name, registered = null, force = false, stamp }) {
  let present = false
  try {
    present = lstatSync(targetPath) !== null
  } catch {
    present = existsSync(targetPath)
  }
  const registration = registered === null ? null : registered.get(name) ?? null
  if (!present && registration === null) return { action: 'install', targetPath, backupPath: null, reason: null }
  const reasons = []
  if (present) reasons.push(`目录已存在：${targetPath}`)
  if (registration !== null) reasons.push(`profile ${registration.profile} 已登记该插件`)
  if (!force) {
    return {
      action: 'skip',
      targetPath,
      backupPath: null,
      reason: `${reasons.join('，')}（默认跳过；加 --force 会先把旧目录改名备份再装）`,
    }
  }
  return {
    action: 'install',
    targetPath,
    backupPath: present ? uniqueBackupPath(targetPath, stamp) : null,
    reason: reasons.length === 0 ? null : `覆盖安装（${reasons.join('，')}）`,
  }
}

// --- staging copy ----------------------------------------------------------

/**
 * Read the staged package and re-run the S2 precheck inside the extracted
 * archive: `dsh.bundle.patch` must exist and the entry file must be there, or
 * `dsh plugin add` installs an ordinary dependency that never loads.
 */
export function checkStagedPlugin(dir, { name = null } = {}) {
  const pkg = readJson(join(dir, 'package.json'), null)
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
    return { pkg: null, problem: '包内缺少可解析的 package.json', warning: null }
  }
  const problem = pluginBundleProblem(pkg, dir)
  const actual = typeof pkg.name === 'string' && pkg.name !== '' ? pkg.name : null
  const warning = name !== null && actual !== null && actual !== name
    ? `包内 package.json 的名称是 ${actual}，与 manifest 记录的 ${name} 不同`
    : null
  return { pkg, problem, warning }
}

/**
 * Copy the verified payload to its install location. The exec bit is restored
 * from the manifest's `x` marker, because extraction runs with
 * `--no-same-permissions`.
 */
export function copyStagedPlugin({ sourceDir, targetPath, entries, prefix }) {
  if (!existsSync(sourceDir)) throw new Error(`归档缺少插件目录：${prefix}`)
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
  cpSync(sourceDir, targetPath, { recursive: true, force: true })
  let files = 0
  let bytes = 0
  let execs = 0
  for (const entry of entries) {
    if (typeof entry.path !== 'string' || !entry.path.startsWith(`${prefix}/`)) continue
    const rel = entry.path.slice(prefix.length + 1)
    if (rel === '') continue
    files++
    if (Number.isFinite(entry.bytes)) bytes += entry.bytes
    if (entry.x === true) {
      try {
        chmodSync(join(targetPath, rel), 0o700)
        execs++
      } catch { /* a missing exec file is reported by the add step */ }
    }
  }
  return { files, bytes, execs }
}

// --- dsh subprocess --------------------------------------------------------

function summarizeOutput(output) {
  const lines = String(output).split('\n').map((line) => line.trim()).filter(Boolean)
  if (lines.length === 0) return ''
  return lines.slice(-2).join(' / ').slice(0, 300)
}

/**
 * Run one `dsh plugin ...` command and report the outcome. `dsh` is looked up on
 * PATH on purpose (spike S3: the engine PATH contains /usr/local/bin); a missing
 * binary is reported as such, never guessed and never retried elsewhere.
 */
export function runDshPlugin(args, { timeoutMs = PLUGIN_INSTALL_TIMEOUT_MS, env = process.env } = {}) {
  const result = spawnSync('dsh', ['plugin', ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    // the caller pins DSH_HOME: `restore --dsh-home X` must not install into
    // the ambient home (the panel already passes it through startCli)
    env,
  })
  if (result.error !== undefined) {
    if (result.error.code === 'ENOENT') return { ok: false, reason: '找不到 dsh 命令（不在 PATH 里），无法安装插件' }
    if (result.error.code === 'ETIMEDOUT') return { ok: false, reason: `dsh 超时（${Math.round(timeoutMs / 1000)} s）` }
    return { ok: false, reason: `无法运行 dsh：${result.error.message}` }
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.status !== 0) {
    const detail = summarizeOutput(output)
    return { ok: false, reason: `dsh 退出码 ${result.status === null ? '未知' : result.status}${detail === '' ? '' : `：${detail}`}` }
  }
  return { ok: true, output: summarizeOutput(output) }
}

// --- rollback --------------------------------------------------------------

/**
 * Save the profile files `dsh plugin add` may rewrite, so a failed install can be
 * undone byte for byte. Each plugin gets its own directory: a run that installs
 * two packages in one profile must not overwrite the first one's copy.
 */
export function saveProfileState({ profileDir, rollbackDir, tag }) {
  const dir = join(rollbackDir, 'plugins', tag)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const saved = []
  for (const file of ['package.json', 'pnpm-lock.yaml']) {
    const from = join(profileDir, file)
    if (!existsSync(from)) continue
    const to = join(dir, file)
    copyFileSync(from, to)
    chmodSync(to, 0o600)
    saved.push({ file, from, to })
  }
  return { dir, saved }
}

function linkPathFor(profileDir, name) {
  return join(profileDir, 'node_modules', ...String(name).split('/'))
}

/**
 * Undo a failed install: drop the half-written copy, put the previous directory
 * back, restore the profile files, and remove whatever pnpm linked in
 * `node_modules` (S2: `plugin remove` does leave that link behind).
 */
export function rollbackPluginInstall({ saved, targetPath, backupPath, name = null, profileDir = null }) {
  const problems = []
  if (targetPath !== null) {
    try {
      rmSync(targetPath, { recursive: true, force: true })
    } catch (error) {
      problems.push(`新目录未能删除：${error.message}`)
    }
  }
  if (backupPath !== null) {
    try {
      renameSync(backupPath, targetPath)
    } catch (error) {
      problems.push(`旧目录没能还原：${error.message}`)
    }
  }
  for (const item of saved) {
    try {
      copyFileSync(item.to, item.from)
    } catch (error) {
      problems.push(`profile ${item.file} 未能还原：${error.message}`)
    }
  }
  if (profileDir !== null && name !== null) {
    const link = linkPathFor(profileDir, name)
    try {
      lstatSync(link)
      rmSync(link, { recursive: true, force: true })
    } catch { /* nothing linked */ }
  }
  return problems
}

/** Human summary of one install attempt for the CLI output. */
export function describePluginResult(row) {
  if (row.action === 'installed') return `${row.name}@${row.version ?? '未知版本'}`
  if (row.action === 'skipped') return `${row.name}（${row.reason ?? '已跳过'}）`
  return `${row.name}（${row.reason ?? '失败'}）`
}
