#!/usr/bin/env node
// dshgo-backup — session and host-settings backup for dsh-go.
// Runs with plain Node. Restore uses the installed session validator when available.
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupLayout, encodeSegment, isInside, isoNow, persistentArchivesDir, persistentCliDir, persistentPluginDir, persistentRoot, resolveDshHome, timestamp } from '../lib/core/paths.mjs'
import { decodeLog, detectRootCompression, listSessionFiles, logName, readHeader, supported } from '../lib/core/session.mjs'
import { restoreSessionSelection, sessionReceipt } from '../lib/core/session-restore.mjs'
import { archivedSessionIds } from '../lib/core/archived.mjs'
import { ATTACHMENT_MAX_BYTES, attachmentRows, collectAttachments, restoreAttachments, writeAttachments } from '../lib/core/attachments.mjs'
import { copyArchive, checkImportSpace, createImportStage, finishImportStage, matchingArchive } from '../lib/core/archive-io.mjs'
import { MAX_ENTRIES, createArchive, extractArchive, listEntries, readMember, verifyArchiveShape } from '../lib/core/archive.mjs'
import { MAX_MANIFEST_BYTES, assertManifest, createManifest, finalizeManifest, sha256File, serializeManifest, summarizeManifest } from '../lib/core/manifest.mjs'
import { bundleDigest, bundleMetadata, copyPluginBundle, looksLikePlugin, packPluginTarball } from '../lib/core/plugin.mjs'
import { SETTINGS, SETTING_BY_KEY, exportSettings, restoreSettings, rollbackSettingSnapshot, settingsForRestore, settingsForExport } from '../lib/core/settings.mjs'
import { SCAN_DEFAULTS, WORKSPACE_MAX_BYTES, WORKSPACE_MAX_FILE_BYTES, WORKSPACE_MAX_FILES, WORKSPACE_SKIP_LIMIT, checkEntryBudget, checkWorkspaceLimits, collectWorkspaceFiles, copyWorkspaceFiles, describeSkipCounts, discoverWorkspaces, isProblemReason, planWorkspaceTarget, restorableWorkspaceTarget, restoreWorkspaceFiles, rollbackWorkspaces, selectWorkspacesForRestore, spaceNeeds } from '../lib/core/workspace.mjs'
import { allocateSafeName, collectPluginFiles, copyPluginPlan, describePluginSkips, discoverNativePlugins, safePluginName } from '../lib/core/plugins.mjs'
import { checkStagedPlugin, chooseProfile, copyStagedPlugin, describePluginResult, planPluginTarget, pluginTargetPath, registeredPlugins, rollbackPluginInstall, runDshPlugin, satisfiesDshRange, saveProfileState, selectPluginsForRestore } from '../lib/core/plugin-restore.mjs'
import { acquireLock, createJob, ensureLayout, errorSummary, latestStatus, readStatus, releaseLock, runningStatus, writeStatus } from '../lib/core/job.mjs'
import { collectEnvironment, validateEnvironment, planEnvironment, installEnvironment } from '../lib/core/env.mjs'
import { DEFAULT_PLUGIN_DATA_MAX_BYTES, collectPluginData, declarationOfPluginDir, installNpmGlobals, npmGlobalRows, pluginNpmPlan, restorePluginData, startPluginService } from '../lib/core/plugin-data.mjs'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { DEFAULT_SCOPE, PRESETS, SCOPE_KINDS, kindLabel, normalizeScope, pendingScopeKinds, scopeLabel, validateScope } from '../lib/core/scope.mjs'
import { createRestoreSteps, restoreOutcome, setRestoreStep, stepAction } from '../lib/core/restore-steps.mjs'
import { checkSessionReceipt, fileDigest, inspectRestoredSession, rollbackReason, sessionInUse } from '../lib/core/rollback.mjs'
import { addIndexEntry, deleteArchive, findRestore, listReports, loadIndex, loadLedger, mergedArchives, pruneStores, rebuildIndex, removeLedgerEntry, sidecarPathFor, upsertLedgerEntry, writeJson, writeReport, readJson } from '../lib/core/report.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_VERSION = readPluginVersion()
const PLUGIN_NAME = readPluginName() ?? 'dshgo-backup'

function ownPackage() {
  try {
    return JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

function readPluginVersion() {
  return ownPackage()?.version ?? '0.1.0'
}

function readPluginName() {
  const name = ownPackage()?.name
  return typeof name === 'string' && name !== '' ? name : null
}

/**
 * Best-effort title for a session, read from the engine's projection cache
 * (a derived cache: read-only, never backed up). Falls back to null so the
 * caller can show an id instead.
 */
function sessionTitle(dshHome, sessionId) {
  try {
    const file = join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
    const record = JSON.parse(readFileSync(file, 'utf8'))
    const title = record?.record?.rows?.title?.val
    if (typeof title !== 'string') return null
    const cleaned = title.replace(/\s+/g, ' ').trim()
    return cleaned === '' ? null : cleaned.slice(0, 40)
  } catch {
    return null
  }
}

function dshVersion() {
  const root = process.env.DSH_ROOT ?? '/opt/dsh'
  for (const candidate of [
    join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(root, 'package.json'),
  ]) {
    try {
      return JSON.parse(readFileSync(candidate, 'utf8')).version ?? 'unknown'
    } catch { /* try next */ }
  }
  return 'unknown'
}

// Everything here is chat data: keep new files private even on a shared umask.
try { process.umask(0o077) } catch { /* platforms without umask support */ }

class CliError extends Error {
  constructor(message, code = 1) {
    super(message)
    this.exitCode = code
  }
}

// Any flag not listed here is a typo, not a new feature: the CLI is a write tool,
// so silently ignoring `--sesion` would restore every session instead of one.
const BOOLEAN_OPTIONS = new Set([
  'json', 'force', 'rebuild', 'allow-engine', 'include-no-cwd', 'allow-orphan', 'no-mirror',
  'settings-only', 'recover-shared', 'keep-failed-import', 'include-node-modules', 'include-sensitive', 'allow-oversize',
  'preview-all', 'allow-engine-settings',
  'install-deps', 'dry-run', 'install-plugin-deps', 'start-services',
  'all', 'workspace-in-place', 'workspace-overwrite', 'scan', 'no-scan', 'include-archived', 'no-repair-attachments',
])
const VALUE_OPTIONS = new Set([
  'dsh-home', 'session', 'settings', 'job', 'out', 'archive', 'keep-full', 'keep-session',
  'with', 'workspace', 'workspace-exclude', 'workspace-max-file', 'workspace-max-files', 'workspace-max-bytes',
  'workspace-map', 'workspace-dir', 'plugins', 'dsh-version',
  'deps-plan', 'archive-sha256', 'scan-max-files', 'scan-max-file-size', 'scan-budget', 'preset', 'attachments-max-bytes',
  'plugin-data-max-bytes',
])

function parseArgs(argv) {
  const options = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const key = arg.slice(2)
    if (BOOLEAN_OPTIONS.has(key)) {
      options[key] = true
      continue
    }
    // Reject unknown flags: a typo such as --sesion must not silently fall back
    // to "restore every session".
    if (!VALUE_OPTIONS.has(key)) throw new CliError(`未知参数：${arg}`, 3)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new CliError(`${arg} 需要一个值`)
    options[key] = value
    i++
  }
  return { options, positional }
}

// --- export scope -----------------------------------------------------------

function parseWith(value) {
  const kinds = String(value).split(',').map((kind) => kind.trim()).filter(Boolean)
  if (kinds.length === 0) throw new CliError('--with 至少选择一项备份内容', 3)
  if (new Set(kinds).size !== kinds.length) throw new CliError('--with 有重复项', 3)
  try { return normalizeScope(kinds).kinds } catch (error) { throw new CliError(`--with ${error.message}`, 3) }
}

/** Byte cap for attachment payloads; validated before any task is created. */
function pluginDataLimit(options) {
  const raw = options['plugin-data-max-bytes']
  if (raw === undefined) return DEFAULT_PLUGIN_DATA_MAX_BYTES
  if (!/^[0-9]+$/u.test(String(raw)) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1024 * 1024) {
    throw new CliError('--plugin-data-max-bytes 需要至少 1 MiB 的整数（字节）', 3)
  }
  return Number(raw)
}

function attachmentLimit(options) {
  const raw = options['attachments-max-bytes']
  if (raw === undefined) return ATTACHMENT_MAX_BYTES
  if (!/^[0-9]+$/u.test(String(raw)) || !Number.isSafeInteger(Number(raw))) {
    throw new CliError('--attachments-max-bytes 需要非负整数（字节）', 3)
  }
  return Number(raw)
}

/** Resolve syntax to one scope; downstream code never needs to know the preset. */
function selectedScope(options) {
  if (options.preset !== undefined && options.with !== undefined) throw new CliError('--with 与 --preset 不能一起用', 3)
  let kinds
  if (options.preset !== undefined) {
    if (!Object.hasOwn(PRESETS, options.preset)) throw new CliError('--preset 不支持该值（可选 quick/full）', 3)
    const conflicts = ['workspace', 'plugins', 'settings'].filter((key) => options[key] !== undefined)
    if (conflicts.length > 0) throw new CliError(`--preset 不能同时使用 --${conflicts.join('/--')}`, 3)
    kinds = [...PRESETS[options.preset]]
  } else {
    kinds = options.with === undefined
      ? [...(options.workspace === undefined ? DEFAULT_SCOPE : ['sessions', 'settings'])]
      : parseWith(options.with)
    if (options.workspace !== undefined) {
      if (options.with !== undefined && !kinds.includes('workspace')) throw new CliError('--workspace 需要 --with 里包含 workspace', 3)
      if (!kinds.includes('workspace')) kinds.push('workspace')
    }
  }
  try {
    return validateScope({ kinds, includeArchived: options['include-archived'] === true })
  } catch (error) { throw new CliError(error.message, 3) }
}

const SETTINGS_KINDS = ['settings', 'preferences', 'engine']
const PRIVACY_NOTICE = '归档未加密；设置中的已知凭据字段会移除，无法安全处理的设置会跳过。分享前请人工检查。'
function selectedSettingKeys(options, kinds, restoring = false) {
  let keys
  if (options.settings === 'none') return []
  if (options.settings !== undefined && options.settings !== 'default') keys = String(options.settings).split(',').map(key => key.trim()).filter(Boolean)
  else if (kinds !== undefined) return settingsForExport(undefined, kinds).map(entry => entry.key)
  else if (restoring) return settingsForRestore().map(entry => entry.key)
  try { return settingsForExport(keys).map(entry => entry.key) }
  catch (error) { throw new CliError(error.message, 3) }
}

function scopeDevelopmentWarnings(scope) {
  const warnings = pendingScopeKinds(scope).map((kind) => `${kindLabel(kind)}尚未接入，本次未备份（范围模型已就绪）`)
  // No empty archive disguised as a successful backup of an unimplemented kind.
  if (scope.kinds.every((kind) => pendingScopeKinds([kind]).length > 0)) {
    throw new CliError(warnings.join('；'), 3)
  }
  return warnings
}

/** `--workspace all|current|<path,...>`; paths are resolved and validated later. */
function parseWorkspaceSelection(value) {
  if (value === undefined) return { mode: 'all', paths: [] }
  const raw = String(value).trim()
  if (raw === 'all') return { mode: 'all', paths: [] }
  if (raw === 'current') return { mode: 'paths', paths: [resolve(process.cwd())] }
  const paths = raw.split(',').map((item) => item.trim()).filter(Boolean)
  if (paths.length === 0) throw new CliError('--workspace 需要 all、current 或路径列表', 3)
  for (const path of paths) {
    if (!isAbsolute(path)) throw new CliError(`--workspace 的路径必须写绝对路径：${path}`, 3)
  }
  return { mode: 'paths', paths: paths.map((path) => resolve(path)) }
}

/**
 * `--workspace-map from=to[,...]` for a restore onto a machine whose paths
 * differ. Both sides must be absolute; a duplicate source is a mistake.
 */
function parseWorkspaceMap(value) {
  if (value === undefined) return []
  const pairs = String(value).split(',').map((item) => item.trim()).filter(Boolean)
  const out = []
  for (const pair of pairs) {
    const at = pair.indexOf('=')
    if (at <= 0 || at === pair.length - 1) throw new CliError(`--workspace-map 需要 from=to 形式：${pair}`, 3)
    const from = pair.slice(0, at)
    const to = pair.slice(at + 1)
    if (!isAbsolute(from) || !isAbsolute(to)) throw new CliError(`--workspace-map 两端都要写绝对路径：${pair}`, 3)
    if (out.some((item) => item.from === resolve(from))) throw new CliError(`--workspace-map 的源路径重复：${from}`, 3)
    out.push({ from: resolve(from), to: resolve(to) })
  }
  return out
}

/** A positive number option; `unit` converts MB/GB flags into bytes. */
function numericOption(options, key, fallback, unit = 1) {
  const raw = options[key]
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new CliError(`--${key} 需要一个正数`, 3)
  return Math.round(value * unit)
}

function human(bytes) {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function fmtTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso ?? '')
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function freeBytes(path) {
  try {
    const info = statfsSync(path)
    return info.bavail * info.bsize
  } catch {
    return null
  }
}

function readStable(path, attempts = 3) {
  let lastError
  for (let i = 0; i < attempts; i++) {
    const before = statSync(path)
    const buffer = readFileSync(path)
    const after = statSync(path)
    if (buffer.length === after.size && before.size === after.size && before.mtimeMs === after.mtimeMs) {
      return buffer
    }
    lastError = new Error('文件在读取期间发生变化')
  }
  throw lastError ?? new Error(`无法稳定读取 ${path}`)
}

function walkFiles(root, dir = root) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(root, full))
      continue
    }
    if (!entry.isFile()) continue
    out.push({ full, rel: relative(root, full).split(sep).join('/') })
  }
  return out
}

function payloadSize(manifest) {
  const bytes = manifest.files.reduce((sum, entry) => sum + entry.bytes, 0)
  if (!Number.isSafeInteger(bytes)) throw new CliError('归档文件总大小无效', 3)
  return bytes
}

async function verifyArchive(archivePath, workDir, onPhase = () => {}) {
  const full = resolve(archivePath)
  if (!existsSync(full)) throw new CliError(`找不到归档：${full}`, 3)
  // the sidecar is advisory only (it lives next to the archive it describes);
  // it can flag a damaged file but a missing one never blocks verification
  const sidecarPath = sidecarPathFor(full)
  // A task-owned archive.part has no sidecar. Never pass the archive itself
  // to readJson: it would read the entire tar into memory before failing JSON.
  const sidecar = sidecarPath === full ? null : readJson(sidecarPath, null)
  const actualSha = await sha256File(full)
  if (sidecar?.sha256 && sidecar.sha256 !== actualSha) {
    throw new CliError('归档 sha256 与 sidecar 不一致，文件可能已损坏', 3)
  }
  const entries = listEntries(full)
  const manifestText = readMember(full, 'manifest.json')
  if (Buffer.byteLength(manifestText) > MAX_MANIFEST_BYTES) throw new CliError('manifest.json 过大', 3)
  let manifest
  try {
    manifest = JSON.parse(manifestText)
  } catch (error) {
    throw new CliError('manifest.json 无法解析，请换一份备份', 3)
  }
  // validates and decodes the compact v2 file tuples (v1 object entries pass through)
  manifest = assertManifest(manifest)
  // exact member set before a single byte is extracted: a tar can carry members
  // the manifest never lists, and extraction would otherwise write them
  verifyArchiveShape(entries, manifest)
  mkdirSync(workDir, { recursive: true })
  const free = freeBytes(workDir)
  const needed = Math.ceil(payloadSize(manifest) * 1.2)
  if (free !== null && free < needed) {
    throw new CliError(`解包空间不足：需要约 ${human(needed)}，可用 ${human(free)}`, 5)
  }
  const extractionDir = join(workDir, 'extracted')
  onPhase('extract')
  extractArchive(full, extractionDir)
  onPhase('verify')
  const problems = []
  for (const entry of manifest.files) {
    const target = join(extractionDir, entry.path)
    if (!existsSync(target)) {
      problems.push(`归档缺少文件：${entry.path}`)
      continue
    }
    const stat = statSync(target)
    if (stat.size !== entry.bytes) problems.push(`大小不符：${entry.path}`)
    const digest = await sha256File(target)
    if (digest !== entry.sha256) problems.push(`哈希不符：${entry.path}`)
  }
  for (const entry of manifest.sessions) {
    const file = join(extractionDir, entry.file)
    if (!existsSync(file)) continue
    try {
      const compression = entry.file.endsWith('.zstd') ? 'zstd' : 'none'
      const header = readHeader(file, compression)
      if (header.id !== entry.originalId) problems.push(`会话 id 与清单不符：${entry.file}`)
      const log = decodeLog(readStable(file), compression)
      if (log.header.id !== header.id) problems.push(`会话头部不一致：${entry.file}`)
    } catch (error) {
      problems.push(`会话损坏：${entry.path ?? entry.file}（${error.message}）`)
    }
  }
  if (problems.length > 0) throw new CliError(`归档校验失败：\n${problems.slice(0, 10).join('\n')}`, 3)
  return { archivePath: full, sha256: actualSha, manifest, extractionDir, workDir }
}

/**
 * The sidecar next to an archive: a summary the panel can read in bulk, plus the
 * archive hash. The full manifest (with its per-file list) stays inside the tar.
 */
function writeSidecar(archivePath, manifest, sha256) {
  writeJson(sidecarPathFor(archivePath), { ...summarizeManifest(manifest), sha256 })
}

function retention(options) {
  const full = Number(options['keep-full'])
  const session = Number(options['keep-session'])
  return {
    keepFull: Number.isInteger(full) && full > 0 ? full : 2,
    keepSession: Number.isInteger(session) && session > 0 ? session : 5,
  }
}

/**
 * Unique archive name. Must check BOTH stores: with single-copy storage the
 * private dir is empty between runs, so checking it alone would let a second
 * export in the same second overwrite the mirrored archive.
 */
function archiveName(layout, suffix = '') {
  const base = `dshgo-backup-${timestamp()}`
  for (let counter = 0; ; counter++) {
    const candidate = `${base}${counter === 0 ? '' : `-${counter}`}${suffix}.tar`
    if (!existsSync(join(layout.archives, candidate)) && !existsSync(join(persistentArchivesDir(), candidate))) {
      return candidate
    }
  }
}

function requireNoRunningJob(layout) {
  const running = runningStatus(layout)
  if (running) throw new CliError(`已有任务在运行：${running.label ?? running.id}`, 4)
}

async function cmdExport({ options }) {
  const scope = selectedScope(options)
  const scopeWarnings = scopeDevelopmentWarnings(scope)
  const kinds = scope.kinds
  const withSessions = kinds.includes('sessions')
  const withSettings = kinds.some(kind => SETTINGS_KINDS.includes(kind))
  const settingKeys = selectedSettingKeys(options, kinds)
  const withWorkspace = kinds.includes('workspace')
  const withPlugins = kinds.includes('plugins')
  const withPluginData = kinds.includes('plugin-data')
  const withAttachments = kinds.includes('attachments')
  const attachmentMaxBytes = attachmentLimit(options)
  if (withSessions && !supported()) throw new CliError('当前 Node 不支持 zstd，无法读写会话', 3)
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  requireNoRunningJob(layout)
  process.stderr.write(`${PRIVACY_NOTICE}\n`)
  const label = `备份${scopeLabel(scope)}`
  const job = createJob(layout, { kind: 'export', label, id: options.job })
  const staging = join(layout.tmp, `job-${job.id}`, 'staging')
  const startedAt = Date.now()
  let partPath = null
  try {
    acquireLock(layout, job.id)
    // every kind may legitimately produce zero files (a plugin-only backup with
    // only npm-installed plugins), but staging must exist for the manifest walk
    mkdirSync(staging, { recursive: true })
    if (withSessions) mkdirSync(join(staging, 'sessions'), { recursive: true })
    writeStatus(layout, job.id, { phase: 'collect', progress: 5 })

    const all = listSessionFiles(dshHome)
    const visible = withSessions
      ? all.filter((entry) => options['include-no-cwd'] ? true : entry.projectKey !== '_no-cwd')
      : []
    // Archived sessions are engine state, not ours: a damaged registry only
    // downgrades the default filter, it never blocks the export.
    const archived = withSessions && !scope.includeArchived
      ? archivedSessionIds(dshHome)
      : { ids: new Set(), warning: null }
    const archivedDirs = new Set([...archived.ids].map((id) => encodeSegment(id)))
    const candidates = scope.includeArchived
      ? visible
      : visible.filter((entry) => !archivedDirs.has(entry.encodedId))
    const archivedSkipped = visible.length - candidates.length
    const manifest = createManifest({
      dshVersion: dshVersion(),
      nodeVersion: process.version.replace(/^v/, ''),
      compression: detectRootCompression(dshHome) ?? 'zstd',
      createdBy: { plugin: PLUGIN_NAME, version: PLUGIN_VERSION },
    })
    manifest.scope = scope
    const skipped = []
    const warnings = [...scopeWarnings]
    if (archived.warning !== null) warnings.push(archived.warning)
    // One entry per exported session, fed to the attachment collector after the
    // loop so a missing attachment never aborts the session itself.
    const attachmentSessions = []
    let done = 0
    for (const entry of candidates) {
      done++
      writeStatus(layout, job.id, { phase: 'sessions', progress: Math.min(60, 5 + Math.round((done / Math.max(1, candidates.length)) * 55)), detail: `${done}/${candidates.length}` })
      try {
        const buffer = readStable(entry.file)
        const log = decodeLog(buffer, entry.compression)
        const dirId = entry.encodedId
        const idFromHeader = log.header.id
        if (!matchesEncoded(dirId, idFromHeader)) {
          skipped.push({ id: idFromHeader, reason: '目录名与会话 id 不匹配' })
          continue
        }
        const rel = `sessions/${entry.projectKey}/${dirId}/${logName(entry.compression)}`
        const target = join(staging, rel)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, buffer, { mode: 0o600 })
        manifest.sessions.push({
          originalId: idFromHeader,
          projectKey: entry.projectKey,
          cwd: log.header.cwd ?? null,
          // label material for the picker: the title lives in the projection
          // cache, the timestamp in the session header
          createdAt: typeof log.header.createdAt === 'number' ? log.header.createdAt : null,
          title: sessionTitle(dshHome, idFromHeader),
          file: rel,
          bytes: buffer.length,
          sha256: await sha256File(target),
          isSeeded: log.header.isSeeded === true,
          isSubagent: log.header.origin === 'subagent',
          parentSession: log.header.parentSession ?? null,
        })
        if (withAttachments) attachmentSessions.push({ originalId: idFromHeader, rows: attachmentRows(log.events) })
        if (log.tornTail) warnings.push(`会话 ${idFromHeader} 尾部不完整，已备份可读部分`)
      } catch (error) {
        skipped.push({ id: entry.encodedId, reason: error.message })
      }
    }

    let attachmentExport = { entries: [], files: [], bySession: new Map(), missing: 0, unique: 0, bytes: 0 }
    if (withAttachments) {
      writeStatus(layout, job.id, { phase: 'attachments', progress: 64 })
      attachmentExport = await collectAttachments({ dshHome, sessions: attachmentSessions, maxBytes: attachmentMaxBytes })
      await writeAttachments(staging, attachmentExport.files)
      manifest.attachments = attachmentExport.entries
      for (const entry of manifest.sessions) {
        const info = attachmentExport.bySession.get(entry.originalId)
          ?? { attachmentIds: [], missingAttachments: 0, inheritedEventCount: 0 }
        entry.attachmentIds = info.attachmentIds
        entry.missingAttachments = info.missingAttachments
        entry.inheritedEventCount = info.inheritedEventCount
      }
      if (attachmentExport.missing > 0) {
        warnings.push(`${attachmentExport.missing} 个附件找不到或不可读，未写入归档；恢复时会显示占位`)
      }
    }

    let settings = []
    const settingsSkipped = []
    if (withSettings) {
      writeStatus(layout, job.id, { phase: 'settings', progress: 65 })
      settings = exportSettings(dshHome, staging, settingKeys, { report: settingsSkipped })
      for (const entry of settingsSkipped) warnings.push(`${entry.label}：${entry.reason}`)
      for (const entry of settings) {
        for (const warning of entry.warnings ?? []) warnings.push(`${entry.target}：${warning}`)
      }
    }
    manifest.settings = settings

    let pluginResults = []
    let pluginAssigned = []
    let pluginProblemSkips = 0
    let pluginEntries = 0
    if (withPlugins) {
      writeStatus(layout, job.id, { phase: 'scan-plugin', progress: 66 })
      const outcome = exportPlugins({ dshHome, layout, job, staging, options, manifest, warnings })
      pluginResults = outcome.results
      pluginAssigned = outcome.plugins
      pluginProblemSkips = outcome.problemSkips
      pluginEntries = outcome.entryCount
    }

    let pluginData = { entries: [], files: 0, bytes: 0, skippedPlugins: [], warnings: [] }
    if (withPluginData) {
      writeStatus(layout, job.id, { phase: 'plugin-data', progress: 70 })
      pluginData = collectPluginData({ home: homedir(), plugins: pluginAssigned, staging, maxBytes: pluginDataLimit(options) })
      manifest.pluginData = pluginData.entries
      for (const warning of pluginData.warnings) warnings.push(warning)
      for (const skipped of pluginData.skippedPlugins) warnings.push(`插件数据未备份：${skipped.plugin}（${skipped.reason}）`)
    }

    let workspaceResults = []
    let workspaceProblemSkips = 0
    if (withWorkspace) {
      writeStatus(layout, job.id, { phase: 'scan-workspace', progress: 68 })
      // reused when the same run exported sessions: no second pass over the logs
      const sessionCwds = withSessions
        ? manifest.sessions.map((entry) => entry.cwd).filter((cwd) => typeof cwd === 'string' && cwd.startsWith('/'))
        : null
      const outcome = exportWorkspaces({ dshHome, layout, job, staging, options, manifest, sessionCwds, extraEntries: pluginEntries + pluginData.files, warnings })
      workspaceResults = outcome.results
      workspaceProblemSkips = outcome.problemSkips
    }

    let environment = null
    if (kinds.includes('environment')) {
      writeStatus(layout, job.id, { phase: 'environment', progress: 82 })
      const collected = collectEnvironment({ dsh: dshVersion() })
      writeJson(join(staging, 'environment.json'), collected)
      environment = { count: ['apt', 'npm', 'pip'].reduce((n, key) => n + collected[key].length, 0), probes: collected.probes }
      writeJson(join(layout.root, 'environment-cache.json'), environment)
      for (const [manager, probe] of Object.entries(collected.probes)) {
        if (!probe.ok) warnings.push(`${manager} 依赖清单采集失败，见报告`)
        else if (probe.skipped > 0) warnings.push(`${manager} 有 ${probe.skipped} 个非固定版本或本地来源条目未备份，其余正常包已保留`)
      }
    }

    manifest.files = walkFiles(staging)
      .filter((item) => item.rel !== 'manifest.json')
      .map((item) => {
        const stat = statSync(item.full)
        const entry = { path: item.rel, bytes: stat.size }
        // tar -x --no-same-permissions drops the mode bits; the restore re-applies
        // +x from this marker, so it has to be recorded here
        if ((stat.mode & 0o111) !== 0) entry.x = true
        return entry
      })
    for (const entry of manifest.files) {
      entry.sha256 = await sha256File(join(staging, entry.path))
    }
    finalizeManifest(manifest)
    writeFileSync(join(staging, 'manifest.json'), serializeManifest(manifest))

    writeStatus(layout, job.id, { phase: 'archive', progress: 90 })
    const name = archiveName(layout)
    const archivePath = join(layout.archives, name)
    partPath = `${archivePath}.part`
    createArchive(partPath, staging)
    const listed = new Set(listEntries(partPath).map((entry) => entry.name))
    for (const entry of manifest.files) {
      if (!listed.has(entry.path)) throw new CliError(`归档缺少已登记文件：${entry.path}`)
    }
    const archiveSha = await sha256File(partPath)
    renameSync(partPath, archivePath)
    try { chmodSync(archivePath, 0o600) } catch { /* ignore */ }
    const archiveBytes = statSync(archivePath).size
    writeSidecar(archivePath, manifest, archiveSha)
    let exportedTo = null
    if (options.out) {
      const outDir = resolve(options.out)
      mkdirSync(outDir, { recursive: true })
      const free = freeBytes(outDir)
      if (free !== null && free < archiveBytes * 1.2) throw new CliError('下载目录空间不足', 5)
      const target = join(outDir, name)
      copyFileSync(archivePath, target)
      copyFileSync(sidecarPathFor(archivePath), sidecarPathFor(target))
      const copiedSha = await sha256File(target)
      if (copiedSha !== archiveSha) {
        rmSync(target, { force: true })
        throw new CliError('复制到下载目录后校验失败，已删除副本', 3)
      }
      exportedTo = target
    }

    let persistentPath = null
    let pluginBundle = null
    if (options['no-mirror'] !== true) {
      persistentPath = await mirrorToPersistent(name, archivePath, archiveSha)
      if (persistentPath === null) {
        warnings.push('共享存储不可写，备份只在私有目录，卸载 App 会丢失')
      } else {
        // one copy only: the durable one
        rmSync(archivePath, { force: true })
        rmSync(sidecarPathFor(archivePath), { force: true })
      }
      pluginBundle = await publishPluginBundle(dshHome)
      if (pluginBundle === null) warnings.push('插件包未能发布到共享存储，重装后要手动重建插件')
      if (publishPortableCli(pluginBundle, dshHome) === null) warnings.push('命令行副本未能发布到共享存储')
      if (pluginBundle !== null && pluginBundle.tarball === null) warnings.push('插件 tgz 未能写入共享存储：App「从本地导入」不可用，仍可用目录方式安装')
    }
    addIndexEntry(layout, {
      file: name,
      bytes: archiveBytes,
      sha256: archiveSha,
      createdAt: manifest.createdAt,
      sessions: manifest.sessions.length,
      settings: manifest.settings.map((entry) => entry.target),
      workspaces: manifest.workspaces.length,
      plugins: manifest.plugins.length,
      pluginData: (manifest.pluginData ?? []).length,
      totalBytes: manifest.totals.bytes,
      location: persistentPath === null ? 'private' : 'persistent',
    })
    // Nothing was written to the shared store here, so its copies are still the
    // durable ones: pruning would delete exactly what this run did not replace.
    const pruned = options['no-mirror'] === true ? [] : pruneStores(layout, persistentArchivesDir(), retention(options)).removed

    const result = {
      archive: persistentPath ?? archivePath,
      name,
      exportedTo,
      bytes: archiveBytes,
      sessions: manifest.sessions.length,
      archivedSkipped,
      environment,
      privacyNotice: PRIVACY_NOTICE,
      settingsSkipped,
      settings: manifest.settings.map((entry) => entry.target),
      scope,
      pendingKinds: pendingScopeKinds(scope),
      workspaces: workspaceResults,
      workspaceFiles: workspaceResults.reduce((sum, item) => sum + item.files, 0),
      workspaceBytes: workspaceResults.reduce((sum, item) => sum + item.bytes, 0),
      plugins: pluginResults,
      pluginFiles: pluginResults.reduce((sum, item) => sum + item.files, 0),
      pluginBytes: pluginResults.reduce((sum, item) => sum + item.bytes, 0),
      attachments: {
        count: attachmentExport.entries.length,
        unique: attachmentExport.unique,
        bytes: attachmentExport.bytes,
        missing: attachmentExport.missing,
      },
      pluginData: {
        plugins: pluginData.entries.length,
        files: pluginData.files,
        bytes: pluginData.bytes,
        skipped: pluginData.skippedPlugins.length,
      },
      skipped,
      warnings,
      pruned,
      persistentPath,
      pluginBundle,
      durationMs: Date.now() - startedAt,
    }
    writeStatus(layout, job.id, {
      state: Object.values(environment?.probes ?? {}).some(p => !p.ok || p.skipped > 0) || skipped.length > 0 || workspaceProblemSkips > 0 || pluginProblemSkips > 0 || scopeWarnings.length > 0 || settingsSkipped.length > 0 || attachmentExport.missing > 0 || pluginData.skippedPlugins.length > 0 ? 'partial' : 'done',
      phase: 'done',
      progress: 100,
      result,
    })
    return { ok: true, result }
  } catch (error) {
    writeStatus(layout, job.id, { state: 'failed', phase: 'failed', error: error.message })
    if (partPath !== null) {
      try { rmSync(partPath, { force: true }) } catch { /* ignore */ }
    }
    throw error
  } finally {
    releaseLock(layout, job.id)
    rmSync(join(layout.tmp, `job-${job.id}`), { recursive: true, force: true })
  }
}

function nearestExisting(path) {
  let current = resolve(path)
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
  return current
}

/**
 * Space pre-flight for a workspace payload. Staging, the private archive and the
 * shared mirror can coexist, so the need is summed per *device* (the phone has a
 * single physical storage behind / and /sdcard) instead of counted twice.
 */
function checkSpaceNeeds({ layout, options, need }) {
  const groups = new Map()
  const add = (dir, bytes) => {
    if (!(bytes > 0)) return
    const probe = nearestExisting(dir)
    if (probe === null) return
    let dev
    try { dev = statSync(probe).dev } catch { return }
    const current = groups.get(dev) ?? { dir: probe, bytes: 0 }
    current.bytes += bytes
    groups.set(dev, current)
  }
  add(layout.tmp, need.staging)
  add(layout.archives, need.archive)
  if (need.shared > 0) add(persistentArchivesDir(), need.shared)
  if (need.out > 0 && options.out !== undefined) add(resolve(options.out), need.out)
  for (const { dir, bytes } of groups.values()) {
    const free = freeBytes(dir)
    if (free !== null && free < bytes) {
      throw new CliError(`空间不足：${dir} 需要约 ${human(bytes)}，可用 ${human(free)}`, 5)
    }
  }
}

/**
 * Stage the profile-registered native plugins into `plugins/<safeName>/` and
 * record the manifest entries. Registry installs are metadata only: the restore
 * runs `dsh plugin add name@version` and downloads them again (§4.2 B).
 * Returns the compact report rows plus the tar entries they add, so the
 * workspace pass can budget the archive-wide 400k entry limit.
 */
function exportPlugins({ dshHome, layout, job, staging, options, manifest, warnings }) {
  const discovery = discoverNativePlugins({ dshHome })
  for (const warning of discovery.warnings) warnings.push(warning)
  if (discovery.plugins.length === 0) {
    warnings.push('没有可备份的插件或预设：只备份 profile 登记过的非官方插件与预设')
    return { results: [], entryCount: 0, problemSkips: 0, plugins: [] }
  }

  const includeNodeModules = options['include-node-modules'] === true
  const collected = []
  for (const plugin of discovery.plugins) {
    // The archive has to carry the tool itself: after an uninstall, a host with
    // no npm/registry and no shared copy would otherwise have no way to run the
    // restore. Its source is small (a few hundred KB), so it is packed even when
    // it came from npm — `kind` becomes local so the restore copies it offline.
    const isSelf = plugin.name === PLUGIN_NAME
    if (plugin.kind === 'npm' && !isSelf) {
      collected.push({
        plugin,
        plan: { files: [], dirs: [], totalBytes: 0, skipped: [], skippedCounts: {}, problemSkips: 0 },
      })
      continue
    }
    if (plugin.kind === 'npm') {
      plugin.kind = 'local'
      warnings.push(`插件 ${plugin.name} 是 npm 包，已额外打包源码：未装插件时可用 tar 解出 CLI 再恢复（不联网，需手动）`)
    }
    try {
      collected.push({ plugin, plan: collectPluginFiles(plugin.sourcePath, { includeNodeModules }) })
    } catch (error) {
      plugin.restorable = false
      plugin.problem = plugin.problem ?? `无法读取插件源码：${error.message}`
      warnings.push(`插件 ${plugin.name} 无法读取源码：${error.message}`)
      collected.push({
        plugin,
        plan: { files: [], dirs: [], totalBytes: 0, skipped: [], skippedCounts: {}, problemSkips: 0 },
      })
    }
  }

  const totals = collected.reduce((sum, item) => ({
    files: sum.files + item.plan.files.length,
    dirs: sum.dirs + item.plan.dirs.length,
    bytes: sum.bytes + item.plan.totalBytes,
  }), { files: 0, dirs: 0, bytes: 0 })
  // budget the plugin payload before copying anything: a package that force-
  // shipped node_modules can otherwise blow MAX_ENTRIES only at archive time
  const entryError = checkEntryBudget({
    files: totals.files,
    dirs: totals.dirs,
    extra: manifest.sessions.length + 16,
    maxEntries: MAX_ENTRIES,
  })
  if (entryError !== null) throw new CliError(entryError, 3)
  checkSpaceNeeds({
    layout,
    options,
    need: spaceNeeds({ files: totals.files, bytes: totals.bytes }, {
      mirror: options['no-mirror'] !== true,
      out: options.out !== undefined,
    }),
  })

  const results = []
  const assigned = []
  const used = new Set()
  let problemSkips = 0
  for (let index = 0; index < collected.length; index++) {
    const { plugin, plan } = collected[index]
    const safeName = allocateSafeName(plugin.name, used)
    assigned.push({ name: plugin.name, safeName, sourcePath: plugin.sourcePath, version: plugin.version })
    writeStatus(layout, job.id, {
      phase: 'copy-plugin',
      progress: 65 + Math.round(((index + 1) / collected.length) * 4),
      detail: `${plugin.name}（${index + 1}/${collected.length}）`,
    })
    let copied = { copied: [], bytes: 0, skipped: [], skippedCounts: {}, problemSkips: 0 }
    let copyError = null
    if (plan.files.length > 0 || plan.dirs.length > 0) {
      const target = join(staging, 'plugins', safeName)
      try {
        copied = copyPluginPlan(plan, target)
      } catch (error) {
        copyError = error.message
        rmSync(target, { recursive: true, force: true })
        if (error.code === 'ENOSPC') throw error
      }
    }
    const skippedCounts = { ...plan.skippedCounts }
    for (const [reason, count] of Object.entries(copied.skippedCounts)) {
      skippedCounts[reason] = (skippedCounts[reason] ?? 0) + count
    }
    const skipTotal = Object.values(skippedCounts).reduce((sum, count) => sum + count, 0)
    if (skipTotal > 0) warnings.push(`插件 ${plugin.name}：跳过 ${skipTotal} 项（${describePluginSkips(skippedCounts)}）`)
    if (copyError !== null) {
      plugin.restorable = false
      plugin.problem = plugin.problem ?? `打包失败：${copyError}`
      warnings.push(`插件 ${plugin.name} 打包失败：${copyError}`)
    } else if (plugin.restorable && plan.problemSkips + copied.problemSkips > 0) {
      plugin.restorable = false
      plugin.problem = `打包时跳过 ${plan.problemSkips + copied.problemSkips} 个文件，包不完整`
      warnings.push(`插件 ${plugin.name} 打包不完整，已标记为不可直接恢复`)
    }
    if (plugin.problem !== null) warnings.push(`插件 ${plugin.name} 已记入备份，但不可直接恢复：${plugin.problem}`)
    if (plugin.kind === 'npm') {
      warnings.push(`插件 ${plugin.name} 是 npm 包（${plugin.version ?? '未知版本'}），只记录版本不打包源码，恢复时需要联网`)
    }
    if (!plugin.restorable) problemSkips++

    const entry = {
      name: plugin.name,
      safeName,
      kind: plugin.kind,
      version: plugin.version,
      source: plugin.source,
      registered: plugin.registered,
      contributes: plugin.contributes,
      dependencies: plugin.dependencies,
      restorable: plugin.restorable,
      files: copied.copied.length,
      bytes: copied.bytes,
    }
    if (plugin.engines !== null) entry.engines = plugin.engines
    if (plugin.kind === 'local') entry.sourcePath = plugin.sourcePath
    if (plugin.bundle === true) entry.bundle = true
    if (plugin.problem !== null) entry.problem = plugin.problem
    manifest.plugins.push(entry)
    results.push({
      name: plugin.name,
      safeName,
      kind: plugin.kind,
      version: plugin.version,
      files: copied.copied.length,
      bytes: copied.bytes,
      restorable: plugin.restorable,
      problem: plugin.problem,
      ...(plugin.bundle === true ? { bundle: true } : {}),
    })
  }
  return { results, entryCount: totals.files + totals.dirs, problemSkips, plugins: assigned }
}

/**
 * Discover, filter and copy every selected workspace into staging, then record
 * the per-workspace manifest entries. Returns the compact report rows.
 * `extraEntries` carries the plugin payload already staged in this archive, so
 * the two passes share one tar-entry budget.
 */
function exportWorkspaces({ dshHome, layout, job, staging, options, manifest, sessionCwds, extraEntries = 0, warnings }) {
  const selection = parseWorkspaceSelection(options.workspace)
  const discovery = discoverWorkspaces({
    dshHome,
    persistentRoot: persistentRoot(),
    extraPaths: selection.mode === 'paths' ? selection.paths : [],
    sessionCwds,
  })
  if (discovery.cwdError) warnings.push(discovery.cwdError)
  for (const item of discovery.skipped) warnings.push(`工作区未包含：${item.path}（${item.reason}）`)
  if (discovery.workspaces.length === 0) {
    throw new CliError('没有可备份的工作区：没有登记过工作区，也没有会话指向可用目录', 3)
  }

  const includeNodeModules = options['include-node-modules'] === true
  const includeSensitive = options['include-sensitive'] === true
  const allowOversize = options['allow-oversize'] === true
  const excludePatterns = options['workspace-exclude'] === undefined
    ? []
    : String(options['workspace-exclude']).split(',').map((item) => item.trim()).filter(Boolean)
  const maxFileBytes = numericOption(options, 'workspace-max-file', WORKSPACE_MAX_FILE_BYTES, 1024 * 1024)
  const maxFiles = numericOption(options, 'workspace-max-files', WORKSPACE_MAX_FILES)
  const maxBytes = numericOption(options, 'workspace-max-bytes', WORKSPACE_MAX_BYTES, 1024 * 1024 * 1024)
  // The content audit is opt-in: filename rules are the real protection, and
  // reading every file to warn about `token=` in prose was scaring users without
  // preventing anything. --no-scan stays accepted so 0.1.34 command lines work.
  const scanSecrets = options.scan === true && options['no-scan'] !== true
  const scanLimits = {
    maxFiles: numericOption(options, 'scan-max-files', SCAN_DEFAULTS.maxFiles),
    fileBytes: numericOption(options, 'scan-max-file-size', SCAN_DEFAULTS.fileBytes, 1024),
    totalBytes: numericOption(options, 'scan-budget', SCAN_DEFAULTS.totalBytes, 1024 * 1024),
  }

  const collected = discovery.workspaces.map((workspace) => ({
    workspace,
    plan: collectWorkspaceFiles(workspace.path, {
      includeNodeModules,
      includeSensitive,
      excludePatterns,
      maxFileBytes,
      allowOversize,
      dshHome,
      persistentRoot: persistentRoot(),
      scanSecrets,
      scanLimits,
    }),
  }))
  const totalFiles = collected.reduce((sum, item) => sum + item.plan.files.length, 0)
  const totalBytes = collected.reduce((sum, item) => sum + item.plan.totalBytes, 0)
  const limitError = checkWorkspaceLimits({ files: totalFiles, bytes: totalBytes, maxFiles, maxBytes, allowOversize })
  if (limitError !== null) throw new CliError(limitError, 3)
  const totalDirs = collected.reduce((sum, item) => sum + item.plan.dirs.length, 0)
  // sessions/settings/plugin payload/roots/manifest are a handful of entries
  // besides the workspaces; +16 is ample
  const entryError = checkEntryBudget({
    files: totalFiles,
    dirs: totalDirs,
    extra: manifest.sessions.length + extraEntries + 16,
    maxEntries: MAX_ENTRIES,
  })
  if (entryError !== null) throw new CliError(entryError, 3)

  checkSpaceNeeds({
    layout,
    options,
    need: spaceNeeds({ files: totalFiles, bytes: totalBytes }, {
      mirror: options['no-mirror'] !== true,
      out: options.out !== undefined,
    }),
  })

  const results = []
  let problemSkips = 0
  for (let index = 0; index < collected.length; index++) {
    const { workspace, plan } = collected[index]
    const key = `w${index + 1}`
    writeStatus(layout, job.id, {
      phase: 'copy-workspace',
      progress: 70 + Math.round((index / collected.length) * 18),
      detail: `${workspace.path}（${index + 1}/${collected.length}）`,
    })
    const copied = copyWorkspaceFiles(plan, join(staging, 'workspace', key))
    const skipCounts = { ...plan.skippedCounts }
    for (const [reason, count] of Object.entries(copied.skippedCounts)) skipCounts[reason] = (skipCounts[reason] ?? 0) + count
    const skipTotal = Object.values(skipCounts).reduce((sum, count) => sum + count, 0)
    const workspaceProblems = Object.entries(skipCounts)
      .filter(([reason]) => isProblemReason(reason))
      .reduce((sum, [, count]) => sum + count, 0)
    problemSkips += workspaceProblems
    if (skipTotal > 0) warnings.push(`工作区 ${workspace.path}：跳过 ${skipTotal} 项（${describeSkipCounts(skipCounts)}）`)
    if (plan.sensitive.length > 0) {
      warnings.push(`工作区 ${workspace.path}：检测到 ${plan.sensitive.length} 个疑似敏感文件（默认不备份，--include-sensitive 可包含）`)
    }
    for (const item of plan.contentWarnings) {
      warnings.push(`工作区文件疑似含密钥：${workspace.path}/${item.path}（${item.kinds.join('、')}）；默认仍会打包，恢复后请自行确认`)
    }
    if (plan.contentWarningTotal > plan.contentWarnings.length) {
      warnings.push(`还有 ${plan.contentWarningTotal - plan.contentWarnings.length} 个文件疑似含密钥，未逐一列出`)
    }
    const scan = plan.scanSkipped ?? {}
    if ((scan.large ?? 0) > 0) {
      const sizeText = `${Math.round(scanLimits.fileBytes / 1024)} KiB`
      warnings.push(`工作区 ${workspace.path}：${scan.large} 个文件超过 ${sizeText}，未做内容扫描（只扫 ${sizeText} 以下的文本文件）`)
    }
    if ((scan.files ?? 0) + (scan.budget ?? 0) > 0) {
      warnings.push(`工作区 ${workspace.path}：另有 ${(scan.files ?? 0) + (scan.budget ?? 0)} 个文件因扫描数量/读取总量上限未扫描`)
    }
    manifest.workspaces.push({
      key,
      originalPath: workspace.path,
      title: workspace.title,
      files: copied.copied.length,
      bytes: copied.bytes,
      skipped: [...plan.skipped, ...copied.skipped].slice(0, WORKSPACE_SKIP_LIMIT),
    })
    results.push({
      key,
      path: workspace.path,
      title: workspace.title,
      files: copied.copied.length,
      bytes: copied.bytes,
      skipped: skipCounts,
      skippedTotal: skipTotal,
      problemSkips: workspaceProblems,
      sensitive: plan.sensitive.length,
      contentWarnings: plan.contentWarningTotal,
      contentScan: scanSecrets ? 'on' : 'off',
      contentScanned: plan.scanned,
      contentSkippedLarge: plan.scanSkipped?.large ?? 0,
      contentUnscanned: (plan.scanSkipped?.files ?? 0) + (plan.scanSkipped?.budget ?? 0),
    })
  }
  return { results, problemSkips }
}

function matchesEncoded(encoded, id) {
  try {
    return encodeIdSafe(id) === encoded
  } catch {
    return false
  }
}

function encodeIdSafe(id) {
  let out = ''
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  if (id === '.') return '~002E'
  if (id === '..') return '~002E~002E'
  return out
}

async function cmdExportSession({ options, positional }) {
  const sessionId = positional[0]
  if (!sessionId) throw new CliError('用法：export-session <sessionId>')
  if (!supported()) throw new CliError('当前 Node 不支持 zstd，无法读写会话', 3)
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  requireNoRunningJob(layout)
  const all = listSessionFiles(dshHome)
  const entry = all.find((item) => item.encodedId === encodeIdSafe(sessionId)) ?? all.find((item) => {
    try { return readHeader(item.file, item.compression).id === sessionId } catch { return false }
  })
  if (!entry) throw new CliError(`找不到会话：${sessionId}`)
  process.stderr.write('归档未加密，会话内容原样保存；分享前请人工检查。\n')
  const job = createJob(layout, { kind: 'export-session', label: '导出对话', id: options.job })
  const staging = join(layout.tmp, `job-${job.id}`, 'staging')
  try {
    acquireLock(layout, job.id)
    const buffer = readStable(entry.file)
    const log = decodeLog(buffer, entry.compression)
    const rel = `sessions/${entry.projectKey}/${entry.encodedId}/${logName(entry.compression)}`
    mkdirSync(dirname(join(staging, rel)), { recursive: true })
    writeFileSync(join(staging, rel), buffer, { mode: 0o600 })
    const manifest = createManifest({
      dshVersion: dshVersion(),
      nodeVersion: process.version.replace(/^v/, ''),
      compression: entry.compression,
      createdBy: { plugin: PLUGIN_NAME, version: PLUGIN_VERSION },
    })
    manifest.sessions.push({
      originalId: log.header.id,
      projectKey: entry.projectKey,
      cwd: log.header.cwd ?? null,
      createdAt: typeof log.header.createdAt === 'number' ? log.header.createdAt : null,
      title: sessionTitle(dshHome, log.header.id),
      file: rel,
      bytes: buffer.length,
      sha256: await sha256File(join(staging, rel)),
      isSeeded: log.header.isSeeded === true,
      isSubagent: log.header.origin === 'subagent',
      parentSession: log.header.parentSession ?? null,
    })
    manifest.settings = []
    // "导出此对话" keeps its pictures and files too: without them a restored copy
    // would show placeholders for content the archive could have carried.
    const attachmentExport = await collectAttachments({
      dshHome,
      sessions: [{ originalId: log.header.id, rows: attachmentRows(log.events) }],
      maxBytes: attachmentLimit(options),
    })
    await writeAttachments(staging, attachmentExport.files)
    manifest.attachments = attachmentExport.entries
    const attachmentInfo = attachmentExport.bySession.get(log.header.id)
    manifest.sessions[0].attachmentIds = attachmentInfo.attachmentIds
    manifest.sessions[0].missingAttachments = attachmentInfo.missingAttachments
    manifest.sessions[0].inheritedEventCount = attachmentInfo.inheritedEventCount
    manifest.files = walkFiles(staging)
      .filter((item) => item.rel !== 'manifest.json')
      .map((item) => {
        const stat = statSync(item.full)
        const file = { path: item.rel, bytes: stat.size }
        if ((stat.mode & 0o111) !== 0) file.x = true
        return file
      })
    for (const entry of manifest.files) entry.sha256 = await sha256File(join(staging, entry.path))
    finalizeManifest(manifest)
    writeFileSync(join(staging, 'manifest.json'), serializeManifest(manifest))
    const name = archiveName(layout, '-session')
    const archivePath = join(layout.archives, name)
    const partPath = `${archivePath}.part`
    createArchive(partPath, staging)
    const archiveSha = await sha256File(partPath)
    renameSync(partPath, archivePath)
    try { chmodSync(archivePath, 0o600) } catch { /* ignore */ }
    writeSidecar(archivePath, manifest, archiveSha)
    addIndexEntry(layout, {
      file: name,
      bytes: statSync(archivePath).size,
      sha256: archiveSha,
      createdAt: manifest.createdAt,
      sessions: 1,
      settings: [],
      totalBytes: manifest.totals.bytes,
    })
    const archiveBytes = statSync(archivePath).size
    let exportedTo = null
    if (options.out) {
      const outDir = resolve(options.out)
      mkdirSync(outDir, { recursive: true })
      const target = join(outDir, name)
      copyFileSync(archivePath, target)
      copyFileSync(sidecarPathFor(archivePath), sidecarPathFor(target))
      exportedTo = target
    }
    const warnings = log.tornTail ? ['会话尾部不完整，导出的是可读部分'] : []
    if (attachmentExport.missing > 0) {
      warnings.push(`${attachmentExport.missing} 个附件找不到或不可读，未写入归档；恢复时会显示占位`)
    }
    let persistentPath = null
    let pluginBundle = null
    if (options['no-mirror'] !== true) {
      persistentPath = await mirrorToPersistent(name, archivePath, archiveSha)
      if (persistentPath === null) {
        warnings.push('共享存储不可写，导出只留在私有目录，卸载 App 会丢失')
      } else {
        rmSync(archivePath, { force: true })
        rmSync(sidecarPathFor(archivePath), { force: true })
      }
      pluginBundle = await publishPluginBundle(dshHome)
      if (pluginBundle === null) warnings.push('插件包未能发布到共享存储，重装后要手动重建插件')
      if (publishPortableCli(pluginBundle, dshHome) === null) warnings.push('命令行副本未能发布到共享存储')
      if (pluginBundle !== null && pluginBundle.tarball === null) warnings.push('插件 tgz 未能写入共享存储：App「从本地导入」不可用，仍可用目录方式安装')
    }
    if (options['no-mirror'] !== true) pruneStores(layout, persistentArchivesDir(), retention(options))
    const result = {
      archive: persistentPath ?? archivePath,
      exportedTo,
      name,
      sessionId: log.header.id,
      events: log.events.length,
      bytes: archiveBytes,
      tornTail: log.tornTail,
      attachments: {
        count: attachmentExport.entries.length,
        unique: attachmentExport.unique,
        bytes: attachmentExport.bytes,
        missing: attachmentExport.missing,
      },
      persistentPath,
      pluginBundle,
      warnings,
    }
    writeStatus(layout, job.id, { state: warnings.length > 0 ? 'partial' : 'done', phase: 'done', progress: 100, result })
    return { ok: true, result }
  } catch (error) {
    writeStatus(layout, job.id, { state: 'failed', phase: 'failed', error: error.message })
    throw error
  } finally {
    releaseLock(layout, job.id)
    rmSync(join(layout.tmp, `job-${job.id}`), { recursive: true, force: true })
  }
}

async function cmdVerify({ options, positional }) {
  const target = positional[0] ?? options.archive
  if (!target) throw new CliError('用法：verify <归档>')
  if (!supported()) throw new CliError('当前 Node 不支持 zstd，无法校验会话', 3)
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  const work = join(layout.tmp, `verify-${Date.now().toString(36)}`)
  try {
    const result = await verifyArchive(resolveReadableArchive(layout, target), work)
    return {
      ok: true,
      result: {
        archive: result.archivePath,
        sha256: result.sha256,
        formatVersion: result.manifest.formatVersion,
        sessions: result.manifest.sessions.length,
        settings: result.manifest.settings.map((entry) => entry.target),
        workspaces: (result.manifest.workspaces ?? []).length,
        plugins: (result.manifest.plugins ?? []).length,
        attachments: (result.manifest.attachments ?? []).length,
        files: result.manifest.files.length,
        bytes: result.manifest.totals.bytes,
        createdAt: result.manifest.createdAt,
      },
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/**
 * Resolve an archive that is only being read (verify): an explicit existing path,
 * the private dir, or the shared dir. Reading shared storage is fine here; only
 * a restore has to go through import first.
 */
function resolveReadableArchive(layout, target) {
  const resolved = resolve(target)
  if (existsSync(resolved)) return resolved
  for (const dir of [layout.archives, persistentArchivesDir()]) {
    const candidate = join(dir, target)
    if (existsSync(candidate)) return candidate
  }
  throw new CliError(`找不到归档：${target}`, 3)
}

/** Names this plugin generates; the private dir only ever holds these. */
const ARCHIVE_NAME_RE = /^dshgo-backup-\d{8}-\d{6}(-\d+)?(-session)?\.tar$/

/**
 * Copy an archive from shared storage (or a download directory) into the private
 * directory, check it, and write our own sidecar.
 *
 * Restore only trusts the private copy: an archive and the sidecar beside it can
 * be replaced together, so the source sidecar is advisory and never copied. The
 * sha256 reported here is computed from the bytes we just wrote.
 */
async function importArchive(layout, sourcePath, { force = false, stage, temporary = false } = {}) {
  const source = resolve(sourcePath)
  if (!existsSync(source)) throw new CliError(`找不到归档：${sourcePath}`, 3)
  if (!lstatSync(source).isFile()) throw new CliError('归档必须是一个普通文件', 3)
  const name = basename(source)
  if (!ARCHIVE_NAME_RE.test(name)) throw new CliError(`不是本插件生成的备份名：${name}（应为 dshgo-backup-YYYYMMDD-HHMMSS.tar）`, 3)
  const dest = join(layout.archives, name)
  const inspect = (path) => {
    const entries = listEntries(path)
    const text = readMember(path, 'manifest.json')
    if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new CliError('manifest.json 过大', 3)
    let parsed
    try { parsed = JSON.parse(text) } catch { throw new CliError('manifest.json 无法解析，请换一份备份', 3) }
    const manifest = assertManifest(parsed)
    verifyArchiveShape(entries, manifest)
    return manifest
  }
  if (existsSync(dest)) {
    const match = await matchingArchive(source, dest)
    if (match) {
      const manifest = inspect(dest)
      writeSidecar(dest, manifest, match.sha256)
      return { name, path: dest, ...match, imported: false, alreadyPrivate: true,
        createdAt: manifest.createdAt, sessions: manifest.sessions.length,
        settings: manifest.settings.map((entry) => entry.target), totalBytes: payloadSize(manifest) }
    }
    if (!force) throw new CliError(`私有目录已有同名但内容不同的归档：${name}（核对后加 --force 覆盖）`, 3)
  }
  const part = join(stage, 'archive.part')
  const copied = await copyArchive(source, part, {
    // Plain tar: its byte size bounds ordinary payload. Check the actual manifest
    // again below, including for externally compressed input accepted by tar.
    reserveBytes: Math.ceil(statSync(source).size * 1.2),
    validate: (path) => {
      const manifest = inspect(path)
      checkImportSpace(stage, Math.ceil(payloadSize(manifest) * 1.2))
      return manifest
    },
  })
  const { value: manifest, sha256, bytes, attempts } = copied
  const metadata = { name, sha256, bytes, attempts, createdAt: manifest.createdAt,
    sessions: manifest.sessions.length, settings: manifest.settings.map((entry) => entry.target), totalBytes: payloadSize(manifest) }
  if (temporary) return { ...metadata, path: part, imported: true, temporary: true }
  const sidecarPart = join(stage, 'sidecar.part')
  writeJson(sidecarPart, { ...summarizeManifest(manifest), sha256 })
  renameSync(part, dest)
  renameSync(sidecarPart, sidecarPathFor(dest))
  return { ...metadata, path: dest, imported: true, alreadyPrivate: false }
}

function resolveImportSource(target) {
  const resolved = resolve(target)
  if (existsSync(resolved)) return resolved
  const inShared = join(persistentArchivesDir(), target)
  if (existsSync(inShared)) return inShared
  throw new CliError(`找不到归档：${target}`, 3)
}

/**
 * Pick the archive a restore reads. Only the private directory is trusted: the
 * shared copy (or a downloads folder) must go through import first, because its
 * sidecar can be replaced together with it and is therefore no anchor at all.
 */
async function resolveRestoreArchive(layout, target, { recoverShared = false, onPhase = () => {}, stage } = {}) {
  const privateDir = resolve(layout.archives)
  const sharedDir = resolve(persistentArchivesDir())
  const explicit = resolve(target)
  let name = null
  let origin = null
  if (existsSync(explicit)) {
    if (isInside(privateDir, explicit)) {
      name = basename(explicit)
      origin = 'private'
    } else if (isInside(sharedDir, explicit)) {
      name = basename(explicit)
      origin = 'shared'
    } else {
      throw new CliError('restore 只读私有目录：先 import 这个归档（共享存储、下载目录里的文件都一样）', 3)
    }
  } else {
    name = target
    if (existsSync(join(privateDir, target))) origin = 'private'
    else if (existsSync(join(sharedDir, target))) origin = 'shared'
  }
  if (origin === null) throw new CliError(`找不到归档：${target}`, 3)
  const privatePath = join(privateDir, name)
  const sharedPath = join(sharedDir, name)
  if (recoverShared !== true) {
    if (origin === 'private') return { path: privatePath, imported: false }
    throw new CliError(`共享存储里的归档不能直接恢复：先 import ${name}（或加 --recover-shared）`, 3)
  }
  // --recover-shared: bring the shared copy in, or prove the private one is the same
  if (!existsSync(sharedPath)) {
    if (origin === 'private') return { path: privatePath, imported: false }
    throw new CliError(`找不到归档：${target}`, 3)
  }
  if (existsSync(privatePath)) {
    onPhase('verify')
    if (!await matchingArchive(sharedPath, privatePath)) {
      throw new CliError('私有目录已有同名但内容不同的归档，未覆盖；核对后先 import --force', 3)
    }
    return { path: privatePath, imported: false }
  }
  onPhase('import')
  const imported = await importArchive(layout, sharedPath, { stage: stage(), temporary: true })
  return imported
}

async function cmdImport({ options, positional }) {
  const target = positional[0]
  if (!target) throw new CliError('用法：import <归档> [--force]')
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  const job = createJob(layout, { kind: 'import', label: '导入备份', id: options.job })
  let locked = false
  let stage
  let failed = false
  try {
    writeStatus(layout, job.id, { phase: 'lock' })
    acquireLock(layout, job.id)
    locked = true
    stage = createImportStage(layout, job.id, { keepFailed: options['keep-failed-import'] === true })
    writeStatus(layout, job.id, { phase: 'import' })
    const result = await importArchive(layout, resolveImportSource(target), { force: options.force === true, stage })
    // Only explicit imports enter the long-lived private archive index.
    addIndexEntry(layout, {
      file: result.name, bytes: result.bytes, sha256: result.sha256,
      createdAt: result.createdAt, sessions: result.sessions ?? null,
      settings: result.settings ?? [], totalBytes: result.totalBytes ?? null, location: 'private',
    })
    writeStatus(layout, job.id, { state: 'done', phase: 'done', finishedAt: isoNow(), result })
    return { ok: true, result }
  } catch (error) {
    failed = true
    const retained = options['keep-failed-import'] ? finishImportStage(stage, true) : null
    if (retained) { error.message += `；诊断副本：${retained}`; stage = null }
    writeStatus(layout, job.id, { state: 'failed', failedPhase: readStatus(layout, job.id)?.phase,
      error: errorSummary(error.message), importDiagnostics: error.importDiagnostics ?? null, retainedImport: retained, finishedAt: isoNow() })
    throw error
  } finally {
    try {
      if (stage) finishImportStage(stage, failed && options['keep-failed-import'] === true)
    } finally { if (locked) releaseLock(layout, job.id) }
  }
}

/**
 * Publish the CLI itself next to the backups: after an uninstall the private
 * dir is gone, so the tool must live on shared storage with the archive.
 */
function publishPortableCli(bundle = null, dshHome = null) {
  try {
    const source = resolve(HERE, '..')
    const dest = persistentCliDir()
    mkdirSync(dest, { recursive: true })
    // running from the published copy itself: the files are already in place,
    // only the note needs refreshing
    if (resolve(dest) !== source) {
      cpSync(join(source, 'bin'), join(dest, 'bin'), { recursive: true })
      cpSync(join(source, 'lib', 'core'), join(dest, 'lib', 'core'), { recursive: true })
      cpSync(join(source, 'package.json'), join(dest, 'package.json'))
      const license = join(source, 'LICENSE')
      if (existsSync(license)) cpSync(license, join(dest, 'LICENSE'))
    }
    writeFileSync(join(dest, '恢复说明.txt'), recoveryNote(bundle, dshHome))
    return dest
  } catch {
    return null
  }
}

/** Every profile directory that has a package.json, sorted for a stable order. */
function profileDirs(dshHome) {
  const root = join(dshHome, 'profiles')
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name))
      .sort()
  } catch {
    return []
  }
}

/**
 * A link:/file: install leaves only a registration behind: profiles/<name>/
 * package.json names the source, and node_modules/<name> usually links to it.
 * Resolve the real directory from there — this is how the real device installs
 * the plugin (source in a work directory, nothing under dsh-go/plugins/).
 */
function findPluginInProfiles(dshHome, name) {
  if (name === null) return null
  for (const profileDir of profileDirs(dshHome)) {
    try {
      const real = realpathSync(join(profileDir, 'node_modules', name))
      if (looksLikePlugin(real)) return real
    } catch { /* not installed here, or the symlink is dangling */ }
    const spec = readJson(join(profileDir, 'package.json'), null)?.dependencies?.[name]
    if (typeof spec !== 'string') continue
    if (!spec.startsWith('link:') && !spec.startsWith('file:')) continue
    const target = resolve(profileDir, spec.slice(spec.indexOf(':') + 1))
    if (looksLikePlugin(target)) return target
  }
  return null
}

/**
 * Locate the installed plugin directory. The CLI is normally launched from a
 * runtime/ or cli/ copy that only carries bin/ + lib/core/, so the plugin source
 * has to be resolved from the profile rather than from the running script.
 */
function findPluginSource(dshHome) {
  const name = readPluginName()
  const fromProfile = findPluginInProfiles(dshHome, name)
  if (fromProfile !== null) return fromProfile
  const pluginsRoot = join(dshHome, 'dsh-go', 'plugins')
  for (const candidate of [resolve(HERE, '..'), name === null ? null : join(pluginsRoot, name)]) {
    if (candidate !== null && looksLikePlugin(candidate)) return candidate
  }
  if (!existsSync(pluginsRoot)) return null
  for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(pluginsRoot, entry.name)
    if (!looksLikePlugin(dir)) continue
    if (readJson(join(dir, 'package.json'), null)?.name === name) return dir
  }
  return null
}

/** Swap a finished directory into place; rename(2) keeps the old one until it works. */
function replaceDir(staged, dest, backup) {
  if (existsSync(dest)) renameSync(dest, backup)
  try {
    renameSync(staged, dest)
  } catch (error) {
    if (!existsSync(dest) && existsSync(backup)) renameSync(backup, dest)
    throw error
  }
  rmSync(backup, { recursive: true, force: true })
}

/**
 * Publish the plugin package itself. The archives already survive an uninstall,
 * but without this the panel is gone and the only way back is to rebuild the
 * plugin by hand.
 *
 * The source is copied and hashed in the private dir first; the verified copy is
 * then mirrored to shared storage and re-hashed. Shared storage never feeds back
 * into the private copy, so a stale or tampered mirror cannot change the report.
 * Returns { path, sha256, version, files, name }, or null when the source cannot
 * be found or the publish failed (an existing published copy is left alone).
 */
async function publishPluginBundle(dshHome) {
  const source = findPluginSource(dshHome)
  if (source === null) return null
  const layout = backupLayout(dshHome)
  const oldMeta = readJson(join(persistentRoot(), 'plugin.json'), null)
  const dest = persistentPluginDir()
  const parent = dirname(dest)
  const tag = process.pid.toString(36)
  const privateStage = join(layout.tmp, `plugin-private-${tag}`)
  const privateBackup = `${layout.plugin}.old-${tag}`
  const sharedStage = `${dest}.tmp-${tag}`
  const sharedBackup = `${dest}.old-${tag}`
  let privateReady = false
  try {
    mkdirSync(layout.tmp, { recursive: true })
    rmSync(privateStage, { recursive: true, force: true })
    mkdirSync(privateStage, { recursive: true })
    copyPluginBundle(source, privateStage)
    if (!existsSync(join(privateStage, 'package.json'))) throw new Error('插件包缺少 package.json')
    const pkg = readJson(join(privateStage, 'package.json'), null)
    if (pkg === null || typeof pkg.name !== 'string') throw new Error('插件包缺少包名')
    const digest = await bundleDigest(privateStage)

    replaceDir(privateStage, layout.plugin, privateBackup)
    privateReady = true
    writeJson(layout.pluginMeta, bundleMetadata(pkg, digest, isoNow()))

    mkdirSync(parent, { recursive: true })
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (entry.name.startsWith('plugin.tmp-') || entry.name.startsWith('plugin.old-')) {
        rmSync(join(parent, entry.name), { recursive: true, force: true })
      }
    }
    rmSync(sharedStage, { recursive: true, force: true })
    cpSync(layout.plugin, sharedStage, { recursive: true })
    const mirrored = await bundleDigest(sharedStage)
    if (mirrored.sha256 !== digest.sha256) throw new Error('共享存储副本校验失败')
    replaceDir(sharedStage, dest, sharedBackup)
    // a .tgz next to the unpacked bundle: the App's "从本地导入" takes a file,
    // not a directory, so this is the no-terminal way back in
    const fileBase = String(pkg.name).replace(/^@/, '').replace(/[\\/]/g, '-').replace(/[^0-9A-Za-z._-]/g, '-')
    const versionTag = String(pkg.version ?? 'unknown').replace(/[^0-9A-Za-z._+-]/g, '_')
    const tarballName = `${fileBase}-${versionTag}.tgz`
    const tarballPath = join(persistentRoot(), tarballName)
    let tarball = null
    try {
      const packed = packPluginTarball(layout.plugin, tarballPath, { stageRoot: join(layout.tmp, `plugin-tar-${tag}`) })
      tarball = { name: tarballName, bytes: packed.bytes, sha256: await sha256File(tarballPath) }
    } catch {
      tarball = null
    }
    writeJson(join(persistentRoot(), 'plugin.json'), {
      ...bundleMetadata(pkg, digest, isoNow()),
      files: digest.files.length,
      tarball,
    })
    // drop the tarball this plugin published last time; never an arbitrary file
    const previous = oldMeta?.tarball?.name
    if (tarball !== null && typeof previous === 'string' && previous !== tarballName) {
      const target = join(persistentRoot(), previous)
      if (basename(previous) === previous && previous.endsWith('.tgz') && isInside(persistentRoot(), target)) {
        try { rmSync(target, { force: true }) } catch { /* leave it */ }
      }
    }
    return { path: dest, sha256: digest.sha256, version: pkg.version ?? null, files: digest.files.length, name: pkg.name, tarball }
  } catch {
    if (!privateReady) rmSync(privateStage, { recursive: true, force: true })
    rmSync(sharedStage, { recursive: true, force: true })
    return null
  }
}

function publishedPluginInfo(layout) {
  if (!existsSync(persistentPluginDir())) return null
  const meta = readJson(layout.pluginMeta, null)
  return { path: persistentPluginDir(), sha256: meta?.sha256 ?? null, version: meta?.packageVersion ?? null, tarball: meta?.tarball ?? null }
}

function recoveryNote(bundle = null, dshHome = null) {
  const pluginDir = bundle?.path ?? null
  const bundleDir = persistentPluginDir()
  const cliPath = join(persistentCliDir(), 'bin', 'dshgo-backup.mjs')
  const tarballPath = typeof bundle?.tarball?.name === 'string' ? join(persistentRoot(), bundle.tarball.name) : null
  const pluginStatus = pluginDir === null
    ? '插件包：本次没能更新（找不到插件源码），这里保留的是上次发布的版本。'
    : `插件包：${pluginDir}（v${PLUGIN_VERSION}，本次已更新）`
  return [
    'DSH-Go 备份恢复说明',
    '==================',
    '',
    `这个目录 ${persistentRoot()} 连同 backups/ 和 plugin/ 都在${persistentRoot().startsWith('/sdcard/') ? '手机共享存储' : '共享存储'}里，`,
    '卸载重装 App 不会消失。',
    '',
    '一、重装后把插件装回去（想用面板就做；只想恢复会话可以跳过）',
    '------------------------------------------------------------',
    '  # 1) 把插件包拷回私有目录',
    '  mkdir -p "$DSH_HOME/dsh-go/plugins"',
    `  cp -r "${bundleDir}" "$DSH_HOME/dsh-go/plugins/dshgo-backup"`,
    '',
    '  # 2) 注册到 web profile（这条官方命令会改 profiles/web/package.json）',
    '  dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/dshgo-backup"',
    '',
    '  # 3) 重启引擎：App →「引擎」页 → 重启；面板和「导出此对话」才会出现',
    '',
    '  # 不想用终端：App「设置 › 插件 › 已安装 › 从本地导入」选这个文件（重装后同样有效）：',
    tarballPath === null ? '  #   本次没生成 tgz（共享目录不可写或打包失败），用上面的目录方式' : `  #   ${tarballPath}`,
    '',
    '  # 想升级到归档里的版本（离线；先按第二节 import 归档）：',
    `  node "${cliPath}" restore <归档名> --plugins @song860/dshgo-backup --force`,
    '  # 也可以装 npm 上已发布的版本（要联网；npm 的 latest 可能比归档旧）：',
    '  dsh plugin --profile web add @song860/dshgo-backup',
    '',
    // never hardcode /root/.dsh: the plugin is used on other people's machines
    `  $DSH_HOME 当前是 ${dshHome ?? '$HOME/.dsh'}；上面的 $DSH_HOME 就是它。`,
    '  目录名不要求等于包名；插件包只含运行所需文件（package.json、lib/、bin/、cordis.patch.yml、README.md），不含 test/。',
    '  装回后不用导入备份：面板直接读这个共享目录，原有备份会立刻出现在列表里。',
    '',
    '二、恢复会话（装不装插件都能做）',
    '--------------------------------',
    `  node "${cliPath}" list`,
    `  node "${cliPath}" import <归档名>          # 共享盘 → 私有目录，并显示 sha256`,
    `  node "${cliPath}" verify <归档名>`,
    `  node "${cliPath}" restore <归档名> --settings default`,
    `  node "${cliPath}" restore <归档名> --workspace all --session none --settings none   # 只恢复工作区文件`,
    `  node "${cliPath}" restore <归档名> --plugins auto --session none --settings none     # 只装插件；本机没装备份插件时连它一起装回`,
    `  node "${cliPath}" restore <归档名> --all --recover-shared                           # 全部恢复：工作区、会话、设置、插件（已装跳过）`,
    '',
    '说明：',
    '- 恢复只读私有目录：共享存储里的归档要先 import；面板点恢复会自动导入。',
    '- 装插件会调用 dsh plugin add（「全部恢复」也会装）；同名默认跳过，加 --force 才把旧目录改名成 .bak-<时间> 再装，失败会回滚。',
    '- engines.dsh 与本机不匹配时默认拒绝；确认可用再加 --allow-engine（会写一条只对该版本生效的豁免）。',
    '- 恢复会生成新会话 id，不覆盖、不删除任何已有对话。',
    '- 恢复是写盘操作；如果 App 会话列表没变化，先重进列表，仍看不到再重启引擎。',
    '- 共享 cli/ 和 npm 都不可用时：含插件的归档里自带本插件源码，可 tar -xf 取出 plugins/ 下的本插件目录，',
    '  直接 node bin/dshgo-backup.mjs 运行（不联网）；它不会自动安装，装完仍要重启引擎。',
    '- 恢复设置（ui.json / AGENTS.md / 引擎渠道）需要重启 App 或引擎。',
    '- 凭据不在备份里，模型渠道可能需要重新填写 Key。',
    '- 私钥/令牌不在备份里。备份含聊天记录，注意共享存储的可见性。',
    '- 用 --no-mirror 导出时不会写共享存储，这里的 plugin/ 也不会更新。',
    '',
    pluginStatus,
    `生成时间：${new Date().toISOString()}`,
    '',
  ].join('\n')
}

/**
 * Copy an archive to shared storage so it survives an app uninstall.
 * Returns the mirrored path, or null when the location is unavailable.
 */
async function mirrorToPersistent(name, archivePath, expectedSha) {
  const dir = persistentArchivesDir()
  const target = join(dir, name)
  const part = `${target}.part`
  const sidecarPart = `${sidecarPathFor(target)}.part`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    copyFileSync(archivePath, part)
    const copied = await sha256File(part)
    if (expectedSha !== null && copied !== expectedSha) throw new Error('复制后哈希不一致')
    copyFileSync(sidecarPathFor(archivePath), sidecarPart)
    for (const path of [part, sidecarPart]) {
      try { chmodSync(path, 0o600) } catch { /* shared storage may ignore modes */ }
    }
    // The old archive stays intact until the new one is complete and verified.
    renameSync(part, target)
    renameSync(sidecarPart, sidecarPathFor(target))
    return target
  } catch {
    // never leave a half-written copy on shared storage: it would be listed and
    // could be restored without a sidecar to verify it
    for (const path of [part, sidecarPart]) {
      try { rmSync(path, { force: true }) } catch { /* ignore */ }
    }
    return null
  }
}

async function cmdList({ options }) {
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  if (options.rebuild) rebuildIndex(layout)
  const archives = mergedArchives(layout, persistentArchivesDir())
  const ledger = loadLedger(layout)
  return {
    ok: true,
    result: {
      archives: archives.slice(0, 50),
      lastRestore: ledger.entries.at(-1) ?? null,
      paths: { private: layout.archives, persistent: persistentArchivesDir() },
    },
  }
}

function summarizeRestore(results) {
  return results.reduce((acc, item) => {
    acc[item.action] = (acc[item.action] ?? 0) + 1
    return acc
  }, {})
}

async function cmdDelete({ options, positional }) {
  const target = positional[0]
  if (!target) throw new CliError('用法：delete <归档名>')
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  requireNoRunningJob(layout)
  const name = String(target).split('/').pop()
  try {
    const result = deleteArchive(layout, persistentArchivesDir(), name)
    return { ok: true, result }
  } catch (error) {
    throw new CliError(error.message, 3)
  }
}

/** Mirror existing private archives to shared storage and publish the CLI. */
async function cmdSync({ options }) {
  if (options['no-mirror'] === true) {
    throw new CliError('sync 就是把私有备份同步到共享存储，不能和 --no-mirror 一起用', 3)
  }
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  const index = loadIndex(layout)
  const mirrored = []
  const kept = []
  const skipped = []
  const warnings = []
  const pending = []
  for (const entry of index.archives.slice(0, 3)) {
    const source = join(layout.archives, entry.file)
    if (!existsSync(source)) continue
    let sourceSha
    try {
      sourceSha = await sha256File(source)
    } catch (error) {
      skipped.push({ file: entry.file, reason: `读不到私有副本：${error.message}` })
      continue
    }
    if (entry.sha256 != null && sourceSha !== entry.sha256) {
      // the index records a different hash: this private file is stale or damaged.
      // Overwriting the shared copy with it would destroy the only good archive.
      skipped.push({ file: entry.file, reason: '私有副本与索引哈希不一致，已保留共享存储里的版本' })
      continue
    }
    const target = join(persistentArchivesDir(), entry.file)
    let targetSha = null
    if (existsSync(target)) {
      try { targetSha = await sha256File(target) } catch { targetSha = null }
    }
    if (targetSha !== null) {
      if (targetSha === sourceSha) {
        // already on shared storage: drop the redundant private copy
        rmSync(source, { force: true })
        rmSync(sidecarPathFor(source), { force: true })
        kept.push(entry.file)
        continue
      }
      if (entry.sha256 == null) {
        // no hash to arbitrate: never overwrite a copy that is already on shared
        // storage with one we cannot vouch for
        skipped.push({ file: entry.file, reason: '索引里没有哈希，无法确认哪份可靠，已保留共享存储里的版本' })
        continue
      }
    }
    pending.push({ file: entry.file, source, sourceSha })
  }
  for (const item of pending) {
    const got = await mirrorToPersistent(item.file, item.source, item.sourceSha)
    if (got === null) {
      skipped.push({ file: item.file, reason: '共享存储不可写或复制校验失败' })
      continue
    }
    mirrored.push(got)
    rmSync(item.source, { force: true })
    rmSync(sidecarPathFor(item.source), { force: true })
  }
  const pruned = pruneStores(layout, persistentArchivesDir(), retention(options)).removed
  const plugin = await publishPluginBundle(dshHome)
  if (plugin === null) warnings.push('插件包未能发布到共享存储，重装后要手动重建插件')
  const cli = publishPortableCli(plugin, dshHome)
  if (plugin !== null && plugin.tarball === null) warnings.push('插件 tgz 未写入共享存储：App「从本地导入」不可用')
  return { ok: true, result: { mirrored, kept, skipped, pruned, cli, plugin, warnings, dir: persistentArchivesDir() } }
}

/** Report note: what happened to the directory, and what sessions still expect. */
function workspaceRestoreNote(plan, originalPath) {
  switch (plan.action) {
    case 'sibling':
      return `${plan.reason}；会话仍指向 ${originalPath}`
    case 'replace':
      return `原目录已改名为 ${plan.backupPath}；会话仍指向 ${originalPath}`
    case 'replace-empty':
      return '原空目录已在原地恢复'
    case 'fallback':
      return `${plan.reason}；已恢复到 ${plan.targetPath}，需要时手动移回 ${originalPath}`
    case 'new':
      return plan.mapped ? `按映射恢复到 ${plan.targetPath}；会话仍指向 ${originalPath}` : null
    default:
      return null
  }
}

/**
 * Restore the selected workspaces of an already verified archive. Workspaces are
 * independent: one failure is recorded and the next still runs, because a
 * restore that stops halfway leaves the user guessing what happened.
 */
async function restoreWorkspaceSelection({ dshHome, layout, job, manifest, verified, options, restoreId, stamp, selection, map, warnings }) {
  const results = []
  const selected = selection.selected
  if (options['workspace-dir'] !== undefined && selected.length !== 1) {
    throw new CliError('--workspace-dir 只能配合一个工作区使用（用 --workspace <key> 指定）', 3)
  }
  const explicitDir = options['workspace-dir'] === undefined ? null : resolve(options['workspace-dir'])
  const inPlace = options['workspace-in-place'] === true
  const overwrite = options['workspace-overwrite'] === true
  for (let index = 0; index < selected.length; index++) {
    const workspace = selected[index]
    writeStatus(layout, job.id, {
      phase: 'restore-workspace',
      progress: 25 + Math.round((index / Math.max(1, selected.length)) * 15),
      detail: `${workspace.originalPath}（${index + 1}/${selected.length}）`,
    })
    try {
      // the archive is not trusted: its originalPath (and any map target) must
      // obey the same boundaries an export source does
      const originCheck = restorableWorkspaceTarget(workspace.originalPath, { dshHome, persistentRoot: persistentRoot() })
      if (!originCheck.ok) throw new Error(`拒绝恢复到 ${workspace.originalPath}（${originCheck.reason}）`)
      const mapped = map.find((item) => item.from === resolve(workspace.originalPath))
      let mapTo = mapped?.to ?? null
      if (explicitDir !== null) mapTo = explicitDir
      if (mapTo !== null && resolve(mapTo) === resolve(workspace.originalPath)) mapTo = null
      if (mapTo !== null) {
        const targetCheck = restorableWorkspaceTarget(mapTo, { dshHome, persistentRoot: persistentRoot() })
        if (!targetCheck.ok) throw new Error(`拒绝恢复到 ${mapTo}（${targetCheck.reason}）`)
      }
      const plan = planWorkspaceTarget({
        originalPath: workspace.originalPath,
        mapTo,
        inPlace,
        overwrite,
        stamp,
        fallbackRoot: layout.restored,
      })
      const sourceDir = join(verified.extractionDir, 'workspace', workspace.key)
      if (!existsSync(sourceDir)) throw new Error(`归档缺少工作区目录：workspace/${workspace.key}`)
      const free = freeBytes(dirname(plan.targetPath))
      const need = workspace.bytes * 1.2
      if (free !== null && need > 0 && free < need) {
        throw new Error(`空间不足：${dirname(plan.targetPath)} 需要约 ${human(Math.round(need))}，可用 ${human(free)}`)
      }
      const placed = await restoreWorkspaceFiles({
        sourceDir,
        key: workspace.key,
        entries: manifest.files,
        targetPath: plan.targetPath,
        action: plan.action,
        backupPath: plan.backupPath,
        stagingTag: restoreId,
      })
      results.push({
        key: workspace.key,
        title: workspace.title ?? null,
        originalPath: workspace.originalPath,
        targetPath: plan.targetPath,
        placement: plan.action,
        backupPath: plan.action === 'replace' ? plan.backupPath : null,
        mappedFrom: plan.mapped ? workspace.originalPath : null,
        files: placed.files,
        bytes: placed.bytes,
        action: 'restored',
        note: workspaceRestoreNote(plan, workspace.originalPath),
      })
    } catch (error) {
      results.push({ key: workspace.key, originalPath: workspace.originalPath, action: 'failed', reason: error.message })
      warnings.push(`工作区恢复失败：${workspace.originalPath}（${error.message}）`)
    }
  }
  for (const item of selection.skipped) warnings.push(`工作区未单独恢复：${item.originalPath}（${item.reason}）`)
  for (const note of selection.notes) warnings.push(note)
  return results
}

/**
 * Install the selected plugins of an already verified archive. Each plugin is
 * independent: a failed `dsh plugin add` is rolled back and the next one still
 * runs, because stopping halfway would leave the user with no idea which
 * packages landed (plan §4.4).
 *
 * The archive is untrusted: the install target comes from `safeName` only, the
 * package itself is re-checked inside the extracted copy, and `dsh plugin add` is
 * only reached after the profile may rewrite its files safely.
 */
function restorePluginSelection({ dshHome, layout, job, manifest, verified, options, restoreId, stamp, selection, currentDsh, warnings }) {
  const results = []
  const selected = selection.selected
  const force = options.force === true
  const allowEngine = options['allow-engine'] === true
  const registered = registeredPlugins(dshHome)
  // pin the home for `dsh plugin ...`: with --dsh-home the child would otherwise
  // read the ambient DSH_HOME and install into a different profile
  const childEnv = { ...process.env, DSH_HOME: dshHome }
  for (let index = 0; index < selected.length; index++) {
    const entry = selected[index]
    writeStatus(layout, job.id, {
      phase: 'install-plugin',
      progress: 72 + Math.round((index / Math.max(1, selected.length)) * 20),
      detail: `${entry.name}（${index + 1}/${selected.length}）`,
    })
    const row = {
      name: entry.name,
      safeName: entry.safeName,
      version: entry.version ?? null,
      kind: entry.kind === 'npm' ? 'npm' : 'local',
      bundle: entry.bundle === true,
      profile: null,
      targetPath: null,
      backupPath: null,
      files: 0,
      bytes: 0,
      action: 'failed',
      reason: null,
    }
    let targetPath = null
    let profileDir = null
    let saved = null
    let backupPath = null
    let wroteTarget = false
    try {
      targetPath = pluginTargetPath(dshHome, entry.safeName)
      row.targetPath = targetPath
      const profile = chooseProfile(dshHome, entry.registered?.profiles)
      profileDir = join(dshHome, 'profiles', profile)
      row.profile = profile

      // engines.dsh: `dsh plugin add` rejects an incompatible package with exit 1
      // and rolls itself back (S2), but a clear reason here beats a pnpm error
      const range = typeof entry.engines?.dsh === 'string' && entry.engines.dsh !== '' ? entry.engines.dsh : null
      const fits = range === null ? null : satisfiesDshRange(range, currentDsh)
      if (fits === false && !allowEngine) {
        const version = typeof entry.version === 'string' && entry.version !== '' ? entry.version : '<插件版本>'
        throw new Error(`engines.dsh「${range}」与本机 DSH ${currentDsh} 不匹配（确认可用后加 --allow-engine；`
          + `或手工豁免：dsh plugin --profile <profile> allow-version ${entry.name}@${version} --dsh-version ${currentDsh} --accept-risk）`)
      }
      const needsExemption = fits === false
      if (needsExemption && (typeof entry.version !== 'string' || entry.version === '')) {
        throw new Error('无法确定插件版本，不能写入版本豁免')
      }

      // npm plugins are not packed: the add fetches the exact version by name
      const stagedDir = join(verified.extractionDir, 'plugins', entry.safeName)
      if (row.kind === 'local') {
        const staged = checkStagedPlugin(stagedDir, { name: entry.name })
        if (staged.problem !== null) throw new Error(`包不可安装：${staged.problem}`)
        if (staged.warning !== null) warnings.push(`${entry.name}：${staged.warning}`)
      }

      const plan = planPluginTarget({ targetPath, name: entry.name, registered, force, stamp })
      if (plan.action === 'skip') {
        row.action = 'skipped'
        row.reason = plan.reason
        results.push(row)
        continue
      }
      if (plan.reason !== null) warnings.push(`${entry.name}：${plan.reason}`)

      const free = freeBytes(dshHome)
      const need = Number.isFinite(entry.bytes) ? entry.bytes * 1.2 : 0
      if (free !== null && need > 0 && free < need) {
        throw new Error(`空间不足：需要约 ${human(Math.round(need))}，可用 ${human(free)}`)
      }

      // everything below may rewrite the profile: save it first, then mutate
      saved = saveProfileState({ profileDir, rollbackDir: join(layout.rollback, restoreId), tag: entry.safeName })
      if (plan.backupPath !== null) {
        renameSync(targetPath, plan.backupPath)
        backupPath = plan.backupPath
        row.backupPath = plan.backupPath
      }
      if (row.kind === 'local') {
        const copied = copyStagedPlugin({
          sourceDir: stagedDir,
          targetPath,
          entries: manifest.files,
          prefix: `plugins/${entry.safeName}`,
        })
        wroteTarget = true
        row.files = copied.files
        row.bytes = copied.bytes
      }

      if (needsExemption) {
        const allowed = runDshPlugin(['--profile', profile, 'allow-version', `${entry.name}@${entry.version}`, '--dsh-version', currentDsh, '--accept-risk'], { env: childEnv })
        if (!allowed.ok) throw new Error(`版本豁免失败：${allowed.reason}`)
        warnings.push(`已为 ${entry.name}@${entry.version} 写入 DSH ${currentDsh} 的精确版本豁免（只对该版本有效）`)
      }
      const spec = row.kind === 'npm' ? `${entry.name}@${entry.version}` : targetPath
      const added = runDshPlugin(['--profile', profile, 'add', spec], { env: childEnv })
      if (!added.ok) throw new Error(added.reason)

      row.action = 'installed'
      results.push(row)
    } catch (error) {
      const touched = saved !== null || backupPath !== null || wroteTarget
      const problems = touched
        ? rollbackPluginInstall({
          saved: saved?.saved ?? [],
          targetPath: wroteTarget || backupPath !== null ? targetPath : null,
          backupPath,
          name: entry.name,
          profileDir,
        })
        : []
      row.action = 'failed'
      row.reason = problems.length === 0 ? error.message : `${error.message}（回滚问题：${problems.join('；')}）`
      results.push(row)
      warnings.push(`插件恢复失败：${entry.name}（${error.message}）`)
    }
  }
  for (const item of selection.skipped) {
    // the handler already wrote the actionable line for the self-skip
    if (item.self === true) continue
    warnings.push(`插件未安装：${item.name}（${item.reason}）`)
  }
  for (const note of selection.notes) warnings.push(note)
  return results
}

/**
 * Whether this host already has the backup plugin installed: a registered
 * profile, or a directory a previous restore left behind. After an app reinstall
 * neither exists, and `auto` should put the plugin back like any other one; when
 * it does exist, replacing live code is exactly what `auto` must not do.
 */
function pluginInstalledHere(dshHome, entry) {
  try {
    if (registeredPlugins(dshHome).has(entry.name)) return true
  } catch { /* unreadable profile: fall through to the directory check */ }
  try {
    return typeof entry.safeName === 'string' && existsSync(pluginTargetPath(dshHome, entry.safeName))
  } catch {
    return false
  }
}

const ENVIRONMENT_MAX_BYTES = 4 * 1024 * 1024
function readEnvironment(verified) {
  const entry = verified.manifest.files.find(row => row.path === 'environment.json')
  if (!entry) return null
  if (entry.bytes > ENVIRONMENT_MAX_BYTES) throw new CliError('依赖清单过大', 3)
  try { return validateEnvironment(JSON.parse(readFileSync(join(verified.extractionDir, entry.path), 'utf8'))) }
  catch { throw new CliError('依赖清单格式非法，已停止恢复', 3) }
}
function environmentReport(saved, options = {}) {
  const current = collectEnvironment({ dsh: dshVersion(), installed: true })
  const plan = planEnvironment(saved, current)
  const preview = installEnvironment(plan, { dryRun: true })
  const token = createHash('sha256').update(JSON.stringify(preview.commands)).digest('hex')
  return { plan, preview, token, installation: null }
}
// A preview may extract into its own temporary directory, but creates no job,
// import, ledger, settings, sessions or package-manager installation.
async function previewEnvironmentRestore(layout, target, options, kinds) {
  if (kinds && (kinds.length !== 1 || kinds[0] !== 'environment')) throw new CliError('--dry-run 只预览依赖，请使用 --with environment', 3)
  if (options.all || options['settings-only'] || ['session', 'workspace', 'plugins', 'settings'].some(key => options[key] !== undefined && options[key] !== 'none')) throw new CliError('--dry-run 只预览依赖，不能混合其他恢复操作', 3)
  const work = mkdtempSync(join(tmpdir(), 'dshgo-env-preview-'))
  try {
    const verified = await verifyArchive(resolveReadableArchive(layout, target), work)
    const saved = readEnvironment(verified)
    if (options['preview-all']) {
      const m = verified.manifest
      const counts = Object.fromEntries(['sessions', 'attachments', 'workspaces', 'plugins', 'pluginData'].map(key => [key, m[key]?.length ?? 0]))
      const settings = SETTINGS.filter(def => m.settings.some(item => item.key === def.key)).map(def => def.key)
      return { ok: true, result: { archiveSha256: verified.sha256, counts, settings,
        environment: saved ? environmentReport(saved) : null } }
    }
    if (!saved) throw new CliError('归档没有依赖清单', 3)
    return { ok: true, result: { dryRun: true, archiveSha256: verified.sha256, environment: environmentReport(saved) } }
  } finally {
    if (!work.startsWith(join(tmpdir(), 'dshgo-env-preview-'))) throw new Error('预览临时目录非法')
    rmSync(work, { recursive: true, force: true })
  }
}

/**
 * Restore declared plugin data after the plugins themselves are in place.
 *
 * The declaration is re-read from the installed package: an archive only says
 * which plugin and which portable path it carries, never which command to run
 * or where to write. npm globals are previewed and only installed with
 * --install-plugin-deps; services only start with --start-services.
 */
async function restorePluginDataSelection({ dshHome, layout, job, manifest, verified, options, warnings, stamp }) {
  const entries = manifest.pluginData ?? []
  const discovery = discoverNativePlugins({ dshHome })
  const installed = new Map(discovery.plugins.map((plugin) => [plugin.name, plugin]))
  const declarations = new Map()
  const rows = []
  let failed = 0
  let skipped = 0
  for (const entry of entries) {
    const plugin = installed.get(entry.plugin)
    if (plugin === undefined) {
      rows.push({ plugin: entry.plugin, path: null, action: 'skipped', reason: '插件未安装，未恢复数据', files: 0, bytes: 0 })
      skipped++
      continue
    }
    const parsed = declarationOfPluginDir(plugin.sourcePath)
    if (parsed.problem !== undefined) {
      rows.push({ plugin: entry.plugin, path: null, action: 'failed', reason: parsed.problem, files: 0, bytes: 0 })
      failed++
      continue
    }
    if (parsed.declaration === null) {
      rows.push({ plugin: entry.plugin, path: null, action: 'skipped', reason: '插件已没有备份声明', files: 0, bytes: 0 })
      skipped++
      continue
    }
    const plan = pluginNpmPlan(parsed.declaration.npmGlobal, entry.npmGlobal)
    if (plan.length < parsed.declaration.npmGlobal.length) warnings.push(`插件 ${entry.plugin} 缺少精确版本，已跳过相关 npm 包`)
    declarations.set(entry.plugin, { ...parsed.declaration, npmGlobal: plan })
  }

  // Declared npm globals are a network install: preview always, install only on
  // the explicit flag. An installed-but-different version is reported, not replaced.
  const wanted = new Map()
  for (const declaration of declarations.values()) {
    for (const item of declaration.npmGlobal) wanted.set(item.name, item)
  }
  let npm = { rows: [], installed: 0, failed: 0, probe: { ok: true }, install: null }
  if (wanted.size > 0) {
    const checked = npmGlobalRows([...wanted.values()])
    npm = { ...checked, installed: 0, failed: 0, install: null }
    const missing = checked.rows.filter((row) => row.status === 'missing')
    if (!checked.probe.ok) warnings.push('无法核对插件声明的 npm 全局包，未安装任何包')
    else if (missing.length > 0 && options['install-plugin-deps'] === true) {
      npm.install = installNpmGlobals(checked.rows)
      npm.installed = npm.install.installed
      npm.failed = npm.install.failed
      if (npm.failed > 0) warnings.push(`${npm.failed} 个插件 npm 包未能安装`)
    } else if (missing.length > 0) {
      warnings.push(`插件声明了 ${missing.length} 个未安装的 npm 全局包；加 --install-plugin-deps 安装`)
    }
    if (checked.rows.some((row) => row.status === 'different')) {
      warnings.push('有插件 npm 包版本与本机不同，未替换；确认后可手动升级')
    }
  }

  let restored = 0
  let files = 0
  let bytes = 0
  for (const entry of entries) {
    const declaration = declarations.get(entry.plugin)
    if (declaration === undefined) continue
    writeStatus(layout, job.id, { phase: 'restore-plugin-data', detail: entry.plugin })
    const result = restorePluginData({
      home: homedir(), entry, extractionDir: verified.extractionDir,
      extractionFiles: manifest.files, declaration, stamp,
    })
    rows.push(...result.rows)
    files += result.files
    bytes += result.bytes
    if (result.failed > 0) failed++
    else if (result.rows.some((row) => row.action === 'restored')) restored++
  }

  // Services start only after the data is on disk; a failed health check leaves
  // the restored data alone and is reported.
  const services = []
  if (options['start-services'] === true) {
    for (const [name, declaration] of declarations) {
      if (declaration.service === null) continue
      writeStatus(layout, job.id, { phase: 'start-service', detail: name })
      let result
      const logPath = join(layout.logs, `service-${safePluginName(name) ?? 'plugin'}-${job.id}.log`)
      try {
        result = await startPluginService(declaration.service, { logPath })
      } catch (error) {
        result = { ok: false, reason: error.message, logPath }
      }
      services.push({ plugin: name, ...result })
      if (!result.ok) {
        const why = result.detail ? `${result.reason ?? '未就绪'}：${result.detail}` : (result.reason ?? '未知原因')
        warnings.push(`插件服务未就绪：${name}（${why}）`)
        if (typeof result.logPath === 'string') warnings.push(`服务日志：${result.logPath}`)
      }
    }
  }

  return { rows, restored, failed, skipped, files, bytes, npm, services, serviceCount: [...declarations.values()].filter((declaration) => declaration.service !== null).length }
}

async function cmdRestore({ options, positional }) {
  let restoreKinds
  if (options.preset !== undefined || options['include-archived'] !== undefined) {
    throw new CliError('--preset / --include-archived 只用于 export', 3)
  }
  if (options.with !== undefined) {
    if (options.all || options['settings-only']) throw new CliError('--with 不能与 --all / --settings-only 一起用', 3)
    const scope = selectedScope(options)
    const pending = pendingScopeKinds(scope)
    if (pending.length > 0) throw new CliError(`${scopeLabel(pending)}的恢复尚未接入，请先选择已支持的范围`, 3)
    restoreKinds = scope.kinds
    if (!scope.kinds.some(kind => SETTINGS_KINDS.includes(kind)) && options.settings !== undefined && options.settings !== 'none') throw new CliError('--settings 需要 --with 里包含 settings / preferences / engine', 3)
    options.settings ??= scope.kinds.some(kind => SETTINGS_KINDS.includes(kind)) ? 'default' : 'none'
    for (const [kind, key, fallback] of [['sessions', 'session', 'all'], ['workspace', 'workspace', 'all'], ['plugins', 'plugins', 'auto']]) {
      if (!scope.kinds.includes(kind) && options[key] !== undefined && options[key] !== 'none') {
        throw new CliError(`--${key} 需要 --with 里包含 ${kind}`, 3)
      }
      options[key] = scope.kinds.includes(kind) ? (options[key] ?? fallback) : 'none'
    }
  }
  const target = positional[0]
  if (!target) {
    throw new CliError('用法：restore <归档> [--session <id,...|all|none>] [--settings default|none|<键,...>] '
      + '[--workspace all|none|<key|原路径,...>] [--plugins none|auto|<包名,...>] [--all] [--allow-engine] [--force] '
      + '[--settings-only] [--allow-orphan] [--no-repair-attachments] [--recover-shared] [--keep-failed-import] '
      + '[--install-plugin-deps] [--start-services]')
  }
  if (!supported()) throw new CliError('当前 Node 不支持 zstd，无法读写会话', 3)
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  if (options['dry-run'] || options['preview-all']) return previewEnvironmentRestore(layout, target, options, restoreKinds)
  ensureLayout(layout)

  // --all is the shorthand for "workspaces, sessions, the default settings and the
  // archived plugins, in that order". An explicit flag always wins over it, so
  // `--plugins none` still gives a data-only restore.
  const settingsOnly = options['settings-only'] === true
  if (options.all === true) {
    if (settingsOnly) throw new CliError('--all 和 --settings-only 不能一起用', 3)
    if (options.workspace === undefined) options.workspace = 'all'
    if (options.session === undefined) options.session = 'all'
    if (options.settings === undefined) options.settings = 'default'
  }
  if (settingsOnly && options.workspace !== undefined && String(options.workspace) !== 'none') {
    throw new CliError('--settings-only 不能和 --workspace 一起用', 3)
  }
  if (settingsOnly && options.session !== undefined && String(options.session) !== 'none') {
    throw new CliError('--settings-only 不能和 --session 一起用', 3)
  }
  // --all installs the archived plugins too; `--plugins none` stays available for
  // a data-only run. A plain `restore` (no --all) is still data-only: installing
  // a plugin replaces running code, so it never happens by accident.
  if (settingsOnly && options.plugins !== undefined && String(options.plugins) !== 'none') {
    throw new CliError('--settings-only 不能和 --plugins 一起用', 3)
  }
  const withSessions = !settingsOnly && String(options.session ?? 'all') !== 'none'
  const withSettings = settingsOnly || (options.settings !== undefined && String(options.settings) !== 'none')
  const withWorkspace = options.workspace !== undefined && String(options.workspace) !== 'none'
  // an explicit --plugins always wins; --all implies `auto`, a plain restore none
  const pluginChoice = options.plugins !== undefined
    ? options.plugins
    : (options.all === true ? 'auto' : undefined)
  const withPlugins = pluginChoice !== undefined && String(pluginChoice) !== 'none'
  const withEnvironment = restoreKinds === undefined ? !settingsOnly : restoreKinds.includes('environment')
  const withPluginData = restoreKinds !== undefined ? restoreKinds.includes('plugin-data') : options.all === true
  if (options['install-deps'] && !withEnvironment) throw new CliError('--install-deps 需要选择 environment', 3)
  if ((options['install-plugin-deps'] === true || options['start-services'] === true) && !withPluginData) {
    throw new CliError('--install-plugin-deps / --start-services 需要选择 plugin-data', 3)
  }
  if (!withSessions && !withSettings && !withWorkspace && !withPlugins && !withPluginData && !withEnvironment) {
    throw new CliError('没有选择任何要恢复的内容（--session / --settings / --workspace / --plugins 至少选一项）', 3)
  }
  if (options['workspace-map'] !== undefined && !withWorkspace) {
    throw new CliError('--workspace-map 需要同时用 --workspace 指定工作区', 3)
  }
  if (options['workspace-dir'] !== undefined && !withWorkspace) {
    throw new CliError('--workspace-dir 需要同时用 --workspace 指定工作区', 3)
  }
  const workspaceMap = parseWorkspaceMap(options['workspace-map'])
  const restoreSettingKeys = selectedSettingKeys(options, restoreKinds ?? (options.all ? SETTINGS_KINDS : undefined), true)

  const job = createJob(layout, { kind: 'restore', label: '恢复备份', id: options.job })
  const restoreId = job.id
  const work = join(layout.tmp, `restore-${restoreId}`)
  const stamp = timestamp()
  const rollbackDir = join(layout.rollback, restoreId)
  const completed = { restored: 0, workspaces: { restored: 0 }, settings: {}, plugins: { installed: 0 }, attachments: { restored: 0 }, dependencies: { installed: 0 }, workspacePaths: [], sessions: [] }
  let restoreSteps = null
  const onPhase = (phase) => writeStatus(layout, job.id, { phase })
  let importStage
  let importDiagnostics = null
  let locked = false
  try {
    onPhase('lock')
    acquireLock(layout, job.id)
    locked = true
    onPhase('resolve')
    const source = await resolveRestoreArchive(layout, target, {
      recoverShared: options['recover-shared'] === true, onPhase,
      stage: () => (importStage = createImportStage(layout, job.id, { keepFailed: options['keep-failed-import'] === true })),
    })
    importDiagnostics = source.attempts ? { attempts: source.attempts } : null
    writeStatus(layout, job.id, { phase: 'verify', progress: 5, importDiagnostics })
    const verified = await verifyArchive(source.path, importStage ? join(importStage, 'verify') : work, onPhase)
    const manifest = verified.manifest
    // Validate dependency input before any requested restore writes.
    const savedEnvironment = withEnvironment ? readEnvironment(verified) : null
    if (restoreKinds?.includes('environment') && !savedEnvironment) throw new CliError('归档没有依赖清单', 3)
    const environment = savedEnvironment ? environmentReport(savedEnvironment, options) : null
    if (options['archive-sha256'] && options['archive-sha256'] !== verified.sha256) throw new CliError('归档已变化，请重新预览依赖清单', 3)
    if (options['deps-plan'] && options['deps-plan'] !== environment?.token) throw new CliError('待安装依赖已变化，请重新预览并确认', 3)
    if (options['install-deps'] && !savedEnvironment) throw new CliError('归档没有依赖清单，未安装任何依赖', 3)

    writeStatus(layout, job.id, { phase: 'plan', progress: 18 })
    // --settings-only: restore settings and never touch sessions, so the panel can
    // offer "恢复设置" without writing a second copy of every conversation
    const targetCompression = withSessions ? detectRootCompression(dshHome) : null
    if (withSessions && targetCompression === null) {
      throw new CliError('目标会话目录同时存在 zstd 与 none 两种文件，配置异常，已拒绝恢复', 3)
    }
    const sourceCompression = manifest.sessions.find((entry) => entry.file.endsWith('.zstd')) ? 'zstd' : 'none'
    const compression = targetCompression
    if (withSessions) {
      const free = freeBytes(dshHome)
      if (free !== null && free < manifest.totals.bytes * 2.2) throw new CliError('剩余空间不足（恢复需要约两倍归档大小）', 5)
    }

    // --session picks a subset of the archive: restore stays additive, so this is
    // only about not writing sessions the user does not want right now.
    const sessionSelection = options.session === undefined || options.session === 'all' ? null : String(options.session)
    let sessionFilter = null
    if (withSessions && sessionSelection !== null) {
      sessionFilter = new Set(sessionSelection.split(',').map((id) => id.trim()).filter(Boolean))
      if (sessionFilter.size === 0) throw new CliError('--session 需要会话 id、all 或 none', 3)
      const known = new Set(manifest.sessions.map((entry) => entry.originalId))
      const unknown = [...sessionFilter].filter((id) => !known.has(id))
      if (unknown.length > 0) {
        throw new CliError(`归档里没有这些会话：${unknown.slice(0, 3).join('、')}${unknown.length > 3 ? ' 等' : ''}`, 3)
      }
    }

    const warnings = []
    // settings-only defaults to the low-risk pair instead of "nothing selected"
    const settingsArg = options.settings === undefined
      ? (settingsOnly ? 'default' : undefined)
      : options.settings
    const settingsRequested = typeof settingsArg === 'string' && settingsArg !== 'none'
    const keysByGroup = {
      settings: restoreSettingKeys.filter((key) => SETTING_BY_KEY.get(key)?.group === 'settings'),
      preferences: restoreSettingKeys.filter((key) => SETTING_BY_KEY.get(key)?.group === 'preferences'),
      engine: restoreSettingKeys.filter((key) => SETTING_BY_KEY.get(key)?.group === 'engine'),
    }
    // The report names every step in the fixed order, including the ones the
    // user left out: a screen that only lists what ran hides what was skipped.
    const steps = createRestoreSteps({
      workspace: withWorkspace,
      attachments: withSessions && (restoreKinds === undefined || restoreKinds.includes('attachments')),
      sessions: withSessions,
      settings: settingsRequested && keysByGroup.settings.length > 0,
      preferences: settingsRequested && keysByGroup.preferences.length > 0,
      engine: settingsRequested && keysByGroup.engine.length > 0,
      plugins: withPlugins,
      'plugin-data': withPluginData,
      environment: withEnvironment,
    })
    restoreSteps = steps
    const ledgerEntry = {
      restoreId, archiveName: manifest.createdAt ?? '', archiveSha256: verified.sha256,
      at: isoNow(), settings: [], workspaces: [], rollbackDir, steps,
    }
    let settingResults = []
    let workspaceResults = []
    let workspaceSkipped = []
    let attachmentRestore = null
    let sessionWarning = null

    // --- pre-write selection checks -----------------------------------------
    // Keys, names and ids the archive does not know are usage errors. They are
    // resolved before the first byte is written, so a typo never leaves half a
    // restore behind.
    let workspaceSelection = null
    if (withWorkspace) {
      try {
        workspaceSelection = selectWorkspacesForRestore({ workspaces: manifest.workspaces ?? [], value: options.workspace })
      } catch (error) {
        throw new CliError(error.message, 3)
      }
      if (options['workspace-dir'] !== undefined && workspaceSelection.selected.length !== 1) {
        throw new CliError('--workspace-dir 只能配合一个工作区使用（用 --workspace <key> 指定）', 3)
      }
      workspaceSkipped = workspaceSelection.skipped
    } else if ((manifest.workspaces ?? []).length > 0) {
      warnings.push(`归档包含 ${manifest.workspaces.length} 个工作区，本次未恢复（加 --workspace all 或 --all）`)
    }

    let pluginSelection = null
    let selfInstalled = false
    if (withPlugins) {
      const selfEntry = (manifest.plugins ?? []).find((entry) => entry.name === PLUGIN_NAME && entry.restorable !== false)
      selfInstalled = selfEntry !== undefined && pluginInstalledHere(dshHome, selfEntry)
      try {
        pluginSelection = selectPluginsForRestore({
          plugins: manifest.plugins ?? [],
          value: pluginChoice,
          self: selfInstalled ? PLUGIN_NAME : null,
        })
      } catch (error) {
        throw new CliError(error.message, 3)
      }
      // only an explicit --plugins deserves this line: `--all` on a data-only
      // archive is normal, not a mistake
      if ((manifest.plugins ?? []).length === 0 && options.plugins !== undefined) {
        warnings.push('归档里没有插件，--plugins 未安装任何东西')
      }
      if (pluginSelection.selected.some((entry) => entry.name === PLUGIN_NAME)) {
        warnings.push(selfInstalled
          ? '备份插件自身已在本机安装：不加 --force 会因同名跳过；加 --force 才会替换正在运行的副本（装完需重启引擎）'
          : `正在装回备份插件自身（${PLUGIN_NAME}），装完需重启引擎`)
      } else if (pluginSelection.skipped.some((entry) => entry.self === true)) {
        warnings.push(`插件 ${PLUGIN_NAME} 已在本机安装，--plugins auto 已跳过；要覆盖或升级请显式写 --plugins ${PLUGIN_NAME} --force`)
      }
    } else if ((manifest.plugins ?? []).length > 0) {
      warnings.push(`归档包含 ${manifest.plugins.length} 个插件，本次未安装（加 --plugins auto 或 --plugins <包名>）`)
    }

    // --- 1. workspaces -------------------------------------------------------
    // workspaces go first: a session restore refuses a cwd that does not exist
    // yet, and on a new machine the workspace is what creates it
    if (withWorkspace) {
      try {
        workspaceResults = await restoreWorkspaceSelection({
          dshHome, layout, job, manifest, verified, options, restoreId, stamp,
          selection: workspaceSelection, map: workspaceMap, warnings,
        })
      } catch (error) {
        // a step that fails unexpectedly is reported, not turned into a dead end
        workspaceResults = [{ key: null, originalPath: null, action: 'failed', reason: error.message }]
        warnings.push(`工作区恢复失败：${error.message}`)
      }
      const restoredRows = workspaceResults.filter((entry) => entry.action === 'restored')
      const failedRows = workspaceResults.filter((entry) => entry.action === 'failed')
      const empty = (manifest.workspaces ?? []).length === 0
      setRestoreStep(steps, 'workspace', {
        action: empty && failedRows.length === 0 ? 'done' : stepAction({ restored: restoredRows.length, failed: failedRows.length }),
        counts: { restored: restoredRows.length, failed: failedRows.length, skipped: workspaceSkipped.length },
        reason: failedRows[0]?.reason ?? (empty ? '归档没有工作区'
          : (restoredRows.length === 0 && workspaceSkipped.length > 0 ? '所选工作区已包含在父工作区，未单独恢复' : null)),
      })
      for (const row of restoredRows) {
        if (row.mappedFrom === null || row.mappedFrom === undefined) continue
        warnings.push(`工作区 ${row.key} 按映射恢复到 ${row.targetPath}；会话仍指向 ${row.mappedFrom}，不会自动改用映射目录`)
      }
    }
    const ledgerWorkspaces = workspaceResults
      .filter((entry) => entry.action === 'restored')
      .map((entry) => ({
        key: entry.key,
        originalPath: entry.originalPath,
        targetPath: entry.targetPath,
        placement: entry.placement,
        backupPath: entry.backupPath,
      }))
    completed.workspaces = { restored: ledgerWorkspaces.length }
    completed.workspacePaths = ledgerWorkspaces.map((entry) => entry.targetPath)
    if (withWorkspace) {
      upsertLedgerEntry(layout, { ...ledgerEntry, workspaces: ledgerWorkspaces, steps })
    }

    // --- 2. attachments ------------------------------------------------------
    // They go in before the session repair pass: its checker must see the
    // restored objects, not report them missing and write placeholders. A failed
    // attachment step still lets the session step repair the missing references.
    if (steps.find((step) => step.id === 'attachments')?.requested === true) {
      onPhase('restore-attachments')
      let attachmentError = null
      try {
        // a v1/v2 archive (or a v3 one without attachments) has nothing to place;
        // keeping the field null is what the rest of the report expects
        attachmentRestore = (manifest.attachments?.length ?? 0) === 0 ? null : await restoreAttachments({
          dshHome, manifest, extractionDir: verified.extractionDir, sessionIds: sessionFilter,
        })
      } catch (error) {
        attachmentError = error.message
      }
      if (attachmentRestore !== null) {
        if (attachmentRestore.restored > 0) {
          warnings.push(`已恢复 ${attachmentRestore.restored} 个附件（${human(attachmentRestore.bytes)}）`)
        }
        if (attachmentRestore.conflicts > 0) warnings.push(`${attachmentRestore.conflicts} 个附件本机已有不同内容，保留本机文件`)
        if (attachmentRestore.failed > 0) warnings.push(`${attachmentRestore.failed} 个附件未能恢复，见恢复报告`)
      }
      if (attachmentError !== null) {
        warnings.push(`附件暂存失败：${attachmentError}；会话仍会按缺失引用修复`)
      }
      const counts = {
        restored: attachmentRestore?.restored ?? 0,
        existing: attachmentRestore?.existing ?? 0,
        conflicts: attachmentRestore?.conflicts ?? 0,
        failed: attachmentRestore?.failed ?? 0,
      }
      const problems = counts.failed + counts.conflicts
      completed.attachments = { restored: counts.restored }
      setRestoreStep(steps, 'attachments', {
        action: attachmentError !== null ? 'failed' : (((manifest.attachments ?? []).length === 0) ? 'done'
          : stepAction({ restored: counts.restored, failed: problems })),
        counts,
        reason: attachmentError ?? (problems > 0 ? '部分附件未能恢复，会话中的引用会按缺失处理' : null),
      })
    }

    // --- 3. sessions ---------------------------------------------------------
    onPhase('apply')
    let sessionResult = { written: [], skipped: [], failed: [], unselected: [], pendingSessions: [], relationshipIssues: [], attachments: null, validation: null }
    let sessionError = null
    if (withSessions) {
      try {
        sessionResult = await restoreSessionSelection({
          dshHome, layout, manifest, verified, sessionFilter, compression, options, readStable,
          ledgerEntry: { ...ledgerEntry, sessions: [], pendingSessions: [], steps },
          onApply: () => writeStatus(layout, job.id, { phase: 'apply', progress: 45 }),
        })
      } catch (error) {
        sessionError = error.message
        warnings.push(`会话恢复中断：${error.message}；已写入的会话保留在恢复记录里`)
      }
    }
    let { written, skipped, failed, unselected, pendingSessions, relationshipIssues, attachments, validation } = sessionResult
    // A step can fail after publishing some sessions: the ledger is the source
    // of truth for what actually landed.
    const publishedRows = findRestore(layout, restoreId)?.sessions ?? []
    if (publishedRows.length > written.length) written = publishedRows
    completed.restored = written.length
    completed.sessions = written.map((item) => ({ newId: item.newId, originalId: item.originalId, events: item.events }))
    const reusedSessions = skipped.filter((item) => item.reused === true)
    const problemSessions = skipped.filter((item) => item.reused !== true)
    if (attachments?.replaced > 0) warnings.push(`已将 ${attachments.replaced} 处不可读附件替换为占位文字`)
    const remainingAttachments = attachments
      ? attachments.missing + attachments.corrupt + attachments.invalid + attachments.unreadable - attachments.replaced : 0
    if (remainingAttachments > 0) warnings.push(`有 ${remainingAttachments} 处不可读附件仍保留引用`)
    const pendingParent = relationshipIssues.some(({ type }) => type === 'pending-parent')
    // Sessions with a mapped-away cwd are not invented here: the workspace step
    // already said the session still points at its original path.
    if (pendingParent) warnings.push('部分父会话待补齐，重试同一归档可继续恢复')
    if (relationshipIssues.some(({ type }) => type === 'existing-parent-catalog')) warnings.push('部分子会话已连接到此前恢复的父会话，父会话的原目录记录仍保留')
    if (relationshipIssues.some(({ type }) => type === 'orphan')) warnings.push('部分子会话保留了源父会话 ID')
    if (relationshipIssues.some(({ type }) => type === 'catalog-child-unmapped')) warnings.push('部分子会话目录记录保留了源 ID，见恢复报告')
    if (validation === 'v4-structure') warnings.push('当前主机未加载 DSH 会话校验器，已检查 v4 结构')
    if (withSessions) {
      const sessionReasons = [
        sessionError,
        failed[0]?.reason,
        problemSessions[0]?.reason,
        remainingAttachments > 0 ? '部分附件仍保留缺失引用' : null,
        pendingParent ? '部分父会话待补齐' : null,
      ].filter((item) => typeof item === 'string' && item !== '')
      const noSessions = manifest.sessions.length === 0
      setRestoreStep(steps, 'sessions', {
        action: sessionError !== null
          ? (written.length > 0 ? 'partial' : 'failed')
          : stepAction({
            restored: written.length,
            failed: failed.length,
            problem: problemSessions.length + (remainingAttachments > 0 ? 1 : 0) + (pendingParent ? 1 : 0),
          }),
        counts: {
          restored: written.length,
          reused: reusedSessions.length,
          skipped: problemSessions.length,
          failed: failed.length,
          unselected: unselected.length,
        },
        reason: sessionError ?? sessionReasons[0] ?? (noSessions ? '归档没有会话' : null),
      })
      // An empty run gets no ledger row: there is nothing to roll back, and a
      // "没有可恢复的会话" failure must not leave a phantom restore behind.
      if (written.length > 0 || pendingSessions.length > 0) {
        upsertLedgerEntry(layout, {
          ...ledgerEntry,
          sessions: written.map(sessionReceipt),
          pendingSessions,
          workspaces: ledgerWorkspaces,
          settings: settingResults.filter((entry) => entry.action === 'restored'),
          steps,
        })
      }
    }
    if (withSessions && written.length === 0 && sessionError === null) {
      const issue = failed[0] ?? problemSessions[0] ?? reusedSessions[0]
      sessionWarning = `没有可恢复的会话${issue ? `（${issue.reason}）` : ''}`
      if (sessionFilter !== null || (!withWorkspace && !withSettings && !withPlugins && !savedEnvironment)) {
        writeReport(layout, `restore-${restoreId}.json`, {
          restoreId, archive: verified.archivePath, archiveSha256: verified.sha256, createdAt: isoNow(),
          sessions: written, skipped, failed, unselected, relationshipIssues, attachments, validation,
          warnings: [sessionWarning], steps, outcome: restoreOutcome(steps),
        })
        throw new CliError(sessionWarning, 3)
      }
    }

    // --- 4./5./6. settings, preferences, engine ------------------------------
    // Each group runs in its own call, so a failed group cannot stop the next.
    if (settingsRequested) {
      const selected = new Set(restoreSettingKeys)
      const preparedSettings = []
      for (const group of ['settings', 'preferences', 'engine']) {
        const keys = keysByGroup[group]
        const stepRow = steps.find((step) => step.id === group)
        if (stepRow === undefined || stepRow.requested !== true) continue
        let rows = []
        let groupError = null
        try {
          rows = restoreSettings({
            dshHome,
            extractedDir: verified.extractionDir,
            settings: keys.map((key) => manifest.settings.find((entry) => entry.key === key)
              ?? { key, target: SETTING_BY_KEY.get(key).path, base: SETTING_BY_KEY.get(key).base }),
            rollbackDir,
            allowEngine: options['allow-engine'] === true || options['allow-engine-settings'] === true,
            allowPreferences: keys.some((key) => SETTING_BY_KEY.get(key)?.group === 'preferences'),
            allowSettings: options.all === true || restoreKinds?.includes('settings')
              || (options.settings !== undefined && !['default', 'none'].includes(options.settings)),
            onBeforeWrite: (row) => {
              // Intent first: a crash between the write and the result row still
              // leaves enough to prove whether the file changed.
              preparedSettings.push(row)
              const current = findRestore(layout, restoreId) ?? {
                ...ledgerEntry, sessions: written.map(sessionReceipt), pendingSessions,
              }
              upsertLedgerEntry(layout, { ...current, settings: preparedSettings, steps })
            },
          })
        } catch (error) {
          groupError = error.message
          warnings.push(`${stepRow.label}恢复失败：${error.message}`)
        }
        settingResults.push(...rows)
        const restoredRows = rows.filter((row) => row.action === 'restored')
        const failedRows = rows.filter((row) => row.action === 'failed')
        const blockedRows = rows.filter((row) => row.action === 'skipped' && /allow-engine|显式确认/u.test(row.reason ?? ''))
        const skippedRows = rows.filter((row) => row.action === 'skipped').length - blockedRows.length
        setRestoreStep(steps, group, {
          action: groupError !== null ? (restoredRows.length > 0 ? 'partial' : 'failed')
            : stepAction({ restored: restoredRows.length, failed: failedRows.length, blocked: blockedRows.length }),
          counts: {
            restored: restoredRows.length,
            failed: failedRows.length,
            skipped: skippedRows,
            blocked: blockedRows.length,
          },
          reason: groupError ?? failedRows[0]?.reason
            ?? (blockedRows.length > 0 ? (group === 'engine' ? '引擎配置需 --allow-engine' : '需要显式确认') : null),
        })
        upsertLedgerEntry(layout, {
          ...ledgerEntry,
          sessions: written.map(sessionReceipt),
          pendingSessions,
          workspaces: ledgerWorkspaces,
          settings: settingResults.filter((entry) => entry.action === 'restored'),
          steps,
        })
      }
    } else if (manifest.settings.length > 0) {
      settingResults = manifest.settings.map((entry) => ({
        key: entry.key ?? entry.target,
        target: entry.target,
        action: 'skipped',
        reason: '本次未选择恢复设置',
        reload: entry.reload,
      }))
    }
    completed.settings = summarizeRestore(settingResults)

    // --- 7. plugins ----------------------------------------------------------
    // plugins last: an install can take minutes (pnpm), and a slow one must not
    // hold up the data the user actually came for
    let pluginResults = []
    let pluginSkipped = []
    let pluginDataResult = null
    if (withPlugins) {
      let pluginError = null
      try {
        const currentDsh = options['dsh-version'] !== undefined ? String(options['dsh-version']) : dshVersion()
        pluginResults = restorePluginSelection({
          dshHome, layout, job, manifest, verified, options, restoreId, stamp,
          selection: pluginSelection, currentDsh, warnings,
        })
      } catch (error) {
        pluginError = error.message
        warnings.push(`插件恢复中断：${error.message}`)
      }
      // an entry the archive itself marks unrestorable is a problem with the
      // backup, not a quiet skip
      pluginSkipped = pluginSelection.skipped
      const installed = pluginResults.filter((entry) => entry.action === 'installed').length
      const failedCount = pluginResults.filter((entry) => entry.action === 'failed').length
      const problemSkipped = pluginSkipped.filter((entry) => entry.problem === true).length
      const expectedSkipped = pluginSkipped.filter((entry) => entry.problem !== true).length
      setRestoreStep(steps, 'plugins', {
        action: pluginError !== null ? (installed > 0 ? 'partial' : 'failed')
          : (pluginResults.length === 0 && (manifest.plugins ?? []).length === 0 ? 'done'
            : problemSkipped > 0 ? stepAction({ restored: installed, problem: problemSkipped })
              : stepAction({ restored: installed, failed: failedCount })),
        counts: {
          restored: installed,
          failed: failedCount,
          skipped: expectedSkipped,
          problem: problemSkipped,
        },
        reason: pluginError ?? pluginResults.find((entry) => entry.action === 'failed')?.reason
          ?? pluginSkipped.find((entry) => entry.problem === true)?.reason
          ?? ((manifest.plugins ?? []).length === 0 ? '归档没有插件' : null),
      })
      completed.plugins = { installed }
    }

    // --- 7b. plugin data -----------------------------------------------------
    // Only after the plugin is installed: the declaration comes from the package
    // on disk, so the archive cannot choose the target path or a command.
    if (steps.find((step) => step.id === 'plugin-data')?.requested === true) {
      onPhase('restore-plugin-data')
      if ((manifest.pluginData ?? []).length === 0) {
        setRestoreStep(steps, 'plugin-data', { action: 'done', counts: {}, reason: '归档没有插件数据' })
      } else {
        let pluginDataError = null
        try {
          pluginDataResult = await restorePluginDataSelection({
            dshHome, layout, job, manifest, verified, options, warnings, stamp,
          })
        } catch (error) {
          pluginDataError = error.message
          warnings.push(`插件数据恢复中断：${error.message}`)
        }
        const counts = {
          restored: pluginDataResult?.restored ?? 0,
          failed: pluginDataResult?.failed ?? 0,
          npmFailed: pluginDataResult?.npm.failed ?? 0,
          notReady: pluginDataResult?.services.filter(service => !service.ok).length ?? 0,
          skipped: pluginDataResult?.skipped ?? 0,
          files: pluginDataResult?.files ?? 0,
        }
        completed.pluginData = {
          plugins: counts.restored,
          files: counts.files,
          bytes: pluginDataResult?.bytes ?? 0,
        }
        setRestoreStep(steps, 'plugin-data', {
          action: pluginDataError !== null
            ? (counts.restored > 0 ? 'partial' : 'failed')
            : stepAction({ ...counts, problem: counts.npmFailed + counts.notReady }),
          counts,
          reason: pluginDataError ?? (counts.failed > 0 ? '部分插件数据未能恢复'
            : counts.npmFailed ? '插件依赖安装失败，请检查网络后重试'
              : counts.notReady ? '未确认服务就绪，请稍后检查服务状态' : null),
        })
        if ((pluginDataResult?.serviceCount ?? 0) > 0 && options['start-services'] !== true) {
          warnings.push('插件声明了服务；本次未启动，确认后加 --start-services')
        }
        upsertLedgerEntry(layout, {
          ...ledgerEntry,
          sessions: written.map(sessionReceipt),
          pendingSessions,
          workspaces: ledgerWorkspaces,
          settings: settingResults.filter((entry) => entry.action === 'restored'),
          steps,
          pluginData: completed.pluginData,
        })
      }
    }

    // --- 8. dependency report / install --------------------------------------
    if (environment && options['install-deps']) {
      onPhase('install-deps')
      const latest = environmentReport(savedEnvironment)
      if (options['deps-plan'] && options['deps-plan'] !== latest.token) {
        // Plugin globals may already have satisfied part of the approved plan.
        const approved = new Set(environment.preview.commands.map(command => JSON.stringify(command)))
        if (!options.all || latest.preview.commands.some(command => !approved.has(JSON.stringify(command)))) {
          throw new CliError('待安装依赖已变化，请重新预览并确认', 3)
        }
      }
      environment.plan = latest.plan
      environment.installation = installEnvironment(environment.plan, { dryRun: false })
    }
    if (steps.find((step) => step.id === 'environment')?.requested === true) {
      const installed = environment?.installation?.installed ?? 0
      completed.dependencies = { installed }
      const failedCount = environment?.installation?.failed ?? 0
      const probeProblems = Object.values(environment?.plan?.probes ?? {}).filter((probe) => !probe.ok).length
      setRestoreStep(steps, 'environment', {
        action: failedCount > 0 ? stepAction({ restored: installed, failed: failedCount })
          : probeProblems > 0 ? 'partial' : 'done',
        counts: {
          restored: installed,
          failed: failedCount,
          missing: environment?.plan?.missing?.length ?? 0,
          skipped: environment?.plan?.unknown?.length ?? 0,
        },
        reason: failedCount > 0 ? '部分依赖未能安装'
          : probeProblems > 0 ? '部分包管理器探测失败，依赖清单无法完整核对'
            : (environment === null ? '归档没有依赖清单' : null),
      })
    }
    // one list for the report and the panel: entries the archive itself cannot
    // restore are reported next to the ones that were attempted
    const pluginRows = [
      ...pluginResults,
      ...pluginSkipped.map((item) => ({
        name: item.name,
        version: null,
        kind: null,
        profile: null,
        targetPath: null,
        backupPath: null,
        files: 0,
        bytes: 0,
        action: 'skipped',
        reason: item.reason,
        problem: item.problem === true,
      })),
    ]
    completed.plugins = { installed: pluginRows.filter((entry) => entry.action === 'installed').length }
    const outcome = restoreOutcome(steps)
    const report = {
      restoreId,
      archive: verified.archivePath,
      archiveSha256: verified.sha256,
      createdAt: isoNow(),
      sessions: written,
      skipped,
      failed,
      unselected,
      relationshipIssues,
      attachments,
      attachmentFiles: attachmentRestore,
      environment,
      validation,
      workspaces: workspaceResults,
      workspaceSkipped,
      plugins: pluginRows,
      pluginData: pluginDataResult === null ? null : {
        rows: pluginDataResult.rows, npm: pluginDataResult.npm, services: pluginDataResult.services,
        files: pluginDataResult.files, bytes: pluginDataResult.bytes,
      },
      settings: settingResults,
      steps,
      outcome,
      compression: { source: sourceCompression, target: compression, remapped: withSessions && sourceCompression !== compression },
      rollbackDir,
      warnings: [
        ...(source.imported ? [`已从共享存储校验并导入任务暂存（sha256 ${String(source.sha256).slice(0, 12)}），任务结束后清理`] : []),
        ...warnings,
        ...(sessionWarning !== null ? [sessionWarning] : []),
        ...(written.length > 0 ? ['会话已写入磁盘；App 列表可能需要重新进入或重启引擎才会出现'] : []),
        ...(settingResults.some((entry) => entry.action === 'failed') ? ['部分设置未能恢复，见设置明细'] : []),
        ...(settingResults.some(entry => entry.action === 'skipped' && /allow-engine|显式确认/.test(entry.reason)) ? ['部分设置缺少恢复授权；请单独确认后重试，见设置明细'] : []),
        ...(settingResults.some(entry => entry.key === 'mcp' && entry.action === 'restored') ? ['MCP JSON 定义文件已恢复；当前引擎是否加载该文件尚未核实，请重启后核对'] : []),
        ...(settingResults.some((entry) => entry.action === 'restored' && entry.reload === 'engine') ? ['引擎设置需重启引擎生效'] : []),
        ...(settingResults.some((entry) => entry.action === 'restored' && entry.reload === 'app') ? ['界面设置需重启 App 生效'] : []),
        ...(pluginResults.some((entry) => entry.action === 'failed') ? ['部分插件未能安装，失败项的 profile 已回滚'] : []),
        // the self-install warning already says the restart is needed
        ...(pluginResults.some((entry) => entry.action === 'installed' && entry.name !== PLUGIN_NAME) ? ['插件需重启引擎才会加载'] : []),
        ...(outcome.nothingRestored && outcome.state === 'partial' ? ['这次没有恢复任何内容，明细里是每项失败原因'] : []),
        ...(reusedSessions.length > 0 ? [`${reusedSessions.length} 条会话此前已验证恢复过，本次复用未重写`] : []),
        '凭据未备份，模型渠道可能需要重新填写 Key',
      ],
    }
    upsertLedgerEntry(layout, {
      restoreId,
      archiveName: manifest.sessions.length > 0 ? (manifest.createdAt ?? '') : '',
      archiveSha256: verified.sha256,
      at: report.createdAt,
      sessions: written.map(sessionReceipt),
      pendingSessions,
      settings: settingResults.filter((entry) => entry.action === 'restored'),
      workspaces: ledgerWorkspaces,
      rollbackDir,
      steps,
      outcome: { state: outcome.state, reason: outcome.reason, nothingRestored: outcome.nothingRestored, at: isoNow() },
      attachments: attachmentRestore === null ? null : {
        restored: attachmentRestore.restored, existing: attachmentRestore.existing,
        conflicts: attachmentRestore.conflicts, failed: attachmentRestore.failed,
      },
      dependencies: { installed: environment?.installation?.installed ?? 0 },
      pluginData: completed.pluginData ?? null,
      plugins: pluginRows.filter((entry) => entry.action === 'installed').map((entry) => ({
        name: entry.name, version: entry.version, targetPath: entry.targetPath,
      })),
    })
    writeReport(layout, `restore-${restoreId}.json`, report)
    pruneRollback(layout, 3)

    const summary = summarizeRestore(settingResults)
    const workspaceFailed = workspaceResults.filter((entry) => entry.action === 'failed').length
    const pluginFailed = pluginRows.filter((entry) => entry.action === 'failed').length
    const pluginInstalled = pluginRows.filter((entry) => entry.action === 'installed').length
    writeStatus(layout, job.id, {
      state: outcome.state,
      phase: 'done',
      finishedAt: isoNow(),
      progress: 100,
      result: {
        restoreId,
        restored: written.length,
        settingsOnly,
        skipped: skipped.length,
        failed: failed.length,
        reused: reusedSessions.length,
        attachments,
        attachmentFiles: attachmentRestore,
        environment,
        unselected: unselected.length,
        settings: summary,
        settingResults,
        workspaces: {
          restored: workspaceResults.filter((entry) => entry.action === 'restored').length,
          failed: workspaceFailed,
          skipped: workspaceSkipped.length,
        },
        workspacePaths: workspaceResults
          .filter((entry) => entry.action === 'restored')
          .map((entry) => entry.targetPath),
        plugins: {
          installed: pluginInstalled,
          failed: pluginFailed,
          skipped: pluginRows.filter((entry) => entry.action === 'skipped').length,
        },
        pluginNames: pluginRows
          .filter((entry) => entry.action === 'installed')
          .map((entry) => entry.name),
        steps,
        outcome: { state: outcome.state, reason: outcome.reason, nothingRestored: outcome.nothingRestored },
        needRestart: report.warnings,
        sessions: written.map((item) => ({ newId: item.newId, originalId: item.originalId, events: item.events })),
      },
    })
    return { ok: true, result: { report, summary, skipped, reused: reusedSessions.length, steps, outcome, settingsOnly } }
  } catch (error) {
    // Session publishing maintains receipts even if a later operation throws.
    const receipt = findRestore(layout, restoreId)
    if ((receipt?.sessions?.length ?? 0) > completed.restored) {
      completed.restored = receipt.sessions.length
      completed.sessions = receipt.sessions
    }
    const hasCompleted = completed.restored > 0 || completed.workspaces.restored > 0
      || (completed.settings.restored ?? 0) > 0 || completed.plugins.installed > 0
      || (completed.attachments?.restored ?? 0) > 0 || (completed.dependencies?.installed ?? 0) > 0
    const phase = readStatus(layout, job.id)?.phase ?? 'init'
    importDiagnostics = error.importDiagnostics ?? importDiagnostics
    const retainedImport = options['keep-failed-import'] ? finishImportStage(importStage, true) : null
    if (retainedImport) { error.message += `；诊断副本：${retainedImport}`; importStage = null }
    // Steps that never ran are an interruption, not a silent continuation.
    const interrupted = (restoreSteps ?? []).map((step) => (step.requested === true && step.action === 'pending')
      ? { ...step, action: 'failed', reason: '恢复中断' } : step)
    const outcome = interrupted.length > 0 ? restoreOutcome(interrupted) : null
    try {
      writeReport(layout, `restore-${restoreId}-failure.json`, {
        restoreId, state: hasCompleted ? 'partial' : 'failed', failedPhase: phase,
        error: errorSummary(error.message), createdAt: isoNow(), completed, importDiagnostics, retainedImport,
        steps: interrupted, outcome,
      })
    } catch { /* status remains the primary failure record if report I/O fails */ }
    writeStatus(layout, job.id, {
      state: hasCompleted ? 'partial' : 'failed', phase, failedPhase: phase,
      error: errorSummary(error.message), finishedAt: isoNow(),
      result: hasCompleted ? {
        restoreId, ...completed,
        steps: interrupted,
        outcome: outcome === null ? null : { state: outcome.state, reason: outcome.reason, nothingRestored: outcome.nothingRestored },
      } : null,
      importDiagnostics, retainedImport,
    })
    throw error
  } finally {
    if (locked) {
      try {
        if (importStage) finishImportStage(importStage)
        rmSync(work, { recursive: true, force: true })
      } finally { releaseLock(layout, job.id) }
    }
  }
}

function pruneRollback(layout, keep = 3) {
  let names = []
  try {
    names = readdirSync(layout.rollback, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  } catch { return }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    rmSync(join(layout.rollback, name), { recursive: true, force: true })
  }
}

async function cmdRollback({ options, positional }) {
  const restoreId = positional[0]
  if (!restoreId) throw new CliError('用法：rollback <restoreId>')
  if (!/^[A-Za-z0-9._-]{1,80}$/u.test(restoreId) || restoreId === '.' || restoreId === '..') {
    throw new CliError('恢复记录 ID 非法', 3)
  }
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  const entry = findRestore(layout, restoreId)
  if (!entry) throw new CliError(`找不到恢复记录：${restoreId}`)
  // rollback shares the single-writer lock with restore/import: it must not
  // race a restore that is publishing the same logs
  const job = createJob(layout, { kind: 'rollback', label: '回滚恢复', id: options.job })
  let locked = false
  try {
    acquireLock(layout, job.id)
    locked = true
    writeStatus(layout, job.id, { phase: 'rollback', progress: 10 })
    const stamp = timestamp()
    const home = homedir()

    // Reconcile a restore that stopped between publishing a session and writing
    // its receipt: a pending row whose file matches its receipt is a real restore.
    const sessionReceipts = [...(entry.sessions ?? [])]
    const pendingSessions = []
    for (const item of entry.pendingSessions ?? []) {
      const receipt = item.receipt
      if (receipt === null || typeof receipt !== 'object') { pendingSessions.push(item); continue }
      const live = inspectRestoredSession({ dshHome, receipt })
      if (live.status === 'ok' && checkSessionReceipt(live.path, receipt).ok) {
        if (!sessionReceipts.some((row) => row.newId === receipt.newId)) sessionReceipts.push(receipt)
        continue
      }
      if (live.status === 'missing') continue
      pendingSessions.push(item)
    }

    const removedSessions = []
    const missingSessions = []
    const keptSessionRows = []
    const keptSessionReceipts = []
    for (const receipt of sessionReceipts) {
      const live = inspectRestoredSession({ dshHome, receipt })
      if (live.status === 'missing') {
        missingSessions.push({ id: receipt.newId, originalId: receipt.originalId ?? null })
        continue
      }
      if (live.status !== 'ok') {
        keptSessionRows.push({ id: receipt.newId, originalId: receipt.originalId ?? null, reason: live.reason ?? '无法确认会话文件，已保留' })
        keptSessionReceipts.push(receipt)
        continue
      }
      const check = checkSessionReceipt(live.path, receipt)
      if (!check.ok) {
        keptSessionRows.push({ id: receipt.newId, originalId: receipt.originalId ?? null, reason: rollbackReason(check) })
        keptSessionReceipts.push(receipt)
        continue
      }
      const use = sessionInUse(live.path)
      if (use.known !== true) {
        keptSessionRows.push({ id: receipt.newId, originalId: receipt.originalId ?? null, reason: '无法确认会话是否仍在使用，已保留' })
        keptSessionReceipts.push(receipt)
        continue
      }
      if (use.inUse === true) {
        keptSessionRows.push({ id: receipt.newId, originalId: receipt.originalId ?? null, reason: `会话仍被进程 ${use.pid} 使用，已保留` })
        keptSessionReceipts.push(receipt)
        continue
      }
      try {
        rmSync(dirname(live.path), { recursive: true, force: true })
        removedSessions.push(receipt.newId)
      } catch (error) {
        keptSessionRows.push({ id: receipt.newId, originalId: receipt.originalId ?? null, reason: `无法删除：${error.message}` })
        keptSessionReceipts.push(receipt)
      }
    }

    // Settings: only a target that still equals the digest written by the
    // restore is rolled back. Anything edited since is kept as-is.
    const settingsResult = []
    const keptSettings = []
    const keptSettingRows = []
    for (const row of entry.settings ?? []) {
      const def = SETTING_BY_KEY.get(row.key)
      if (def === undefined) {
        keptSettings.push({ key: row.key ?? null, reason: '未知设置项，已保留' })
        keptSettingRows.push(row)
        continue
      }
      const root = def.base === 'home' ? home : dshHome
      const target = join(root, def.path)
      if (!existsSync(target)) {
        settingsResult.push({ key: def.key, target: def.path, action: 'missing' })
        continue
      }
      if (typeof row.sha256 !== 'string') {
        keptSettings.push({
          key: def.key, target: def.path, previous: row.previous ?? null,
          reason: '恢复记录缺少摘要，无法确认是否改动，已保留',
        })
        keptSettingRows.push(row)
        continue
      }
      if (fileDigest(target) !== row.sha256) {
        keptSettings.push({
          key: def.key, target: def.path, previous: row.previous ?? null,
          reason: '恢复后设置已改动，已保留当前内容',
        })
        keptSettingRows.push(row)
        continue
      }
      const one = rollbackSettingSnapshot(dshHome, { key: def.key, previous: row.previous ?? null }, {
        home, rollbackDir: join(layout.rollback, restoreId),
      })
      settingsResult.push(one)
      if (one.action === 'failed') {
        keptSettings.push({ key: def.key, target: def.path, previous: row.previous ?? null, reason: one.reason })
        keptSettingRows.push(row)
      }
    }

    // a restored workspace is renamed aside, never deleted: the user may have
    // been working in it since, and rollback is not a "delete my files" button
    const workspaceResults = rollbackWorkspaces({ workspaces: entry.workspaces ?? [], stamp })
    const keptWorkspaces = workspaceResults.filter((row) => row.action === 'failed')

    const kept = {
      sessions: keptSessionRows,
      settings: keptSettings,
      pendingSessions: pendingSessions.length,
      workspaces: keptWorkspaces,
    }
    let forgotten = 0
    const anythingKept = keptSessionReceipts.length + keptSettingRows.length + pendingSessions.length + keptWorkspaces.length > 0
    if (anythingKept) {
      // Keep only what still needs attention, so a retry is about the leftovers.
      upsertLedgerEntry(layout, {
        ...entry,
        sessions: keptSessionReceipts,
        pendingSessions,
        settings: keptSettingRows,
        workspaces: keptWorkspaces,
        rollback: { at: isoNow(), kept },
        attempts: (Number(entry.attempts) || 1) + 1,
      })
    } else {
      forgotten = removeLedgerEntry(layout, restoreId)
    }
    const result = {
      restoreId,
      settings: settingsResult,
      removedSessions,
      missingSessions,
      keptSessions: keptSessionRows,
      keptSettings,
      workspaces: workspaceResults,
      keptPendingSessions: pendingSessions.length,
      // attachments and installed dependencies are content-addressed or shared:
      // they stay, and the report says so instead of implying a full undo
      attachmentsKept: entry.attachments?.restored ?? 0,
      dependenciesKept: entry.dependencies?.installed ?? 0,
      forgotten,
    }
    const state = anythingKept || settingsResult.some((row) => row.action === 'failed') ? 'partial' : 'done'
    writeReport(layout, `rollback-${restoreId}.json`, { ...result, state, at: isoNow(), kept })
    writeStatus(layout, job.id, {
      state,
      phase: 'done',
      progress: 100,
      finishedAt: isoNow(),
      result: {
        ...result,
        kept: {
          sessions: keptSessionRows.length,
          settings: keptSettings.length,
          pendingSessions: pendingSessions.length,
          workspaces: keptWorkspaces.length,
        },
      },
    })
    return { ok: true, result }
  } catch (error) {
    try {
      writeStatus(layout, job.id, {
        state: 'failed', phase: readStatus(layout, job.id)?.phase ?? 'rollback', failedPhase: 'rollback',
        error: errorSummary(error.message), finishedAt: isoNow(),
      })
    } catch { /* the thrown error stays the primary record */ }
    throw error
  } finally {
    if (locked) releaseLock(layout, job.id)
  }
}

async function cmdStatus({ options, positional }) {
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  const status = positional[0] ? readStatus(layout, positional[0]) : latestStatus(layout)
  return { ok: true, result: { status, reports: listReports(layout, 5) } }
}

async function cmdInfo({ options }) {
  const dshHome = resolveDshHome(options['dsh-home'])
  const layout = backupLayout(dshHome)
  ensureLayout(layout)
  const sessions = listSessionFiles(dshHome)
  const index = loadIndex(layout)
  // read-only discovery: the same lists the workspace/plugin exports would use
  const discovery = discoverWorkspaces({ dshHome, persistentRoot: persistentRoot() })
  const pluginDiscovery = discoverNativePlugins({ dshHome })
  // Report the author-declared range and whether the running DSH fits it, so a
  // version-mismatch question can be answered from one copy-pasteable snapshot.
  const engines = ownPackage()?.engines ?? {}
  const dshRange = typeof engines.dsh === 'string' && engines.dsh !== '' ? engines.dsh : null
  const currentNode = process.versions.node
  return {
    ok: true,
    result: {
      dshHome,
      dshVersion: dshVersion(),
      node: process.version,
      zstd: supported(),
      plugin: {
        version: PLUGIN_VERSION,
        engines,
        dshCompatible: dshRange === null ? null : satisfiesDshRange(dshRange, dshVersion()),
        nodeCompatible: typeof engines.node === 'string' ? satisfiesDshRange(engines.node, currentNode) : null,
      },
      sessions: sessions.length,
      sessionBytes: sessions.reduce((sum, entry) => sum + entry.bytes, 0),
      compression: detectRootCompression(dshHome),
      workspaces: discovery.workspaces.length,
      workspacePaths: discovery.workspaces.map((entry) => entry.path),
      plugins: pluginDiscovery.plugins.length,
      pluginNames: pluginDiscovery.plugins.map((entry) => entry.name),
      archives: index.archives.length,
      settingsExport: SETTINGS.filter((entry) => entry.defaultExport).map((entry) => entry.key),
      settingsRestore: SETTINGS.filter((entry) => entry.defaultRestore).map((entry) => entry.key),
      pluginBundle: publishedPluginInfo(layout),
      paths: layout,
    },
  }
}

function printEnvironment(env, dryRun) {
  console.log(`${dryRun ? '只读预览' : '依赖报告'}：缺失 ${env.plan.missing.length} 项，版本不同 ${env.plan.different.length} 项，无法核对 ${env.plan.unknown.length} 项`)
  for (const row of env.plan.different) console.log(`  ${row.manager} ${row.name}：已装 ${row.currentVersion}，备份 ${row.version}（保留已装版本）`)
  for (const row of env.preview.commands) console.log(`  将执行 ${JSON.stringify([row.command, ...row.args])}`)
  for (const [key, probe] of Object.entries(env.plan.probes)) {
    if (!probe.ok) console.log(`  ${key} 探测失败，未安装相关项目`)
    else if (probe.skipped > 0) console.log(`  ${key} 跳过 ${probe.skipped} 个不能自动迁移的来源条目，其余固定版本包正常处理`)
  }
  for (const row of env.installation?.results ?? []) console.log(`  ${row.manager ?? ''} ${row.name ?? ''} ${row.version ?? ''}：${row.status}${row.error ? `（${row.error}）` : ''}`)
  if (!env.installation) console.log('  未安装依赖；确认后加 --install-deps。不会更新 apt 索引。')
}

function printHuman(command, result) {
  if (!result.ok) return
  const value = result.result
  if (command === 'export' || command === 'export-session') {
    console.log(`备份完成：${value.name}`)
    console.log(`  大小：${human(value.bytes)}  会话：${value.sessions ?? 1}`)
    if (value.archivedSkipped > 0) console.log(`  已归档：${value.archivedSkipped} 条未备份（要一起备份加 --include-archived）`)
    if (value.settings?.length) console.log(`  设置：${value.settings.join('、')}`)
    else console.log('  设置：未包含')
    if (value.workspaces?.length) {
      console.log(`  工作区：${value.workspaces.length} 个，${value.workspaceFiles} 文件 ${human(value.workspaceBytes)}`)
      for (const item of value.workspaces) {
        const skipped = item.skippedTotal > 0 ? `，跳过 ${item.skippedTotal} 项` : ''
        console.log(`    ${item.key} ${item.path}（${item.files} 文件，${human(item.bytes)}${skipped}）`)
      }
      if (value.workspaces.every((item) => item.contentScan === 'off')) {
        console.log('  内容扫描：关闭（只按文件名规则；加 --scan 可扫描文本内容）')
      }
    }
    if (value.plugins?.length) {
      console.log(`  插件与预设：${value.plugins.length} 个，${value.pluginFiles} 文件 ${human(value.pluginBytes)}`)
      for (const item of value.plugins) {
        const how = item.kind === 'npm' ? 'npm，恢复时联网' : '本地源码'
        const kind = item.bundle === true ? '预设/扩展包' : '原生插件'
        const note = item.restorable === false ? `，不可直接恢复：${item.problem ?? '未知原因'}` : ''
        console.log(`    ${item.name}@${item.version ?? '未知'}（${kind}，${how}，${item.files} 文件）${note}`)
      }
    }
    if (value.attachments?.count > 0 || value.attachments?.missing > 0) {
      console.log(`  附件：${value.attachments.count} 个，${human(value.attachments.bytes ?? 0)}`
        + (value.attachments.missing > 0 ? `；${value.attachments.missing} 个未找到` : ''))
    }
    if (value.persistentPath) console.log(`  已同步到：${value.persistentPath}`)
    if (value.pluginBundle) console.log(`  插件包：${value.pluginBundle.path}（sha256 ${String(value.pluginBundle.sha256).slice(0, 12)}）`)
    if (value.pluginBundle?.tarball) console.log(`  插件 tgz：${value.pluginBundle.tarball.name}（sha256 ${String(value.pluginBundle.tarball.sha256).slice(0, 12)}）`)
    if (value.exportedTo && value.exportedTo !== value.persistentPath) console.log(`  已复制到：${value.exportedTo}`)
    if (value.skipped?.length) console.log(`  跳过：${value.skipped.length} 项`)
    for (const warning of value.warnings ?? []) console.log(`  ⚠ ${warning}`)
    return
  }
  if (command === 'import') {
    if (value.imported !== true) {
      console.log(`已在私有目录：${value.path}`)
    } else {
      console.log(`已导入：${value.path}`)
      console.log(`  会话 ${value.sessions ?? 0} 个  ${human(value.bytes)}`)
      if (value.settings?.length) console.log(`  设置：${value.settings.join('、')}`)
    }
    console.log(`  sha256：${value.sha256}`)
    return
  }
  if (command === 'verify') {
    console.log(`校验通过：${value.archive}`)
    console.log(`  会话 ${value.sessions} 个，设置 ${value.settings.length} 项，工作区 ${value.workspaces} 个，插件 ${value.plugins} 个，附件 ${value.attachments ?? 0} 个，文件 ${value.files} 个（格式 v${value.formatVersion}）`)
    console.log(`  创建于 ${fmtTime(value.createdAt)}`)
    return
  }
  if (command === 'list') {
    if (value.archives.length === 0) console.log('没有备份')
    for (const entry of value.archives) {
      console.log(`${entry.file}  ${human(entry.bytes)}  会话 ${entry.sessions ?? '?'}  ${fmtTime(entry.createdAt)}  ${entry.location === 'persistent' ? '手机存储' : '私有目录'}`)
    }
    return
  }
  if (command === 'restore') {
    const env = value.environment ?? value.report?.environment
    if (env) printEnvironment(env, value.dryRun === true)
    if (value.dryRun) return
    const outcome = value.outcome ?? value.report?.outcome
    const title = outcome?.state === 'partial' ? '恢复部分完成' : outcome?.state === 'failed' ? '恢复失败' : '恢复完成'
    console.log(value.settingsOnly === true
      ? `${title}：${value.summary?.restored ?? 0} 项设置`
      : `${title}：${value.report.sessions.length} 个会话`)
    if (outcome?.reason) console.log(`  ${outcome.reason}`)
    for (const step of value.steps ?? []) {
      if (step.requested !== true) continue
      if (step.action === 'done') continue
      console.log(`  ${step.label}：${step.action === 'skipped' ? step.reason : (step.reason ?? step.action)}`)
    }
    for (const item of value.report.sessions) console.log(`  ${item.originalId} → ${item.newId}`)
    if (value.report.unselected?.length) console.log(`  未选中 ${value.report.unselected.length} 个会话`)
    if (value.skipped.length) console.log(`  跳过 ${value.skipped.length} 个会话`)
    for (const item of value.report.failed ?? []) console.log(`  会话 ${item.id} 恢复失败（${item.reason}）`)
    for (const item of value.report.workspaces ?? []) {
      if (item.action === 'restored') {
        console.log(`  工作区 ${item.key} → ${item.targetPath}（${item.files} 文件，${human(item.bytes)}）`)
      } else {
        console.log(`  工作区 ${item.key} 失败：${item.reason ?? '未知原因'}`)
      }
    }
    for (const item of value.report.workspaceSkipped ?? []) {
      console.log(`  工作区 ${item.key} 未单独恢复：${item.reason}`)
    }
    for (const item of value.report.plugins ?? []) {
      if (item.action === 'installed') {
        const how = item.kind === 'npm' ? 'npm' : '本地源码'
        const kind = item.bundle === true ? '预设/扩展包' : '插件'
        const backup = item.backupPath === null ? '' : `，旧目录备份在 ${item.backupPath}`
        console.log(`  ${kind} ${describePluginResult(item)} 已装回（${how}，profile ${item.profile}，${item.files} 文件${backup}）`)
      } else {
        console.log(`  ${item.bundle === true ? '预设/扩展包' : '插件'} ${describePluginResult(item)}`)
      }
    }
    if (value.summary?.restored) console.log(`  设置已恢复 ${value.summary.restored} 项`)
    if (value.summary?.failed) console.log(`  设置失败 ${value.summary.failed} 项`)
    if (value.report.attachmentFiles?.restored > 0 || value.report.attachmentFiles?.conflicts > 0) {
      console.log(`  附件已恢复 ${value.report.attachmentFiles.restored} 个`
        + (value.report.attachmentFiles.conflicts > 0 ? `，${value.report.attachmentFiles.conflicts} 个本机已有不同内容` : ''))
    }
    for (const item of value.report.settings ?? []) {
      if (item.action === 'failed') {
        console.log(`    ${item.key}：${item.reason ?? '未知原因'}`)
        continue
      }
      // merge notes and content warnings only matter to a human reading the output
      const notes = item.action === 'restored' ? (item.warnings ?? []) : []
      if (notes.length > 0) console.log(`    ${item.key}：${notes.join('；')}`)
    }
    for (const warning of value.report.warnings) console.log(`  ⚠ ${warning}`)
    return
  }
  if (command === 'rollback') {
    const keptCount = (value.keptSessions?.length ?? 0) + (value.keptSettings?.length ?? 0)
      + (value.keptPendingSessions ?? 0)
    console.log(`回滚${keptCount > 0 ? '部分完成' : '完成'}：删除 ${value.removedSessions.length} 个恢复出的会话，还原设置 ${value.settings.length} 项`)
    if (keptCount > 0) console.log(`  保留 ${keptCount} 项已改动、仍在使用的项目；记录还在，处理后可再次回滚`)
    for (const item of value.keptSessions ?? []) console.log(`  会话 ${item.id} 保留：${item.reason}`)
    for (const item of value.keptSettings ?? []) console.log(`  设置 ${item.key} 保留：${item.reason}`)
    for (const item of value.workspaces ?? []) {
      if (item.action === 'moved-aside') console.log(`  工作区 ${item.key} 已移到 ${item.aside}`)
      else if (item.action === 'restored-backup') console.log(`  工作区 ${item.key} 已从备份还原：${item.targetPath}`)
      else if (item.action === 'failed') console.log(`  工作区 ${item.key} 回滚失败：${item.reason}`)
    }
    if (value.attachmentsKept > 0 || value.dependenciesKept > 0) {
      console.log(`  附件 ${value.attachmentsKept} 个、已安装依赖 ${value.dependenciesKept} 项保留不卸载`)
    }
    return
  }
  if (command === 'delete') {
    console.log(`已删除：${value.name}`)
    for (const path of value.removed) console.log(`  ${path}`)
    return
  }
  if (command === 'sync') {
    console.log(`已同步 ${value.mirrored.length} 份到 ${value.dir}`)
    if (value.cli) console.log(`命令行副本：${value.cli}`)
    if (value.plugin) console.log(`插件包副本：${value.plugin.path}（sha256 ${String(value.plugin.sha256).slice(0, 12)}）`)
    if (value.plugin?.tarball) console.log(`插件 tgz：${value.plugin.tarball.name}（sha256 ${String(value.plugin.tarball.sha256).slice(0, 12)}）`)
    return
  }
  if (command === 'info') {
    console.log(`DSH_HOME: ${value.dshHome}`)
    console.log(`DSH ${value.dshVersion} / Node ${value.node} / zstd ${value.zstd ? '可用' : '不可用'}`)
    console.log(`插件 v${value.plugin.version}（engines.dsh ${value.plugin.engines?.dsh ?? '未声明'}）`)
    if (value.plugin.dshCompatible === false) {
      console.log('提示：当前 DSH 不在插件声明的范围内，安装会被拒绝。处理见 README「版本不匹配怎么办」')
    }
    if (value.plugin.nodeCompatible === false) {
      console.log(`提示：Node ${value.plugin.engines?.node ?? ''} 不满足，部分功能可能不可用`)
    }
    console.log(`会话 ${value.sessions} 个，${human(value.sessionBytes)}，编码 ${value.compression}`)
    console.log(`可备份工作区 ${value.workspaces} 个`)
    for (const path of value.workspacePaths ?? []) console.log(`  ${path}`)
    console.log(`可备份插件与预设 ${value.plugins} 个`)
    for (const name of value.pluginNames ?? []) console.log(`  ${name}`)
    console.log(`私有备份目录：${value.paths.archives}`)
    return
  }
  if (command === 'status') {
    const status = value.status
    if (!status) { console.log('没有任务'); return }
    console.log(`${status.kind} ${status.state} ${status.phase} ${status.progress ?? 0}%`)
    if (status.result) console.log(JSON.stringify(status.result, null, 2))
    return
  }
  console.log(JSON.stringify(value, null, 2))
}

/**
 * `--help` / `--version` are answered before argument parsing: they are read by
 * people and by install scripts, so they must not depend on a valid command,
 * a readable DSH_HOME, or a writable backup directory.
 */
function earlyIntent(argv) {
  for (const arg of argv) {
    if (arg === '--') break
    if (arg === '--help' || arg === '-h') return 'help'
    if (arg === '--version' || arg === '-V') return 'version'
  }
  // Only the first positional token can be a word command; `delete help` must
  // still delete an archive named "help".
  if (argv[0] === 'help') return 'help'
  if (argv[0] === 'version') return 'version'
  return null
}

function usageText() {
  return `dshgo-backup ${PLUGIN_VERSION}
DSH Go 备份与恢复：会话、设置、工作区、插件与插件数据。

用法：
  dshgo-backup <命令> [选项]

常用：
  export                     备份会话与基础设置
  list                       列出本机备份
  restore <归档> --all       恢复工作区、会话、设置与插件
  info                       显示环境、版本与备份目录

命令与参数：
  export [--with <范围,...> | --preset quick|full] [--include-archived] [--workspace all|current|<路径,...>]
         [--settings default|none|<键,...>] [--workspace-exclude <glob,...>]
         [--workspace-max-file <MB>] [--workspace-max-files <n>] [--workspace-max-bytes <GB>]
         [--include-node-modules] [--include-sensitive] [--allow-oversize]
         [--scan] [--scan-max-files <n>] [--scan-max-file-size <KiB>] [--scan-budget <MiB>]
         [--attachments-max-bytes <字节>] [--plugin-data-max-bytes <字节>] [--out <目录>] [--no-mirror] [--include-no-cwd] [--json]
  export-session <sessionId> [--attachments-max-bytes <字节>] [--out <目录>] [--json]
  import <归档> [--force] [--keep-failed-import] [--json]
  verify <归档> [--json]
  list [--rebuild] [--json]
  sync [--json]
  delete <归档名> [--json]
  restore <归档> [--with <范围,...>] [--session <id,...|all|none>] [--settings default|none|<键,...>]
          [--workspace all|none|<key|原路径,...>] [--plugins none|auto|<包名,...>]
          [--all] [--workspace-map <from>=<to>[,...]] [--dsh-version <版本>]
          [--workspace-in-place] [--workspace-overwrite] [--workspace-dir <目录>]
          [--allow-engine] [--install-deps] [--dry-run] [--force] [--settings-only] [--allow-orphan] [--no-repair-attachments] [--recover-shared] [--keep-failed-import]
          [--install-plugin-deps] [--start-services] [--json]
  rollback <restoreId> [--json]
  status [jobId] [--json]
  info [--json]

范围：${SCOPE_KINDS.join(',')}
  恢复时 --with 之外还可以用 --session/--workspace/--plugins 单独选择；不选插件时不会安装插件。

选项：
  -h, --help     显示本帮助
  -V, --version  只显示版本号

退出码：0 成功（部分完成也是 0，看任务结果里的状态）· 1 用法错误 · 3 参数或校验失败 · 4 已有任务在跑 · 5 空间不足

示例：
  dshgo-backup export
  dshgo-backup export --preset full
  dshgo-backup list
  dshgo-backup restore dshgo-backup-20260101-120000.tar --all
  dshgo-backup restore <归档> --with plugins,plugin-data --plugins auto --install-plugin-deps

安装、各范围的取舍与恢复规则见 README.md。`
}

async function main() {
  const argv = process.argv.slice(2)
  const intent = earlyIntent(argv)
  if (intent === 'help') { console.log(usageText()); return }
  if (intent === 'version') { console.log(PLUGIN_VERSION); return }
  const { options, positional } = parseArgs(argv)
  const command = positional.shift()
  if (!command) {
    console.log(usageText())
    return
  }
  if (options.job !== undefined && (!/^[A-Za-z0-9._-]{1,80}$/.test(String(options.job)) || options.job === '.' || options.job === '..')) {
    throw new CliError('任务 id 非法')
  }
  const handlers = {
    export: cmdExport,
    'export-session': cmdExportSession,
    import: cmdImport,
    verify: cmdVerify,
    list: cmdList,
    sync: cmdSync,
    delete: cmdDelete,
    restore: cmdRestore,
    rollback: cmdRollback,
    status: cmdStatus,
    info: cmdInfo,
  }
  const handler = handlers[command]
  if (!handler) throw new CliError(`未知命令：${command}`)
  const result = await handler({ options, positional })
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else printHuman(command, result)
}

main().then(() => {
  process.exitCode = 0
}).catch((error) => {
  // Parsing can fail before cmdRestore gets options. Only repair an existing
  // queued panel task with an exact, safe id; independent CLI errors create none.
  const argv = process.argv.slice(2)
  const jobIndex = argv.indexOf('--job')
  const homeIndex = argv.indexOf('--dsh-home')
  const jobId = jobIndex >= 0 ? argv[jobIndex + 1] : null
  if (argv[0] === 'restore' && typeof jobId === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(jobId) && jobId !== '.' && jobId !== '..') {
    try {
      const layout = backupLayout(resolveDshHome(homeIndex >= 0 ? argv[homeIndex + 1] : undefined))
      const status = readStatus(layout, jobId)
      if (status?.state === 'queued' && status.kind === 'restore') {
        writeStatus(layout, jobId, { state: 'failed', phase: 'arguments', failedPhase: 'arguments', error: errorSummary(error.message), finishedAt: isoNow() })
      }
    } catch { /* preserve the original CLI error */ }
  }
  const code = error instanceof CliError ? error.exitCode : 3
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, error: error.message, exitCode: code }, null, 2))
  } else {
    console.error(`错误：${error.message}`)
  }
  process.exitCode = code
})