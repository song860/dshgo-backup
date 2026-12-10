// Workspace discovery, filtering and staging copy.
//
// This is the only module that reads arbitrary user directories. It never
// follows symlinks, never descends into $DSH_HOME or the shared backup
// directory, and never writes to the source. Everything it leaves out is
// recorded with a reason, so the export report can say what is missing instead
// of silently producing an incomplete backup.
import { accessSync, chmodSync, closeSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { NO_CWD_DIR, isInside, isSafeArchivePath } from './paths.mjs'
import { sha256File } from './manifest.mjs'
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
 * A restore target must obey the same boundaries as an export source: an archive
 * is not trusted, so a crafted `originalPath` (or `--workspace-map` target) may
 * not point at a system root, the engine home or the shared backup directory.
 * The fallback directory under $DSH_HOME is created by us and not checked here.
 */
export function restorableWorkspaceTarget(raw, { dshHome = null, persistentRoot = null } = {}) {
  // export always writes an absolute originalPath; a relative one is a crafted
  // or corrupted manifest, and resolving it against the cwd would be a surprise
  if (typeof raw !== 'string' || !isAbsolute(raw) || raw.includes('\u0000')) {
    return { ok: false, reason: '必须是绝对路径' }
  }
  const abs = resolve(raw)
  const engineRoots = guardedRoots(dshHome)
  const sharedRoots = guardedRoots(persistentRoot)
  let real = abs
  try { real = realpathSync(abs) } catch { /* not created yet */ }
  for (const candidate of [abs, real]) {
    if (REJECTED_WORKSPACE_ROOTS.includes(candidate)) return { ok: false, reason: '系统目录或共享存储根目录' }
    if (engineRoots.some((root) => isInsideOrEqual(root, candidate))) return { ok: false, reason: 'DSH_HOME 内（含子目录）' }
    if (sharedRoots.some((root) => isInsideOrEqual(root, candidate))) return { ok: false, reason: '备份共享目录内' }
  }
  return { ok: true, path: abs }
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

// Contents are only audited to warn, never to exclude, so the work is bounded
// but the bounds are meant to be generous: every text file is read in full up
// to SCAN_FULL_BYTES, and only files larger than that are sampled head+tail.
// The cost is about 6 ms per MiB (byte-level entropy scan plus three literal
// patterns), so SCAN_TOTAL_BYTES is a wall-clock guard for pathological
// workspaces, and whatever it cuts off is reported rather than dropped.
// Fewer files but much bigger ones: source trees are mostly small files (cheap,
// low risk), while the file that actually carries a pasted key is often a big
// dump. The byte budget is the real guard on export time.
export const SCAN_DEFAULTS = {
  maxFiles: 2000,
  fullBytes: 64 * 1024 * 1024,
  sampleBytes: 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
}
const SCAN_WARNINGS_LIMIT = 20
const SCAN_EXTENSIONS = new Set([
  '.md', '.txt', '.json', '.jsonl', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.html', '.css', '.rs', '.go', '.java', '.c', '.h', '.cpp',
])
// The three literal rules run on the decoded text (cheap: ~1.5 ms/MiB for all
// of them). The generic "looks like a key" rule is a hand-written byte scan:
// as a regex with three lookaheads it backtracked quadratically on long runs of
// one character, which is exactly what minified bundles and logs are made of.
const LITERAL_CHECKS = [
  ['sk- 密钥', (text) => /sk-[A-Za-z0-9_-]{8,}/.test(text)],
  ['Bearer 令牌', (text) => /Bearer\s+[A-Za-z0-9._-]{8,}/.test(text)],
  ['token 赋值', (text) => /\btoken\s*[:=]\s*\S{8,}/i.test(text)],
]

const BASE64_BYTE = new Uint8Array(256)
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') {
  BASE64_BYTE[ch.charCodeAt(0)] = 1
}
const ENTROPY_RUN = 40

/** A run of 40+ base64 characters that mixes upper case, lower case and digits. */
function hasHighEntropyRun(buffer) {
  let run = 0
  let upper = 0
  let lower = 0
  let digit = 0
  for (let i = 0; i < buffer.length; i++) {
    const byte = buffer[i]
    if (BASE64_BYTE[byte] === 0) {
      run = 0
      upper = 0
      lower = 0
      digit = 0
      continue
    }
    run++
    if (byte >= 65 && byte <= 90) upper = 1
    else if (byte >= 97 && byte <= 122) lower = 1
    else if (byte >= 48 && byte <= 57) digit = 1
    if (run >= ENTROPY_RUN && upper && lower && digit) return true
  }
  return false
}

function readWindow(fd, offset, length) {
  const buffer = Buffer.alloc(length)
  return buffer.subarray(0, readSync(fd, buffer, 0, length, offset))
}

/**
 * Read a file for the content audit. Everything up to SCAN_FULL_BYTES is read
 * whole; above that only the first and last SCAN_SAMPLE_BYTES are read, joined
 * with a newline so a run straddling the two windows cannot match as one blob.
 * The caller counts how many files were sampled, so the gap is visible.
 */
function scanFileForSecrets(path, size, fullBytes, sampleBytes) {
  let fd
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  let buffer
  const sampled = size > fullBytes
  try {
    if (!sampled) {
      buffer = readWindow(fd, 0, size)
    } else {
      const head = readWindow(fd, 0, sampleBytes)
      const tail = readWindow(fd, size - sampleBytes, sampleBytes)
      buffer = Buffer.concat([head, Buffer.from('\n'), tail])
    }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
  if (buffer.length === 0) return null
  if (buffer.subarray(0, 8192).includes(0)) return null // binary
  const text = buffer.toString('utf8')
  const kinds = LITERAL_CHECKS.filter(([, matches]) => matches(text)).map(([kind]) => kind)
  if (hasHighEntropyRun(buffer)) kinds.push('高熵串')
  return { kinds, read: buffer.length, sampled }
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
    scanLimits = {},
    maxEntries = Infinity,
  } = options
  const scanMaxFiles = scanLimits.maxFiles ?? SCAN_DEFAULTS.maxFiles
  const scanFullBytes = scanLimits.fullBytes ?? SCAN_DEFAULTS.fullBytes
  const scanSampleBytes = scanLimits.sampleBytes ?? SCAN_DEFAULTS.sampleBytes
  const scanTotalBytes = scanLimits.totalBytes ?? SCAN_DEFAULTS.totalBytes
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
  let scanBytes = 0
  const scanSkipped = { files: 0, budget: 0, sampled: 0 }
  // a view that only wants an estimate stops early instead of walking 100k files
  let seenEntries = 0
  let truncated = false

  const record = (rel, reason) => {
    bump(skippedCounts, reason)
    if (skipped.length < WORKSPACE_SKIP_LIMIT) skipped.push({ path: rel, reason })
  }

  const stack = [{ rel: '', full: root }]
  while (stack.length > 0) {
    if (truncated) break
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
      seenEntries++
      if (seenEntries > maxEntries) {
        truncated = true
        break
      }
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
      if (scanSecrets && stat.size > 0 && isScannableName(entry.name)) {
        if (scanned >= scanMaxFiles) {
          scanSkipped.files++
        } else if (scanBytes >= scanTotalBytes) {
          scanSkipped.budget++
        } else {
          const found = scanFileForSecrets(full, stat.size, scanFullBytes, scanSampleBytes)
          if (found !== null) {
            scanned++
            scanBytes += found.read
            if (found.sampled) scanSkipped.sampled++
            if (found.kinds.length > 0) {
              contentWarningTotal++
              if (contentWarnings.length < SCAN_WARNINGS_LIMIT) contentWarnings.push({ path: childRel, kinds: found.kinds })
            }
          }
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
    scanBytes,
    scanSkipped,
    truncated,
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
    return `归档条目预估 ${total} 超过上限 ${maxEntries}（每个文件和目录各占一个 tar 条目；工作区可用 --workspace-exclude 缩小范围）`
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

// --- restore ---------------------------------------------------------------
//
// The rules of §3.5 in one place. A restore never writes into a directory that
// already has content: it either goes back to the original path (which did not
// exist), lands beside it, or — with the explicit flags — renames the old
// directory aside first. Everything is staged next to the target (not in
// $DSH_HOME) so the final rename stays on one filesystem, checked by hash and
// only then swapped in.

function canWriteDirectory(dir) {
  try {
    if (!statSync(dir).isDirectory()) return false
    accessSync(dir, constants.W_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** `candidate`, `candidate-1`, `candidate-2`… whichever does not exist yet. */
function uniquePath(candidate) {
  if (!existsSync(candidate)) return candidate
  for (let index = 1; ; index++) {
    const next = `${candidate}-${index}`
    if (!existsSync(next)) return next
  }
}

/**
 * Decide where one workspace lands. Pure apart from creating the parent
 * directory, so a test can pass `writable` to simulate an unwritable target.
 *
 * - missing → the original path itself (nothing to overwrite, sessions match)
 * - present and empty → a sibling, unless `inPlace`/`overwrite` says otherwise
 * - present with content → a sibling, unless `overwrite`
 * - `overwrite` renames the old directory to `<path>.bak-<stamp>` and restores in place
 * - unwritable → `<fallbackRoot>/<stamp>/<basename>`
 */
export function planWorkspaceTarget({
  originalPath,
  mapTo = null,
  inPlace = false,
  overwrite = false,
  stamp,
  fallbackRoot,
  writable = canWriteDirectory,
  dryRun = false,
}) {
  const original = resolve(originalPath)
  const target = resolve(mapTo ?? originalPath)
  const mapped = target !== original
  const fallback = (reason) => {
    const path = uniquePath(join(fallbackRoot, stamp, basename(original)))
    if (!dryRun) {
      try { mkdirSync(dirname(path), { recursive: true }) } catch { /* reported below */ }
    }
    if (!writable(dirname(path)) && !dryRun) throw new Error(`原路径与兜底目录都不可写（${reason}）`)
    return { action: 'fallback', targetPath: path, backupPath: null, mapped: false, reason }
  }
  const parent = dirname(target)
  if (dryRun) {
    // the panel previews the decision; creating parents is the restore's job
    if (existsSync(parent) && !writable(parent)) return fallback('上级目录不可写')
  } else {
    try {
      mkdirSync(parent, { recursive: true })
    } catch {
      return fallback('无法创建上级目录')
    }
    if (!writable(parent)) return fallback('上级目录不可写')
  }
  let stat = null
  try {
    stat = lstatSync(target)
  } catch (error) {
    if (error.code !== 'ENOENT') return fallback(error.code ?? error.message)
  }
  if (stat === null) return { action: 'new', targetPath: target, backupPath: null, mapped, reason: null }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return {
      action: 'sibling',
      targetPath: uniquePath(`${target}-restored-${stamp}`),
      backupPath: null,
      mapped,
      reason: '原路径不是目录（未改动它）',
    }
  }
  let empty = false
  try {
    empty = readdirSync(target).length === 0
  } catch {
    empty = false
  }
  if (empty && (inPlace || overwrite)) {
    return { action: 'replace-empty', targetPath: target, backupPath: uniquePath(`${target}.bak-${stamp}`), mapped, reason: null }
  }
  if (overwrite) {
    return { action: 'replace', targetPath: target, backupPath: uniquePath(`${target}.bak-${stamp}`), mapped, reason: null }
  }
  return {
    action: 'sibling',
    targetPath: uniquePath(`${target}-restored-${stamp}`),
    backupPath: null,
    mapped,
    reason: empty ? '原路径已存在且为空目录（默认不动它，加 --workspace-in-place 可原地恢复）' : '原路径已存在且有内容',
  }
}

/**
 * Swap a verified staging directory into place. `replace*` renames the old
 * directory aside first; if the second rename fails the original is put back, so
 * an interrupted restore never leaves a half-written directory.
 */
export function placeWorkspace({ stage, targetPath, placement, backupPath = null }) {
  const replace = placement === 'replace' || placement === 'replace-empty'
  let movedAside = false
  if (replace) {
    if (backupPath === null || !existsSync(targetPath)) throw new Error('覆盖恢复缺少可备份的旧目录')
    if (existsSync(backupPath)) throw new Error(`备份路径已存在：${backupPath}`)
    renameSync(targetPath, backupPath)
    movedAside = true
  } else if (existsSync(targetPath)) {
    // never write into a directory someone created while we were staging
    throw new Error(`目标已存在：${targetPath}`)
  }
  try {
    renameSync(stage, targetPath)
  } catch (error) {
    if (movedAside) {
      try {
        if (!existsSync(targetPath)) renameSync(backupPath, targetPath)
      } catch { /* report the original error */ }
    }
    throw error
  }
  // the placeholder was empty: there is nothing to keep for the user
  if (placement === 'replace-empty' && backupPath !== null) rmSync(backupPath, { recursive: true, force: true })
}

/** Every directory and regular file under a staging root; refuses specials. */
function walkWorkspaceTree(root) {
  const files = []
  const dirs = []
  const stack = ['']
  while (stack.length > 0) {
    const rel = stack.pop()
    const dir = rel === '' ? root : join(root, rel)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      const full = join(dir, entry.name)
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      if (!isDirectory && !isFile) {
        const stat = lstatSync(full)
        isDirectory = stat.isDirectory()
        isFile = stat.isFile()
        if (!isDirectory && !isFile) throw new Error(`工作区里出现非常规文件：${childRel}`)
      }
      if (isDirectory) {
        dirs.push(childRel)
        stack.push(childRel)
        continue
      }
      files.push({ rel: childRel, full })
    }
  }
  return { files, dirs }
}

/**
 * Restore one workspace payload. The file set has to match the manifest exactly
 * and every file is hashed after staging — a mismatch throws before anything is
 * renamed into place, so a damaged archive can never produce a half workspace.
 *
 * Permissions are rebuilt from the `x` marker only (0700/0600); tar's
 * `--no-same-permissions` dropped them, and copying the source mode would let a
 * setuid bit back onto the phone.
 */
export async function restoreWorkspaceFiles({ sourceDir, key, entries, targetPath, action, backupPath = null, stagingTag }) {
  const prefix = `workspace/${key}/`
  const expected = new Map()
  for (const entry of entries ?? []) {
    if (typeof entry.path !== 'string' || !entry.path.startsWith(prefix)) continue
    const rel = entry.path.slice(prefix.length)
    if (rel === '' || !isSafeArchivePath(rel)) throw new Error(`工作区文件路径非法：${entry.path}`)
    expected.set(rel, entry)
  }
  const stage = join(dirname(targetPath), `.dshgo-restore-${stagingTag}-${key}`)
  rmSync(stage, { recursive: true, force: true })
  try {
    cpSync(sourceDir, stage, { recursive: true, force: true })
    const staged = walkWorkspaceTree(stage)
    const seen = new Set()
    let bytes = 0
    for (const file of staged.files) {
      const entry = expected.get(file.rel)
      if (entry === undefined) throw new Error(`归档里有清单未登记的工作区文件：${key}/${file.rel}`)
      if (statSync(file.full).size !== entry.bytes) throw new Error(`工作区文件大小不符：${key}/${file.rel}`)
      if (await sha256File(file.full) !== entry.sha256) throw new Error(`工作区文件哈希不符：${key}/${file.rel}`)
      seen.add(file.rel)
      bytes += entry.bytes
    }
    for (const rel of expected.keys()) {
      if (!seen.has(rel)) throw new Error(`归档缺少工作区文件：${key}/${rel}`)
    }
    chmodSync(stage, 0o700)
    for (const rel of staged.dirs) chmodSync(join(stage, rel), 0o700)
    for (const file of staged.files) chmodSync(file.full, expected.get(file.rel).x === true ? 0o700 : 0o600)
    placeWorkspace({ stage, targetPath, placement: action, backupPath })
    return { files: staged.files.length, dirs: staged.dirs.length, bytes }
  } finally {
    // after a successful rename the stage no longer exists; on any failure the
    // partial copy is removed so nothing is left next to the user's directory
    rmSync(stage, { recursive: true, force: true })
  }
}

/**
 * Pick the workspaces a restore should write. `all` skips a workspace nested in
 * another selected one (the parent already carries its files); an explicit list
 * restores exactly what was named, even when that duplicates content.
 */
export function selectWorkspacesForRestore({ workspaces, value }) {
  const list = (Array.isArray(workspaces) ? workspaces : [])
    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.originalPath === 'string')
  if (value === undefined || value === null || value === '' || value === 'none') {
    return { mode: 'none', selected: [], skipped: [], notes: [] }
  }
  const parentOf = (workspace, pool) => pool.find((other) => (
    other.key !== workspace.key
    && isInside(resolve(other.originalPath), resolve(workspace.originalPath))
  ))
  if (value === 'all') {
    const selected = []
    const skipped = []
    for (const workspace of list) {
      const parent = parentOf(workspace, list)
      if (parent !== undefined) {
        skipped.push({
          key: workspace.key,
          originalPath: workspace.originalPath,
          reason: `已包含在工作区 ${parent.key}（${parent.originalPath}），本次不单独恢复（--workspace ${workspace.key} 可单独恢复）`,
        })
        continue
      }
      selected.push(workspace)
    }
    return { mode: 'all', selected, skipped, notes: [] }
  }
  const items = String(value).split(',').map((item) => item.trim()).filter(Boolean)
  if (items.length === 0) throw new Error('--workspace 需要 all、none、工作区 key 或原路径')
  const selected = []
  const seen = new Set()
  for (const item of items) {
    let found = list.find((workspace) => workspace.key === item)
    if (found === undefined && isAbsolute(item)) {
      found = list.find((workspace) => resolve(workspace.originalPath) === resolve(item))
    }
    if (found === undefined) {
      const available = list.map((workspace) => workspace.key).join('、') || '无'
      throw new Error(`归档里没有这个工作区：${item}（可选 ${available}）`)
    }
    if (seen.has(found.key)) continue
    seen.add(found.key)
    selected.push(found)
  }
  const notes = []
  for (const workspace of selected) {
    if (parentOf(workspace, selected) !== undefined) {
      notes.push(`工作区 ${workspace.key}（${workspace.originalPath}）包含在另一个已选工作区里，两者都恢复会多一份重复内容`)
    }
  }
  return { mode: 'list', selected, skipped: [], notes }
}

/**
 * Undo the workspace half of a restore without deleting user data: a restored
 * directory is renamed to `<path>.rollback-<stamp>`, and an overwritten original
 * comes back from its `.bak` (deepest path first, so nesting is safe).
 */
export function rollbackWorkspaces({ workspaces, stamp }) {
  const results = []
  const saved = (Array.isArray(workspaces) ? workspaces : [])
    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.targetPath === 'string')
  saved.sort((left, right) => right.targetPath.length - left.targetPath.length)
  for (const item of saved) {
    const target = item.targetPath
    try {
      let aside = null
      if (existsSync(target)) {
        aside = uniquePath(`${target}.rollback-${stamp}`)
        renameSync(target, aside)
      }
      let restoredBackup = false
      if (item.placement === 'replace' && typeof item.backupPath === 'string' && existsSync(item.backupPath)) {
        renameSync(item.backupPath, target)
        restoredBackup = true
      }
      results.push({
        key: item.key,
        targetPath: target,
        placement: item.placement,
        action: restoredBackup ? 'restored-backup' : (aside === null ? 'skipped' : 'moved-aside'),
        aside,
      })
    } catch (error) {
      results.push({ key: item.key, targetPath: target, action: 'failed', reason: error.message })
    }
  }
  return results
}