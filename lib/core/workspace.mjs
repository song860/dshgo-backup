// Workspace discovery, filtering and staging copy.
//
// This is the only module that reads arbitrary user directories. It never
// follows symlinks, never descends into $DSH_HOME or the shared backup
// directory, and never writes to the source. Everything it leaves out is
// recorded with a reason, so the export report can say what is missing instead
// of silently producing an incomplete backup.
import { copyFileSync, closeSync, chmodSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { NO_CWD_DIR, isInside, isSafeArchivePath } from './paths.mjs'
import { readJson } from './report.mjs'
import { listSessionFiles, readHeader, supported } from './session.mjs'

// Limits are about "can this archive be read back", not disk space: the phone
// has ~100 GB free and the whole device backup is ~110 MB. See the plan §3.3.
export const WORKSPACE_MAX_FILES = 200000
export const WORKSPACE_MAX_BYTES = 20 * 1024 * 1024 * 1024
export const WORKSPACE_MAX_FILE_BYTES = 1024 * 1024 * 1024
/** How many skipped entries the manifest keeps per workspace (counts are exact). */
export const WORKSPACE_SKIP_LIMIT = 50

/** Never a workspace: whole system roots and the shared-storage root. */
export const REJECTED_WORKSPACE_ROOTS = ['/', '/proc', '/sys', '/dev', '/data', '/sdcard']

/** Directories that never carry recoverable content. */
const ALWAYS_EXCLUDED_DIRS = new Set(['.cache', 'cache', 'tmp', '.tmp', '__pycache__', '.venv'])
const EXCLUDED_FILE_SUFFIXES = ['.log']

/**
 * Why an entry was left out. `unexpected` reasons make the job report itself as
 * partial; the policy ones (node_modules, caches, sensitive names) are the
 * documented defaults and do not.
 */
export const WORKSPACE_SKIP_REASONS = {
  excluded: '按规则排除',
  'node_modules': 'node_modules（默认排除，可 --include-node-modules）',
  cache: '缓存或临时目录',
  sensitive: '疑似敏感文件（默认不备份，可 --include-sensitive）',
  'too-large': '超过单文件上限',
  symlink: '符号链接（不跟随）',
  special: '设备/管道等特殊文件',
  'unsafe-name': '文件名不适合打包',
  'dsh-home': 'DSH_HOME 内的路径',
  persistent: '共享备份目录内的路径',
  unreadable: '无法读取',
  changed: '复制期间文件发生变化',
  missing: '复制前文件已消失',
}
const PROBLEM_REASONS = new Set(['unreadable', 'changed', 'missing', 'too-large', 'unsafe-name'])

// --- discovery -------------------------------------------------------------

function samePath(left, right) {
  return resolve(left) === resolve(right)
}

function isInsideOrEqual(parent, child) {
  return samePath(parent, child) || isInside(parent, child)
}

/** A path plus its realpath, so a symlinked $DSH_HOME cannot slip past a check. */
function guardedRoots(...paths) {
  const roots = []
  for (const path of paths) {
    if (path === null || path === undefined) continue
    const resolved = resolve(path)
    if (!roots.includes(resolved)) roots.push(resolved)
    try {
      const real = realpathSync(path)
      if (!roots.includes(real)) roots.push(real)
    } catch { /* not created yet */ }
  }
  return roots
}

/** Workspaces registered in storages/workspace.json (tables.workspaces values). */
export function registryWorkspaces(dshHome) {
  const table = readJson(join(dshHome, 'storages', 'workspace.json'), null)?.tables?.workspaces
  const out = []
  if (Array.isArray(table)) {
    // other engine versions may store rows instead of an object map
    for (const record of table) {
      if (record !== null && typeof record === 'object' && typeof record.path === 'string') {
        out.push({ path: record.path, title: typeof record.title === 'string' ? record.title : null })
      }
    }
    return out
  }
  if (table === null || typeof table !== 'object') return out
  for (const record of Object.values(table)) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) continue
    if (typeof record.path !== 'string' || record.path === '') continue
    out.push({ path: record.path, title: typeof record.title === 'string' ? record.title : null })
  }
  return out
}

/** Every cwd a persisted session points at, sorted; `_no-cwd` sessions have none. */
export function sessionWorkspacePaths(dshHome) {
  if (!supported()) return { paths: [], error: '当前 Node 不支持 zstd，无法从会话推断工作区' }
  const paths = new Set()
  for (const entry of listSessionFiles(dshHome)) {
    if (entry.projectKey === NO_CWD_DIR) continue
    try {
      const header = readHeader(entry.file, entry.compression)
      if (typeof header.cwd === 'string' && header.cwd.startsWith('/')) paths.add(resolve(header.cwd))
    } catch {
      // a damaged log cannot tell us where it ran; the export reports it elsewhere
    }
  }
  return { paths: [...paths].sort(), error: null }
}

/**
 * Check one candidate workspace. Returns the resolved paths on success, or a
 * human-readable reason why it cannot be backed up.
 */
function inspectWorkspace(raw, { dshHome, persistentRoot }) {
  const abs = resolve(raw)
  let stat
  try {
    stat = lstatSync(abs)
  } catch (error) {
    return { reason: error.code === 'ENOENT' ? '目录不存在' : `无法访问：${error.message}` }
  }
  if (stat.isSymbolicLink()) return { reason: '符号链接' }
  if (!stat.isDirectory()) return { reason: '不是目录' }
  try {
    readdirSync(abs)
  } catch (error) {
    return { reason: `不可读：${error.code ?? error.message}` }
  }
  let real = abs
  try { real = realpathSync(abs) } catch { /* keep the resolved path */ }
  const engineRoots = guardedRoots(dshHome)
  const sharedRoots = guardedRoots(persistentRoot)
  for (const target of [abs, real]) {
    if (REJECTED_WORKSPACE_ROOTS.includes(target)) return { reason: '系统目录或共享存储根目录' }
    if (engineRoots.some((root) => isInsideOrEqual(root, target))) return { reason: 'DSH_HOME 内（含子目录）' }
    if (sharedRoots.some((root) => isInsideOrEqual(root, target))) return { reason: '备份共享目录内' }
  }
  return { path: abs, realPath: real }
}

/**
 * Merge all known workspaces: registry, session cwds and explicit CLI paths.
 * Deduplicated by realpath; the registry contributes the title and wins on
 * order, so a renamed/relocated cwd does not duplicate a registered one.
 */
export function discoverWorkspaces({ dshHome, persistentRoot = null, extraPaths = [], sessionCwds = null }) {
  const candidates = []
  for (const item of registryWorkspaces(dshHome)) candidates.push({ ...item, source: 'registry' })
  let cwdError = null
  let cwds = sessionCwds
  if (cwds === null) {
    const read = sessionWorkspacePaths(dshHome)
    cwds = read.paths
    cwdError = read.error
  }
  for (const cwd of cwds ?? []) candidates.push({ path: cwd, title: null, source: 'session' })
  for (const extra of extraPaths) candidates.push({ path: extra, title: null, source: 'cli' })

  const seen = new Set()
  const reported = new Set()
  const workspaces = []
  const skipped = []
  for (const candidate of candidates) {
    if (typeof candidate.path !== 'string' || candidate.path.trim() === '') continue
    const inspected = inspectWorkspace(candidate.path, { dshHome, persistentRoot })
    if (inspected.reason !== undefined) {
      const key = `${candidate.path}\u0000${inspected.reason}`
      if (!reported.has(key)) {
        reported.add(key)
        skipped.push({ path: candidate.path, source: candidate.source, reason: inspected.reason })
      }
      continue
    }
    if (seen.has(inspected.realPath)) continue
    seen.add(inspected.realPath)
    workspaces.push({
      path: inspected.path,
      realPath: inspected.realPath,
      title: candidate.title ?? basename(inspected.path),
      source: candidate.source,
    })
  }
  return { workspaces, skipped, cwdError }
}

// --- filters ---------------------------------------------------------------

/** `*.log` and similar names never carry anything worth restoring. */
function isExcludedFileName(name) {
  return EXCLUDED_FILE_SUFFIXES.some((suffix) => name.toLowerCase().endsWith(suffix))
}

/**
 * Filename-level secret rule (§3.6). `.env.example` / `.env.sample` /
 * `.env.template` are documentation, not secrets, so they stay.
 */
export function matchesSensitiveName(name) {
  if (/^\.env\.(example|sample|template)$/i.test(name)) return false
  if (/^\.env(\.|$)/i.test(name)) return true
  return /\.(pem|key|p12)$/i.test(name)
    || /^id_rsa/i.test(name)
    || /credential/i.test(name)
    || /token/i.test(name)
}

/** Compile a comma-separated `--workspace-exclude` list into matchers. */
export function compileExcludePatterns(patterns) {
  return patterns.map((pattern) => {
    if (typeof pattern !== 'string' || pattern.trim() === '') throw new Error('排除规则不能为空')
    if (pattern.startsWith('/')) throw new Error(`排除规则不能是绝对路径：${pattern}`)
    let source = '^'
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]
      if (ch === '*') {
        if (pattern[i + 1] === '*') { source += '.*'; i++ }
        else source += '[^/]*'
      } else if (ch === '?') {
        source += '[^/]'
      } else {
        source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      }
    }
    return new RegExp(`${source}$`)
  })
}

function matchesAny(matchers, rel, name) {
  return matchers.some((matcher) => matcher.test(rel) || matcher.test(name))
}

// --- content audit ---------------------------------------------------------

const SCAN_MAX_FILES = 2000
const SCAN_MAX_BYTES = 256 * 1024
const SCAN_READ_BYTES = 64 * 1024
const SCAN_WARNINGS_LIMIT = 20
const SCAN_EXTENSIONS = new Set([
  '.md', '.txt', '.json', '.jsonl', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.html', '.css', '.rs', '.go', '.java', '.c', '.h', '.cpp',
])
// Deliberately the same patterns the settings audit uses, plus a mixed-case
// base64 blob: a pasted key should warn, a normal prose file must not.
const SECRET_PATTERNS = [
  ['sk- 密钥', /sk-[A-Za-z0-9]{8,}/],
  ['Bearer 令牌', /Bearer\s+[A-Za-z0-9._-]{8,}/],
  ['token 赋值', /\btoken\s*[:=]\s*\S{8,}/i],
  ['高熵串', /(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{40,}={0,2}/],
]

function secretKinds(path) {
  let fd
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  const buffer = Buffer.alloc(SCAN_READ_BYTES)
  let read = 0
  try {
    read = readSync(fd, buffer, 0, buffer.length, 0)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
  if (read === 0) return null
  const head = buffer.subarray(0, read)
  if (head.includes(0)) return null // binary
  const text = head.toString('utf8')
  const kinds = SECRET_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind)
  return kinds.length > 0 ? kinds : null
}

function isScannableName(name) {
  const lower = name.toLowerCase()
  return [...SCAN_EXTENSIONS].some((extension) => lower.endsWith(extension))
}

// --- collection ------------------------------------------------------------

function emptyCounts() {
  return {}
}

function bump(counts, reason) {
  counts[reason] = (counts[reason] ?? 0) + 1
}

function classifyDirent(entry, full) {
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'
  if (entry.isSymbolicLink()) return 'symlink'
  // some filesystems (and Android's fuse view) report DT_UNKNOWN
  try {
    const stat = lstatSync(full)
    if (stat.isSymbolicLink()) return 'symlink'
    if (stat.isDirectory()) return 'directory'
    if (stat.isFile()) return 'file'
    return 'other'
  } catch {
    return 'unreadable'
  }
}

/**
 * Walk one workspace and produce the plan: regular files to copy, directories
 * to preserve (including empty ones), skips with reasons and secret warnings.
 *
 * Filename hits are policy exclusions; content hits only warn, because matching
 * `token=` in prose would otherwise exclude ordinary documentation.
 */
export function collectWorkspaceFiles(root, options = {}) {
  const {
    includeNodeModules = false,
    includeSensitive = false,
    excludePatterns = [],
    maxFileBytes = WORKSPACE_MAX_FILE_BYTES,
    allowOversize = false,
    dshHome = null,
    persistentRoot = null,
    scanSecrets = true,
  } = options
  const matchers = compileExcludePatterns(excludePatterns)
  const engineRoots = guardedRoots(dshHome)
  const sharedRoots = guardedRoots(persistentRoot)
  const files = []
  const dirs = []
  const sensitive = []
  const contentWarnings = []
  const skipped = []
  const skippedCounts = emptyCounts()
  let totalBytes = 0
  let contentWarningTotal = 0
  let scanned = 0

  const record = (rel, reason) => {
    bump(skippedCounts, reason)
    if (skipped.length < WORKSPACE_SKIP_LIMIT) skipped.push({ path: rel, reason })
  }

  const stack = [{ rel: '', full: root }]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current.full, { withFileTypes: true })
    } catch {
      record(current.rel === '' ? '.' : current.rel, 'unreadable')
      continue
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const childRel = current.rel === '' ? entry.name : `${current.rel}/${entry.name}`
      const full = join(current.full, entry.name)
      const kind = classifyDirent(entry, full)
      if (kind === 'symlink') {
        record(childRel, 'symlink')
        continue
      }
      if (kind === 'unreadable') {
        record(childRel, 'unreadable')
        continue
      }
      if (kind === 'other') {
        record(childRel, 'special')
        continue
      }
      // never pack the engine's own data or the backups directory, even when a
      // workspace happens to contain them (a workspace registered as /root would)
      if (engineRoots.some((root) => isInsideOrEqual(root, full))) {
        record(childRel, 'dsh-home')
        continue
      }
      if (sharedRoots.some((root) => isInsideOrEqual(root, full))) {
        record(childRel, 'persistent')
        continue
      }
      if (!isSafeArchivePath(childRel)) {
        record(childRel, 'unsafe-name')
        continue
      }
      if (kind === 'directory') {
        if (ALWAYS_EXCLUDED_DIRS.has(entry.name)) {
          record(childRel, 'cache')
          continue
        }
        if (!includeNodeModules && entry.name === 'node_modules') {
          record(childRel, 'node_modules')
          continue
        }
        if (matchesAny(matchers, childRel, entry.name)) {
          record(childRel, 'excluded')
          continue
        }
        dirs.push(childRel)
        stack.push({ rel: childRel, full })
        continue
      }
      // regular file
      if (isExcludedFileName(entry.name) || matchesAny(matchers, childRel, entry.name)) {
        record(childRel, 'excluded')
        continue
      }
      const isSensitive = matchesSensitiveName(entry.name)
      if (isSensitive && !includeSensitive) {
        sensitive.push({ path: childRel })
        record(childRel, 'sensitive')
        continue
      }
      let stat
      try {
        stat = lstatSync(full)
      } catch {
        record(childRel, 'unreadable')
        continue
      }
      if (stat.isSymbolicLink()) {
        record(childRel, 'symlink')
        continue
      }
      if (!stat.isFile()) {
        record(childRel, 'special')
        continue
      }
      if (!allowOversize && stat.size > maxFileBytes) {
        record(childRel, 'too-large')
        continue
      }
      files.push({ rel: childRel, full, bytes: stat.size, x: (stat.mode & 0o111) !== 0, sensitive: isSensitive })
      totalBytes += stat.size
      if (scanSecrets && scanned < SCAN_MAX_FILES && stat.size > 0 && stat.size <= SCAN_MAX_BYTES && isScannableName(entry.name)) {
        scanned++
        const kinds = secretKinds(full)
        if (kinds !== null) {
          contentWarningTotal++
          if (contentWarnings.length < SCAN_WARNINGS_LIMIT) contentWarnings.push({ path: childRel, kinds })
        }
      }
    }
  }

  return {
    root,
    files,
    dirs,
    totalBytes,
    skipped,
    skippedCounts,
    sensitive,
    contentWarnings,
    contentWarningTotal,
    scanned,
  }
}

/**
 * Copy a collected plan into `destRoot` (staging/workspace/<key>). Files that
 * change while being read are retried; a file that stays unstable is skipped
 * and reported rather than archived in an unknown state.
 *
 * The source mode is not trusted: only the exec bit travels, everything else
 * becomes 0600/0700 so a world-writable source file cannot leak into the
 * archive's permissions.
 */
export function copyWorkspaceFiles(plan, destRoot) {
  mkdirSync(destRoot, { recursive: true, mode: 0o700 })
  for (const rel of plan.dirs) mkdirSync(join(destRoot, rel), { recursive: true, mode: 0o700 })
  const copied = []
  const skipped = []
  const skippedCounts = emptyCounts()
  let bytes = 0
  for (const file of plan.files) {
    const target = join(destRoot, file.rel)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    let copiedOne = false
    let reason = 'unreadable'
    for (let attempt = 0; attempt < 3 && !copiedOne; attempt++) {
      try {
        const before = statSync(file.full)
        if (!before.isFile()) {
          reason = 'special'
          break
        }
        copyFileSync(file.full, target)
        const after = statSync(file.full)
        const written = statSync(target)
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || written.size !== before.size) {
          reason = 'changed'
          continue
        }
        chmodSync(target, file.x ? 0o700 : 0o600)
        copied.push({ rel: file.rel, bytes: written.size, x: file.x })
        bytes += written.size
        copiedOne = true
      } catch (error) {
        if (error.code === 'ENOSPC') throw error
        reason = error.code === 'ENOENT' ? 'missing' : 'unreadable'
      }
    }
    if (!copiedOne) {
      bump(skippedCounts, reason)
      if (skipped.length < WORKSPACE_SKIP_LIMIT) skipped.push({ path: file.rel, reason })
    }
  }
  return { copied, skipped, skippedCounts, bytes }
}

// --- limits and space ------------------------------------------------------

/**
 * Pre-flight check for the archive-wide budgets. Returns a message when the
 * export must stop (and how to override it), or null. `--allow-oversize` is
 * deliberately separate from `--force`: one is about conflicts, the other
 * about size.
 */
export function checkWorkspaceLimits({ files, bytes, maxFiles, maxBytes, allowOversize }) {
  if (allowOversize) return null
  if (files > maxFiles) {
    return `工作区文件数 ${files} 超过上限 ${maxFiles}（--workspace-max-files，确实要备份请加 --allow-oversize）`
  }
  if (bytes > maxBytes) {
    return `工作区合计 ${Math.round(bytes / 1024 / 1024)} MB 超过上限 ${Math.round(maxBytes / 1024 / 1024)} MB（--workspace-max-bytes，确实要备份请加 --allow-oversize）`
  }
  return null
}

/**
 * A tar carries one member per file *and* per directory, and the reader refuses
 * more than MAX_ENTRIES. The file budget alone does not catch a tree of empty
 * directories, so this is checked before anything is copied.
 */
export function checkEntryBudget({ files, dirs, extra = 0, maxEntries }) {
  const total = files + dirs + extra
  if (total > maxEntries) {
    return `归档条目预估 ${total} 超过上限 ${maxEntries}（每个文件和目录各占一个 tar 条目，可用 --workspace-exclude 缩小范围）`
  }
  return null
}

/**
 * Expected disk needs for the workspace payload, in bytes. The archive is not
 * compressed, so it is the payload plus a tar header and a manifest tuple per
 * file; staging and the archive exist at the same time, and the shared copy is
 * a third copy until staging is cleaned (§3.4: peak ≈ 3×, not 2.4×).
 */
export function spaceNeeds({ files, bytes }, { mirror = true, out = false } = {}) {
  const archive = bytes + files * 1024 + 1024 * 1024
  return {
    staging: bytes,
    archive,
    shared: mirror ? archive : 0,
    out: out ? archive : 0,
  }
}

/** True for a skip reason that should make the job report `partial`. */
export function isProblemReason(reason) {
  return PROBLEM_REASONS.has(reason)
}

/** Human summary of skip counts, e.g. "node_modules 2、sensitive 1". */
export function describeSkipCounts(counts) {
  return Object.entries(counts)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => `${WORKSPACE_SKIP_REASONS[reason] ?? reason} ${count}`)
    .join('、')
}