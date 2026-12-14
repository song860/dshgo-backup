// dsh-go 原生薄壳：面板 + 一个会话操作。
// 真正的工作全在 CLI 子进程里；插件只负责触发、读状态、画结果。
import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, lstatSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupLayout, displayPath, encodeSegment, isoNow, persistentArchivesDir, persistentCliDir, persistentRoot, PLAIN_LOG_NAME, timestamp, ZSTD_LOG_NAME } from './core/paths.mjs'
import { decodeLog } from './core/session.mjs'
import { attachmentRefsOf, attachmentRows } from './core/attachments.mjs'
import { errorSummary, jobLogTail, latestStatus, recentStatuses, readStatus, writeStatus } from './core/job.mjs'
import { deleteArchive, loadIndex, mergedArchives, readJson, rebuildIndex, sidecarPathFor, sidecarSummary } from './core/report.mjs'
import { summarizeRestore } from './core/summary.mjs'
import { archivedSessionIds } from './core/archived.mjs'
import { SETTINGS } from './core/settings.mjs'
import { pluginTargetPath, registeredPlugins } from './core/plugin-restore.mjs'
import { collectPluginFiles, discoverNativePlugins } from './core/plugins.mjs'
import { pluginDataTotals } from './core/plugin-data.mjs'
import { collectWorkspaceFiles, discoverWorkspaces, planWorkspaceTarget } from './core/workspace.mjs'
import { RESTORE_MEMORY, readPanelPrefs, writePanelPrefs } from './core/prefs.mjs'
import { DEFAULT_SCOPE, PRESETS, SCOPE_KINDS, kindLabel, normalizeScope, pendingScopeKinds, validateScope } from './core/scope.mjs'

export const name = '@song860/dshgo-backup'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
if (typeof VERSION !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(VERSION)) throw new Error('插件版本号无效')
const STATE_LABEL = { running: '进行中', done: '完成', failed: '失败', partial: '部分完成', queued: '启动中' }
const hasResult = state => state === 'done' || state === 'partial'
const isTerminal = state => hasResult(state) || state === 'failed'
const PHASE_LABEL = {
  init: '准备中',
  queued: '启动中',
  collect: '收集会话',
  sessions: '写入会话',
  settings: '收集设置',
  'plugin-data': '收集插件数据',
  'restore-plugin-data': '恢复插件数据',
  'start-service': '启动服务',
  environment: '收集依赖清单',
  'install-deps': '安装已确认依赖',
  archive: '打包归档',
  'scan-workspace': '扫描工作区',
  'copy-workspace': '复制工作区',
  'scan-plugin': '扫描插件',
  'copy-plugin': '复制插件',
  'restore-workspace': '恢复工作区',
  'install-plugin': '安装插件',
  lock: '等待任务锁',
  resolve: '查找归档',
  import: '导入归档',
  extract: '解包归档',
  startup: '启动任务',
  arguments: '检查参数',
  verify: '校验归档',
  plan: '检查目标',
  apply: '写回会话',
  done: '已完成',
  failed: '失败',
  interrupted: '已中断',
}
const ARCHIVE_LIMIT = 6

function dshHome() {
  return process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
}

function human(bytes) {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const WORKSPACE_LIMIT = 20
// One scope estimate may stat at most this many dirents across all workspaces:
// the panel stays responsive even when a workspace is a whole home directory.
const SCOPE_ENTRY_BUDGET = 40000

/** Byte size for the scope view; 0 stays 0 KB instead of the 1 KB floor. */
function sizeText(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  return human(bytes)
}

/**
 * What the next backup will contain, from the saved scope. Sizes live in the
 * scope view; the main panel only names the kinds so the text stays short.
 */
function scopeHint(ui) {
  const kinds = ui.backupRange ?? DEFAULT_SCOPE
  if (kinds.length === 0) return '范围：还没勾选，点「立即备份」选择'
  return `范围：${kinds.map((kind) => kindLabel(kind)).join(' + ')}（在「立即备份」里可改）`
}

/**
 * Read a multi-select result. The app sends `{ values: [...] }` (plan S1); older
 * bridges may hand over the array itself or one value. Anything else returns
 * `null` so the caller keeps its previous choice instead of resetting it.
 */
function backupKindsFromEvent(event) {
  const payload = event?.value
  const value = payload?.value ?? payload
  const raw = Array.isArray(value)
    ? value
    : (value !== null && typeof value === 'object' && Array.isArray(value.values)
      ? value.values
      : (typeof value === 'string' && SCOPE_KINDS.includes(value) ? [value] : null))
  if (raw === null) return null
  return normalizeScope(raw).kinds
}

/** Count the session logs the exporter would pack (two directory levels). */
function sessionTotals(home) {
  const root = join(home, 'sessions')
  // Archived sessions are excluded from the default estimate and counted apart.
  const archivedDirs = new Set()
  for (const id of archivedSessionIds(home).ids) {
    try { archivedDirs.add(encodeSegment(id)) } catch { /* unusable id cannot name a directory */ }
  }
  let projects = []
  try {
    projects = readdirSync(root, { withFileTypes: true })
  } catch {
    return { count: 0, bytes: 0, archivedCount: archivedDirs.size, archivedBytes: 0 }
  }
  let count = 0
  let bytes = 0
  let archivedCount = 0
  let archivedBytes = 0
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let segments = []
    try {
      segments = readdirSync(join(root, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const segment of segments) {
      if (!segment.isDirectory()) continue
      for (const name of [ZSTD_LOG_NAME, PLAIN_LOG_NAME]) {
        try {
          const stat = statSync(join(root, project.name, segment.name, name))
          if (!stat.isFile()) continue
          if (archivedDirs.has(segment.name)) {
            archivedCount++
            archivedBytes += stat.size
          } else {
            count++
            bytes += stat.size
          }
          break
        } catch { /* the other encoding may be the one present */ }
      }
    }
  }
  return { count, bytes, archivedCount, archivedBytes }
}

/**
 * Attachments referenced by the sessions the default export would pack. This
 * decodes each log, so it runs on the scope worker like the workspace walk; the
 * number is an estimate, the exporter re-resolves every source when it copies.
 */
function attachmentTotals(home) {
  const root = join(home, 'sessions')
  const store = join(home, 'attachments', 'v1')
  const archivedDirs = new Set()
  for (const id of archivedSessionIds(home).ids) {
    try { archivedDirs.add(encodeSegment(id)) } catch { /* unusable id cannot name a directory */ }
  }
  let count = 0
  let bytes = 0
  let truncated = false
  let projects = []
  try {
    projects = readdirSync(root, { withFileTypes: true })
  } catch {
    return { count: 0, bytes: 0, truncated: false }
  }
  const seen = new Set()
  const sizeOf = (path, expected) => {
    try {
      const stat = statSync(path)
      return stat.isFile() && stat.size === expected
    } catch { return false }
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let segments = []
    try {
      segments = readdirSync(join(root, project.name), { withFileTypes: true })
    } catch { continue }
    for (const segment of segments) {
      if (!segment.isDirectory() || archivedDirs.has(segment.name)) continue
      const dir = join(root, project.name, segment.name)
      for (const name of [ZSTD_LOG_NAME, PLAIN_LOG_NAME]) {
        let log = null
        try {
          const file = join(dir, name)
          if (!statSync(file).isFile()) continue
          log = decodeLog(readFileSync(file), name === ZSTD_LOG_NAME ? 'zstd' : 'none')
        } catch { continue }
        if (log === null) continue
        let refs = []
        try { refs = attachmentRefsOf(attachmentRows(log.events)) } catch { continue }
        for (const { kind, ref } of refs) {
          const digest = typeof ref?.attachmentId === 'string' ? /^sha256:([a-f0-9]{64})$/u.exec(ref.attachmentId)?.[1] : undefined
          if (!digest || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) continue
          const key = JSON.stringify([kind, ref.attachmentId, ref.name ?? null])
          if (seen.has(key)) continue
          const prefix = digest.slice(0, 2)
          const found = kind === 'image'
            ? sizeOf(join(store, 'objects', prefix, digest), ref.bytes)
            : (typeof ref.name === 'string' && sizeOf(join(store, 'files', prefix, digest, ref.name), ref.bytes))
              || sizeOf(join(store, 'file-objects', prefix, digest), ref.bytes)
          if (!found) continue
          seen.add(key)
          count++
          bytes += ref.bytes
        }
        break
      }
    }
  }
  return { count, bytes, truncated }
}

/** Settings the default export would carry (a handful of files at most). */
function settingsTotals(home, group = 'settings') {
  let count = 0
  let bytes = 0
  for (const entry of SETTINGS.filter((item) => item.group === group)) {
    try {
      const root = entry.base === 'home' ? homedir() : home
      const target = join(root, entry.path)
      if (lstatSync(dirname(target)).isSymbolicLink()) continue
      const stat = lstatSync(target)
      if (!stat.isFile()) continue
      count++
      bytes += stat.size
    } catch { /* missing settings are skipped by the exporter too */ }
  }
  return { count, bytes }
}

/**
 * Discovered workspaces and their packed size under one shared entry budget.
 * `truncated` means the number is a lower bound, and the view says "≥".
 */
function workspaceTotals(home) {
  const empty = { count: 0, bytes: 0, sensitive: 0, truncated: false }
  let discovery
  try {
    discovery = discoverWorkspaces({ dshHome: home, persistentRoot: persistentRoot() })
  } catch {
    return empty
  }
  let bytes = 0
  let sensitive = 0
  let truncated = false
  let budget = SCOPE_ENTRY_BUDGET
  for (const workspace of discovery.workspaces) {
    if (budget <= 0) {
      truncated = true
      break
    }
    try {
      const plan = collectWorkspaceFiles(workspace.path, {
        dshHome: home,
        persistentRoot: persistentRoot(),
        scanSecrets: false,
        maxEntries: budget,
      })
      bytes += plan.totalBytes
      sensitive += plan.sensitive.length
      budget -= plan.files.length + plan.dirs.length + plan.skipped.length
      if (plan.truncated) truncated = true
    } catch {
      truncated = true
    }
  }
  return { count: discovery.workspaces.length, bytes, sensitive, truncated }
}

/** Registered native plugins and profile bundles, plus the bytes their packages would add. */
function pluginTotals(home) {
  try {
    const discovery = discoverNativePlugins({ dshHome: home })
    let bytes = 0
    for (const plugin of discovery.plugins) {
      try { bytes += collectPluginFiles(plugin.sourcePath).totalBytes } catch { /* unreadable source */ }
    }
    return { count: discovery.plugins.length, bytes, data: pluginDataTotals(home, discovery.plugins) }
  } catch {
    return { count: 0, bytes: 0, data: { count: 0, bytes: 0, truncated: false } }
  }
}

/**
 * Stats every kind once, when the scope view opens. Tapping checkboxes must not
 * re-walk a workspace, so the snapshot lives in the panel state until the next
 * open; sizes can be a minute stale, the actual export is not.
 */
export function measureScope(home) {
  const plugins = pluginTotals(home)
  return {
    sessions: sessionTotals(home),
    settings: settingsTotals(home),
    workspaces: workspaceTotals(home),
    plugins,
    pluginData: plugins.data,
    // Metadata only: no preference contents or package-manager probes for estimates.
    preferences: settingsTotals(home, 'preferences'), engine: settingsTotals(home, 'engine'),
    attachments: attachmentTotals(home), environment: readJson(join(backupLayout(home).root, 'environment-cache.json'), { pending: true }),
  }
}

/** Shared scope choices; unsupported payloads are visible as development work, never silently omitted. */
function scopeView(ui) {
  const scope = ui.rangeScope ?? null
  const selected = ui.backupRange ?? DEFAULT_SCOPE
  const withSessions = selected.includes('sessions')
  const pending = pendingScopeKinds(selected)
  const stats = (kind) => kind === 'workspace' ? scope?.workspaces : kind === 'plugin-data' ? scope?.pluginData : scope?.[kind]
  const archivedCount = scope?.sessions?.archivedCount
  const archivedBytes = ui.includeArchived ? (scope?.sessions?.archivedBytes ?? 0) : 0
  const total = selected.reduce((sum, kind) => sum + (stats(kind)?.bytes ?? 0), 0) + archivedBytes
  const children = [
    { type: 'text', tone: 'muted', text: '归档未加密，写入共享存储。设置中的已知凭据字段会移除，无法安全处理的设置会跳过；分享前请人工检查。' },
    { type: 'actions', items: [
      { label: '轻量', action: { id: 'applyPreset', args: { preset: 'quick' } } },
      { label: '完整', action: { id: 'applyPreset', args: { preset: 'full' } } },
    ] },
    // The native app renders at most eight choices per options component.
    ...[false, true].map(environment => ({
      type: 'options', id: environment ? 'backupEnvironment' : 'backupRange', multi: true,
      selected: selected.filter(kind => (kind === 'environment') === environment),
      options: SCOPE_KINDS.filter(kind => (kind === 'environment') === environment).map((kind) => {
        const item = stats(kind)
        const waiting = pendingScopeKinds([kind]).length > 0
        let label = kindLabel(kind)
        if (kind === 'environment') label += Number.isFinite(item?.count) ? ` · 约 ${item.count} 项` : ' · 开始后统计'
        else if (waiting) label += ' · 待接入'
        else if (item === undefined) label += ' · 统计中'
        else label += ` ${item.count} ${kind === 'sessions' ? '条' : ['settings', 'engine', 'plugin-data'].includes(kind) ? '项' : kind === 'preferences' ? '个文件' : '个'}（${item.truncated ? '≥' : ''}${sizeText(item.bytes)}）`
        return { label, value: kind, description: kind === 'attachments' && !withSessions
          ? '先勾选会话'
          : kind === 'environment' ? '确认后补装缺失项' : waiting ? '后续步骤接入后才能备份' : kind === 'engine' ? '含渠道/预设 · 移除凭据' : kind === 'preferences' ? '个人说明 · 恢复需确认' : kind === 'plugins' ? '插件与预设源码' : kind === 'plugin-data' ? (selected.includes('plugins') && item?.count === 0 ? '没有可备份的插件数据' : '需先勾选插件 · 恢复需确认') : '' }
      }),
    })),
    { type: 'list', items: [{ title: `含已归档${Number.isFinite(archivedCount) ? ` ${archivedCount} 条` : ''} · ${ui.includeArchived ? '已开启' : '未开启'}`,
      subtitle: withSessions
        ? (ui.includeArchived ? '已归档会话会一起备份' : '已归档会话默认不备份')
        : '先勾选会话',
      ...(withSessions ? { action: 'toggleIncludeArchived' } : {}),
    }] },
    { type: 'text', tone: 'muted', text: selected.length === 0
      ? '还没勾选任何内容，至少选一项。'
      : scope === null ? '大小在后台统计，算好后会自动刷新。'
        : pending.length > 0 ? `已接入部分约 ${sizeText(total)}；待接入项目不计入估算。`
          : `预计约 ${sizeText(total)}；疑似敏感文件默认跳过，归档未加密。` },
  ]
  if (pending.length > 0) children.push({ type: 'callout', tone: 'warn', text: '所选范围含待接入项目；请先取消这些项目再开始。' })
  if (selected.includes('workspace') && scope?.workspaces.sensitive > 0) {
    children.push({ type: 'text', tone: 'muted', text: `工作区里 ${scope.workspaces.sensitive} 个疑似敏感文件默认跳过。` })
  }
  children.push({ type: 'actions', items: [
    { label: '开始备份', action: 'startBackup', style: 'primary' },
    { label: '返回', action: 'closeRange' },
  ] })
  return { type: 'stack', title: '备份范围', children }
}

function archiveWorkspaces(entry) {
  const list = archiveSidecarSummary(entry)?.workspaces
  if (!Array.isArray(list)) return []
  return list
    .filter((item) => item !== null && typeof item === 'object'
      && (typeof item.originalPath === 'string' || typeof item.key === 'string'))
    .map((item) => ({
      ...item,
      // 0.1.19-0.1.23 sidecars only kept key/title: still restorable, just not previewable
      label: typeof item.originalPath === 'string' && item.originalPath !== ''
        ? item.originalPath
        : `工作区 ${String(item.key ?? '?')}`,
    }))
}

/** One line per workspace: where a restore would put it, and why. */
function describeTarget(plan) {
  if (plan === null || typeof plan !== 'object') return '无法判断目标位置'
  switch (plan.action) {
    case 'new': return '将放回原路径'
    case 'fallback': return `原路径不可写，将落到 ${plan.targetPath}`
    case 'replace-empty':
    case 'replace': return `原地覆盖，旧目录改名为 ${plan.backupPath}`
    default: {
      const empty = String(plan.reason ?? '').includes('为空')
      return `${empty ? '原路径为空目录' : '原路径已有内容'}，将落到 ${plan.targetPath}`
    }
  }
}

/**
 * Preview of a workspace restore. Nothing is written: the stamp is a literal
 * `<时间>` placeholder until the CLI actually runs, so the rows cannot promise a
 * directory name the restore then fails to use.
 */
function previewTarget(home, workspace, ui) {
  try {
    return planWorkspaceTarget({
      originalPath: workspace.originalPath,
      inPlace: ui.wsInPlace,
      overwrite: ui.wsOverwrite,
      stamp: '<时间>',
      fallbackRoot: backupLayout(home).restored,
      dryRun: true,
    })
  } catch {
    return null
  }
}

/** The same skip rule the CLI applies: a directory inside another is not restored twice. */
function nestedParent(workspace, workspaces) {
  const path = typeof workspace.originalPath === 'string' ? workspace.originalPath.replace(/\/+$/, '') : ''
  if (path === '') return null
  return workspaces.find((other) => {
    if (other === workspace) return false
    const otherPath = typeof other.originalPath === 'string' ? other.originalPath.replace(/\/+$/, '') : ''
    return otherPath !== '' && otherPath !== path && path.startsWith(`${otherPath}/`)
  }) ?? null
}

/** The workspace restore entry: targets, the two placement toggles, one confirm. */
function workspaceView(home, entry, ui) {
  const workspaces = archiveWorkspaces(entry)
  const plans = workspaces.slice(0, WORKSPACE_LIMIT).map((workspace) => {
    const parent = nestedParent(workspace, workspaces)
    return {
      workspace,
      parent,
      // a skipped member has no landing path, so asking for one would be a lie
      plan: parent === null && typeof workspace.originalPath === 'string' && workspace.originalPath !== ''
        ? previewTarget(home, workspace, ui)
        : null,
    }
  })
  const skippedNested = plans.filter(({ parent }) => parent !== null).length
  const children = [
    {
      type: 'text',
      tone: 'muted',
      text: `来自 ${archiveTitle(entry)} · ${workspaces.length} 个工作区${skippedNested > 0 ? `（${skippedNested} 个包含在别的目录里，会跳过）` : ''}。原路径没有就放回原路径；已经有内容就放到旁边 -restored-<时间>，不会覆盖。`,
    },
  ]
  if (plans.length === 0) {
    children.push({ type: 'callout', tone: 'info', text: '读不到这个备份的工作区清单，可以用命令行 --workspace 指定。' })
  } else {
    children.push({
      type: 'list',
      items: plans.map(({ workspace, parent, plan }) => {
        const size = Number.isFinite(workspace.bytes) ? ` · 约 ${sizeText(workspace.bytes)}` : ''
        const subtitle = parent === null
          ? (workspace.originalPath === undefined
            ? '旧格式没记原路径；恢复位置由 CLI 按原路径决定'
            : `${describeTarget(plan)}${size}`)
          : `已包含在 ${parent.label ?? String(parent.key ?? '?')} 里，本次跳过（--workspace ${String(workspace.key ?? '?')} 可单独恢复）`
        return {
          title: workspace.label,
          subtitle,
          tone: parent === null ? undefined : 'muted',
        }
      }),
    })
    if (workspaces.length > WORKSPACE_LIMIT) {
      children.push({ type: 'text', tone: 'muted', text: `只列出前 ${WORKSPACE_LIMIT} 个，其余用命令行的 --workspace 指定。` })
    }
  }
  const emptyTargets = plans.some(({ plan }) => plan !== null && plan.action === 'sibling' && String(plan.reason ?? '').includes('为空'))
  const occupied = plans.some(({ plan }) => plan !== null && (plan.action === 'sibling' || plan.action === 'replace') && !String(plan.reason ?? '').includes('为空'))
  const toggles = [{
    title: '恢复后自动加入 App 工作区列表',
    subtitle: ui.autoRegister === false ? '已关闭：恢复后要手动「添加工作区」' : '已开启：新目录直接出现在工作区列表（本机偏好）',
    tone: ui.autoRegister === false ? undefined : 'info',
    action: { id: 'toggleAutoRegister' },
  }]
  if (emptyTargets || ui.wsInPlace) {
    toggles.push({
      title: '原路径为空目录时直接恢复进去',
      subtitle: ui.wsInPlace ? '已开启（命令行参数 --workspace-in-place）' : '未开启：默认落到旁边的 -restored-<时间>',
      tone: ui.wsInPlace ? 'info' : undefined,
      action: { id: 'toggleInPlace' },
    })
  }
  if (occupied || ui.wsOverwrite) {
    toggles.push({
      title: '覆盖原路径（旧目录改名 .bak-<时间>）',
      subtitle: ui.wsOverwrite
        ? '已开启（命令行参数 --workspace-overwrite）'
        : (ui.wsArmed ? '再点一次确认开启' : '未开启；开启要连点两次'),
      tone: ui.wsArmed && !ui.wsOverwrite ? 'warn' : (ui.wsOverwrite ? 'info' : undefined),
      action: { id: 'toggleOverwrite' },
    })
  }
  if (toggles.length > 0) children.push({ type: 'list', items: toggles })
  if (workspaces.length > 0) {
    children.push({
      type: 'text',
      tone: 'muted',
      text: ui.autoRegister === false
        ? '恢复出的目录要在 App 里「添加工作区」才会出现在列表；覆盖恢复的旧目录留在旁边，rollback 可还原。'
        : '恢复出的目录会自动加入 App 的工作区列表；覆盖恢复的旧目录留在旁边，rollback 可还原。',
    })
  }
  children.push({ type: 'actions', items: [{ label: '返回', action: 'closeWorkspaces' }] })
  children.push({ type: 'confirm', id: 'restoreWorkspaces', confirmLabel: '恢复工作区', cancelLabel: '取消' })
  return { type: 'stack', title: '恢复工作区', children }
}

/** Local "MM-DD HH:mm" (adds the year only when it is not the current one). */
function localTime(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '未知时间'
  const pad = (n) => String(n).padStart(2, '0')
  const prefix = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}-`
  return `${prefix}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Copy the CLI + core next to the private data so uninstalling keeps recovery working. */
function runtimeCli(home) {
  const layout = backupLayout(home)
  const dir = join(layout.runtime, VERSION)
  const cli = join(dir, 'bin', 'dshgo-backup.mjs')
  // An interrupted copy can leave the entry point without its imports.
  const ready = join(dir, '.ready')
  if (!existsSync(ready) || !existsSync(cli) || !existsSync(join(dir, 'package.json')) || !existsSync(join(dir, 'lib', 'core'))) {
    mkdirSync(dir, { recursive: true })
    rmSync(ready, { force: true })
    cpSync(join(ROOT, 'bin'), join(dir, 'bin'), { recursive: true })
    cpSync(join(ROOT, 'lib', 'core'), join(dir, 'lib', 'core'), { recursive: true })
    cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'))
    // keep the licence (and readme) with the copy: MIT requires it to travel
    for (const name of ['LICENSE', 'README.md']) {
      const from = join(ROOT, name)
      if (existsSync(from)) cpSync(from, join(dir, name))
    }
    writeFileSync(ready, '')
    for (const name of readdirSync(layout.runtime)) {
      if (name !== VERSION) rmSync(join(layout.runtime, name), { recursive: true, force: true })
    }
    try {
      // A copy on shared storage is the only thing that survives an app reinstall.
      const portable = persistentCliDir()
      mkdirSync(portable, { recursive: true })
      cpSync(join(ROOT, 'bin'), join(portable, 'bin'), { recursive: true })
      cpSync(join(ROOT, 'lib', 'core'), join(portable, 'lib', 'core'), { recursive: true })
      cpSync(join(ROOT, 'package.json'), join(portable, 'package.json'))
    } catch { /* shared storage may be unavailable */ }
  }
  return cli
}

function startCli(home, args, jobId) {
  const layout = backupLayout(home)
  mkdirSync(layout.logs, { recursive: true })
  const cli = runtimeCli(home)
  const logFile = `cli-${jobId}.log`
  writeStatus(layout, jobId, { logFile })
  const fd = openSync(join(layout.logs, logFile), 'a', 0o600)
  try {
    const child = spawn(process.execPath, [cli, ...args], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, DSH_HOME: home },
    })
    child.once('error', (error) => {
      const status = readStatus(layout, jobId)
      if (status?.state === 'queued') writeStatus(layout, jobId, {
        state: 'failed', phase: 'startup', failedPhase: 'startup', launch: 'failed',
        error: `任务没有启动：${errorSummary(error.message)}`, finishedAt: isoNow(),
      })
    })
    child.once('exit', (code, signal) => {
      const status = readStatus(layout, jobId)
      if (status?.state === 'queued' || status?.state === 'running') writeStatus(layout, jobId, {
        state: 'failed', phase: status.state === 'queued' ? 'startup' : status.phase,
        failedPhase: status.state === 'queued' ? 'startup' : status.phase,
        error: status.error || jobLogTail(layout, status) || `进程启动后已退出（${signal ?? code}），请查看日志后重试`, finishedAt: isoNow(),
      })
    })
    // The child can already have written running/done; never regress its state.
    if (readStatus(layout, jobId)?.state === 'queued') writeStatus(layout, jobId, { pid: child.pid ?? null, launch: child.pid ? 'spawned' : 'pending' })
    child.unref()
    return child.pid ?? 0
  } finally {
    closeSync(fd)
  }
}

function archiveTitle(entry) {
  return localTime(entry.createdAt)
}

function archiveSummary(entry) {
  const count = Number.isFinite(entry.sessions) ? `${entry.sessions} 个会话` : '会话数未知'
  return `${count} · ${human(entry.bytes)}`
}

function archiveKind(entry) {
  return String(entry.file).includes('-session.tar') ? '单会话' : '整机'
}

function statusText(status) {
  if (status.kind === 'restore' && isTerminal(status.state)) return summarizeRestore(status).title
  if (status.kind === 'export' && status.state === 'partial') {
    const count = Array.isArray(status.result?.warnings) ? status.result.warnings.length : 0
    return `备份完成${count > 0 ? ` · ${count} 条提示` : ' · 有提示'}`
  }
  const state = STATE_LABEL[status.state] ?? status.state
  const progress = status.state === 'running'
    ? ` · ${PHASE_LABEL[status.phase] ?? status.phase ?? ''}${Number.isFinite(status.progress) ? ` ${status.progress}%` : ''}`
    : ''
  const failure = (status.state === 'failed' || status.state === 'partial') && status.error ? `：${status.error}` : ''
  const startup = status.startupWarning ? ` · ${status.startupWarning}` : ''
  return `${status.label ?? status.kind} · ${state}${progress}${failure}${startup}`
}

function processAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * A crashed CLI leaves `running` behind, and a spawn that never came up leaves
 * `queued` with the panel's own pid. Showing either as "进行中" is a lie, so the
 * same repair the CLI does is applied here before painting.
 */
function displayStatus(layout) {
  const status = latestStatus(layout)
  if (status === null) return null
  if (status.state !== 'running' && status.state !== 'queued') {
    // Only a failure owns an error line. `partial` means the export finished
    // with warnings; pasting the log tail in as an error painted them red and
    // told the user to retry a backup that was already written.
    return status.state === 'failed' && !status.error
      ? { ...status, error: jobLogTail(layout, status) || null } : status
  }
  const updated = Date.parse(status.updatedAt ?? '')
  const stale = Number.isFinite(updated) && Date.now() - updated > 2 * 60 * 1000
  const dead = status.state === 'running' && !processAlive(status.pid)
  const startupDead = status.state === 'queued' && status.launch === 'spawned' && !processAlive(status.pid)
  if (!dead && !startupDead) {
    return status.state === 'queued' && stale ? { ...status, startupWarning: '启动超时，请查看日志' } : status
  }
  const patch = { state: 'failed', phase: startupDead ? 'startup' : status.phase,
    failedPhase: startupDead ? 'startup' : status.phase, finishedAt: isoNow(),
    error: status.error || jobLogTail(layout, status) || (startupDead ? '进程启动后已退出，请查看日志后重试' : '进程已退出，请查看日志后重试') }
  try { writeStatus(layout, status.id, patch) } catch { /* the panel still shows the patched copy */ }
  return { ...status, ...patch }
}

function statusTone(status) {
  if (status.state === 'failed') return 'bad'
  if (status.state === 'partial') return 'warn'
  if (status.state === 'running' || status.state === 'queued') return 'info'
  return 'good'
}

/** Keep one line of free text inside what a panel row can paint. */
function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const PICK_LIMIT = 50

// Which archived settings the panel may offer. Low-risk ones are the same pair
// the CLI restores by default; engine-side ones stay behind an explicit tap.
// A high-risk setting written by the app (companion state) is not an engine
// setting: it gets its own entry in the range/restore UI, not the engine row.
const LOW_RISK_SETTINGS = SETTINGS.filter((entry) => entry.group === 'settings').map((entry) => entry.key)
const ENGINE_SETTINGS = SETTINGS.filter((entry) => entry.group === 'engine').map((entry) => entry.key)
const PREFERENCE_SETTINGS = SETTINGS.filter((entry) => entry.group === 'preferences').map((entry) => entry.key)
const SETTING_LABEL = new Map(SETTINGS.map((entry) => [entry.key, entry.label]))

/**
 * Summary of an archive. Newer sidecars keep it at the top level (the per-file
 * manifest stays inside the tar); v1 sidecars nested a full manifest, and both
 * shapes have to work because old backups stay restorable.
 */
function archiveSidecarSummary(entry) {
  if (entry === null) return null
  return sidecarSummary(readJson(sidecarPathFor(entry.path), null))
}

/** Setting keys recorded in an archive sidecar (empty when it cannot be read). */
function archiveSettingKeys(entry) {
  const list = archiveSidecarSummary(entry)?.settings
  if (!Array.isArray(list)) return []
  return list.map((item) => item.key ?? item.target).filter((key) => typeof key === 'string' && key !== '')
}

/** Sessions recorded in an archive sidecar (empty when the sidecar is missing). */
function archiveSessions(entry) {
  const sessions = archiveSidecarSummary(entry)?.sessions
  return Array.isArray(sessions) ? sessions : []
}

/**
 * Native plugins recorded in an archive sidecar (old packages have none). The
 * sidecar sits on shared storage, so rows without a usable name are dropped
 * instead of being painted as `undefined`.
 */
function archivePlugins(entry) {
  const plugins = archiveSidecarSummary(entry)?.plugins
  if (!Array.isArray(plugins)) return []
  return plugins.filter((plugin) => plugin !== null && typeof plugin === 'object'
    && typeof plugin.name === 'string' && plugin.name !== '')
}

function sessionLabel(item) {
  const id = String(item.originalId ?? '')
  const tail = id.length > 10 ? `…${id.slice(-8)}` : id
  const kind = item.isSubagent === true ? '子代理' : (item.isSeeded === true ? '预设' : '会话')
  const size = Number.isFinite(item.bytes) ? human(item.bytes) : null
  // older archives predate these fields, so every part degrades to the id tail.
  // Date range is ±8.64e15 ms; a corrupt sidecar must not crash the whole view.
  const when = Number.isFinite(item.createdAt) && Math.abs(item.createdAt) <= 8.64e15
    ? localTime(new Date(item.createdAt).toISOString())
    : null
  const title = typeof item.title === 'string' && item.title !== '' ? item.title : tail
  const meta = [when, kind, size].filter(Boolean).join(' · ')
  return { title, subtitle: meta }
}

/**
 * Newest first, so a long archive is scannable; entries without a time go last.
 * The sidecar stores sessions in scan order, not by time, so every consumer must
 * use this same order — indexing the raw array selects a different session.
 */
function orderedSessions(sessions) {
  return [...sessions].sort((a, b) => {
    const left = Number.isFinite(a.createdAt) ? a.createdAt : -Infinity
    const right = Number.isFinite(b.createdAt) ? b.createdAt : -Infinity
    if (left !== right) return right - left
    return String(a.originalId ?? '').localeCompare(String(b.originalId ?? ''))
  })
}

/** Pick one session out of a multi-session archive. */
function pickerView(entry, pickedSession, sessions) {
  sessions = orderedSessions(sessions)

  const children = [
    { type: 'text', tone: 'muted', text: `来自 ${archiveTitle(entry)} · 共 ${sessions.length} 个会话，只恢复选中的那一个。` },
  ]
  if (sessions.length === 0) {
    children.push({ type: 'callout', tone: 'info', text: '读不到这个备份的会话清单，可以用命令行指定。' })
  } else {
    children.push({
      type: 'list',
      items: sessions.slice(0, PICK_LIMIT).map((item) => ({
        ...sessionLabel(item),
        trailing: pickedSession === item.originalId ? '已选' : undefined,
        tone: pickedSession === item.originalId ? 'info' : undefined,
        // the id travels with the row: an index would be read against the raw
        // sidecar order and silently select a neighbouring session
        action: { id: 'pickSession', args: { id: String(item.originalId ?? '') } },
      })),
    })
    if (sessions.length > PICK_LIMIT) {
      children.push({ type: 'text', tone: 'muted', text: `只列出前 ${PICK_LIMIT} 个，其余用命令行的 --session 指定。` })
    }
  }
  children.push({ type: 'text', text: { $: 'data.pickedLabel' } })
  children.push({ type: 'actions', items: [{ label: '返回', action: 'closePicker' }] })
  children.push({ type: 'confirm', id: 'restoreOne', confirmLabel: '确认恢复这条', cancelLabel: '取消' })
  return { type: 'stack', title: '选择会话', children }
}

/** How many plugin rows one view may paint (32 KiB / 120 nodes budget). */
const PLUGIN_LIMIT = 20

/**
 * Plugins of one archive plus what stands in their way. The install target comes
 * from the archived `safeName`, exactly what the CLI uses; a sidecar without one
 * (or with an unsafe name) simply shows no conflict hint — the CLI still refuses.
 */
function pluginRowsFor(home, entry) {
  const registered = registeredPlugins(home)
  return archivePlugins(entry).map((plugin) => {
    let conflict = null
    if (plugin.restorable !== false) {
      try {
        if (existsSync(pluginTargetPath(home, plugin.safeName ?? ''))) conflict = '已存在 · 将跳过（命令行 --force 可覆盖）'
      } catch { /* unsafe name in the sidecar */ }
      if (conflict === null && registered.has(plugin.name)) conflict = '已存在 · 将跳过（命令行 --force 可覆盖）'
    }
    return { ...plugin, conflict }
  })
}

/**
 * One row per archived plugin: tap once to arm, once more to install. Installing
 * a plugin replaces running code, so a single stray tap never installs one --
 * only a second tap, or "全部恢复" with its own confirm block, does.
 */
function pluginView(home, entry, armed) {
  const plugins = pluginRowsFor(home, entry)
  const children = [
    { type: 'text', tone: 'muted', text: `来自 ${archiveTitle(entry)} · 装回后需重启引擎才会加载；已存在的默认跳过。覆盖或允许引擎版本不匹配只能在命令行（--force / --allow-engine）。` },
  ]
  if (plugins.length === 0) {
    children.push({ type: 'callout', tone: 'info', text: '读不到这个备份的插件清单，可以用命令行 --plugins 指定。' })
  } else {
    children.push({
      type: 'list',
      items: plugins.slice(0, PLUGIN_LIMIT).map((plugin) => {
        const parts = [plugin.version === null || plugin.version === undefined ? '未知版本' : `v${plugin.version}`]
        if (plugin.bundle === true) parts.push('预设/扩展包')
        parts.push(plugin.kind === 'npm' ? 'npm 包，需联网' : '本地源码')
        if (plugin.restorable === false) parts.push(`不可恢复：${plugin.problem ?? '包不完整'}`)
        else if (plugin.conflict !== null) parts.push(plugin.conflict)
        else if (armed === plugin.name) parts.push('再点一次确认装回')
        return {
          title: plugin.name,
          subtitle: parts.join(' · '),
          tone: plugin.restorable !== false && plugin.conflict === null && armed === plugin.name ? 'info' : undefined,
          action: { id: 'installPlugin', args: { name: String(plugin.name) } },
        }
      }),
    })
    if (plugins.length > PLUGIN_LIMIT) {
      children.push({ type: 'text', tone: 'muted', text: `只列出前 ${PLUGIN_LIMIT} 个，其余用命令行的 --plugins 指定。` })
    }
  }
  children.push({ type: 'actions', items: [{ label: '返回', action: 'closePlugins' }] })
  return { type: 'stack', title: '恢复插件', children }
}

/** Path of the generated recovery note (kept next to the portable CLI). */
function notePath() {
  return join(persistentCliDir(), '恢复说明.txt')
}

function readNote() {
  try {
    return readFileSync(notePath(), 'utf8')
  } catch {
    return ''
  }
}

/**
 * The note rendered inside the panel: the protocol has no "open this file"
 * effect (open only targets app pages, link only accepts https), so the text is
 * shown here and can be copied out.
 *
 * Only the four things a person actually does are listed. The full note is 50+
 * lines, and a page that long gets cut off by the App before the 返回 row, so it
 * is reachable through 复制全文 instead of being drawn line by line.
 */
function noteView() {
  const raw = readNote()
  const children = []
  if (raw === '') {
    children.push({ type: 'callout', tone: 'info', text: '还没有说明文件：先做一次备份，成功后会自动生成。' })
    children.push({ type: 'actions', items: [{ label: '返回', action: 'closeNote' }] })
    return { type: 'stack', title: '恢复说明', children }
  }
  children.push({
    type: 'keyValue',
    items: [
      ['装回插件', '放回插件目录 → dsh plugin add → 重启引擎'],
      ['恢复会话', 'list 看归档 → import 导入 → restore 恢复'],
      ['恢复工作区', 'restore <归档名> --workspace all'],
      ['设置与凭据', '恢复设置要重启；Key 不在备份里'],
    ],
  })
  children.push({
    type: 'list',
    items: [{ title: '复制完整说明', subtitle: notePath(), action: 'copyNote' }],
  })
  children.push({ type: 'actions', items: [{ label: '返回', action: 'closeNote' }] })
  return { type: 'stack', title: '恢复说明', children }
}

const SCOPE_TTL_MS = 5 * 60 * 1000

const KIND_SHORT = { sessions: '会话', settings: '设置', workspace: '工作区', plugins: '插件' }

function scopeShort(ui) {
  const kinds = ui.backupRange ?? DEFAULT_SCOPE
  if (kinds.length === 0) return '范围未选'
  return kinds.map((kind) => KIND_SHORT[kind] ?? kindLabel(kind)).join(' + ')
}

/** Short title, counts and registration are distinct native text rows. */
function restoreHeadline(status, registration) {
  const paths = Array.isArray(status?.result?.workspacePaths) ? status.result.workspacePaths : []
  const vanished = paths.length > 0 && paths.every((path) => typeof path === 'string' && !existsSync(path))
  return summarizeRestore(status, vanished ? 'gone' : registration?.get?.(status.id))
}

function restoreCard(status, registration) {
  const summary = restoreHeadline(status, registration)
  const children = [{ type: 'text', text: summary.title }]
  if (summary.subtitle) children.push({ type: 'text', text: summary.subtitle })
  if (summary.registration) children.push({ type: 'text', tone: 'muted', text: summary.registration })
  // A long error stays intact in the detail page; the card uses a short next step.
  if (summary.reason) children.push({ type: 'text', text: summary.reason.length <= 36 ? summary.reason : '恢复时发生错误，请查看详情。' })
  children.push({ type: 'list', items: [{ title: '查看恢复详情', subtitle: '落点与提醒', action: 'openResult' }] })
  return { type: 'stack', children }
}

/** The selected archive's actions: short rows, no prose. */
function restoreRows(home, entry, settingsArmed, deleteArmed) {
  const rows = []
  const workspaces = archiveWorkspaces(entry).length
  const plugins = pluginRowsFor(home, entry)
  const sessions = Number(entry.sessions ?? 0)
  const keys = archiveSettingKeys(entry)
  const low = LOW_RISK_SETTINGS.filter((key) => keys.includes(key)).length
  const engine = ENGINE_SETTINGS.filter((key) => keys.includes(key)).length
  const preferences = PREFERENCE_SETTINGS.filter((key) => keys.includes(key)).length
  if (workspaces > 0) rows.push({ title: '恢复工作区', subtitle: `${workspaces} 个`, action: 'openWorkspaces' })
  if (plugins.length > 0) {
    const restorable = plugins.filter((plugin) => plugin.restorable !== false && plugin.conflict === null).length
    const pluginNote = restorable === 0
      ? `${plugins.length} 个 · 已安装`
      : (restorable === plugins.length ? `${plugins.length} 个 · 全部恢复会装` : `${restorable}/${plugins.length} 个可装`)
    rows.push({ title: '恢复插件', subtitle: pluginNote, action: 'openPlugins' })
  }
  if (sessions > 1) rows.push({ title: '恢复一个会话', subtitle: `${sessions} 条里挑一条`, action: 'openPicker' })
  if (low > 0) {
    rows.push({
      title: '恢复基础设置',
      subtitle: settingsArmed === 'low' ? '再点一次确认' : `${low} 项 · 覆盖当前`,
      action: { id: 'restoreSettings', args: { scope: 'low' } },
    })
  }
  if (preferences > 0) rows.push({ title: '恢复个人偏好', subtitle: settingsArmed === 'preferences' ? '再点一次确认' : `${preferences} 项 · 覆盖前存原副本`, action: { id: 'restoreSettings', args: { scope: 'preferences' } } })
  if (engine > 0) {
    rows.push({
      title: '恢复引擎设置',
      subtitle: settingsArmed === 'engine' ? '再点一次确认' : `${engine} 项 · 需重启`,
      action: { id: 'restoreSettings', args: { scope: 'engine' } },
    })
  }
  rows.push({
    title: deleteArmed ? '再点一次确认删除' : '删除这份备份',
    subtitle: deleteArmed ? '归档和索引都会删掉' : '不动已恢复的数据',
    tone: deleteArmed ? 'bad' : undefined,
    action: 'deleteSelected',
  })
  return rows
}

const REGISTRATION_HINT = {
  added: '已加入 App 的工作区列表，打开工作区就能看到。',
  pending: '正在加入 App 的工作区列表…',
  off: '自动加入已关闭，需要手动「添加工作区」。',
  unavailable: '这台主机没有工作区服务，需要手动「添加工作区」。',
  failed: '自动加入失败，需要手动「添加工作区」。',
  partial: '部分已加入，其余需要手动「添加工作区」。',
  gone: '落地目录已经不在了（可能被手动删掉）。',
}

/** One line per step: what ran, what did not, and why. */
function stepSubtitle(step) {
  const counts = step?.counts ?? {}
  const restored = Number(counts.restored) || 0
  const failed = Number(counts.failed) || 0
  const skipped = Number(counts.skipped) || 0
  switch (step?.action) {
    case 'done': {
      const reused = Number(counts.reused) || 0
      if (restored > 0 && reused > 0) return `完成 · 新写 ${restored} 项 · 复用 ${reused} 项`
      if (restored > 0) return `完成 · ${restored} 项`
      if (reused > 0) return `此前已验证过 · 复用 ${reused} 项`
      return typeof step.reason === 'string' && step.reason !== '' ? step.reason : '完成'
    }
    case 'partial':
      return typeof step.reason === 'string' && step.reason !== ''
        ? `部分完成：${step.reason}`
        : `部分完成 · ${restored} 项，${failed + skipped} 项未完成`
    case 'failed':
      return typeof step.reason === 'string' && step.reason !== '' ? `失败：${step.reason}` : '失败'
    case 'blocked':
      return typeof step.reason === 'string' && step.reason !== '' ? `需确认：${step.reason}` : '需要确认'
    case 'skipped':
      return step.requested === true ? '本次未执行' : '本次未选择'
    default:
      return '未执行'
  }
}

/** The rollback summary after a rollback job, as its own small card. */
function rollbackCard(status) {
  const result = status !== null && typeof status.result === 'object' && status.result !== null ? status.result : {}
  const title = status.state === 'done' ? '回滚完成' : status.state === 'partial' ? '部分回滚' : '回滚失败'
  const removed = Array.isArray(result.removedSessions) ? result.removedSessions.length : 0
  const keptSessions = Array.isArray(result.keptSessions) ? result.keptSessions.length : 0
  const rolledBackSettings = (result.settings ?? []).filter((row) => row.action === 'rolled-back' || row.action === 'removed').length
  const keptSettings = Array.isArray(result.keptSettings) ? result.keptSettings.length : 0
  const children = [{ type: 'text', text: title }]
  if (removed + rolledBackSettings > 0) children.push({ type: 'text', text: `已撤销 会话 ${removed} 条 · 设置 ${rolledBackSettings} 项` })
  if (keptSessions + keptSettings > 0) children.push({ type: 'text', tone: 'warn', text: `保留已改动或仍在使用的项目 ${keptSessions + keptSettings} 项` })
  const attached = Number(result.attachmentsKept) || 0
  const deps = Number(result.dependenciesKept) || 0
  if (attached + deps > 0) children.push({ type: 'text', tone: 'muted', text: `附件 ${attached} 个、已安装依赖 ${deps} 项保留不卸载` })
  const keptRows = [
    ...(Array.isArray(result.keptSessions) ? result.keptSessions.map((row) => ({ title: `会话 ${String(row.id ?? '').slice(0, 12)}`, reason: row.reason })) : []),
    ...(Array.isArray(result.keptSettings) ? result.keptSettings.map((row) => ({ title: `设置 ${String(row.key ?? row.target ?? '')}`, reason: row.reason })) : []),
  ].filter((row) => typeof row.reason === 'string' && row.reason !== '')
  if (keptRows.length > 0) {
    children.push({ type: 'list', items: keptRows.slice(0, 5).map((row) => ({ title: row.title, subtitle: clip(row.reason, 70) })) })
  }
  if (status?.error) children.push({ type: 'callout', tone: 'bad', text: clip(status.error, 120) })
  return { type: 'stack', children }
}

/** Where a restore landed and what it wants the user to know. */
function resultView(status, registration, ui = {}) {
  const result = status !== null && typeof status.result === 'object' && status.result !== null ? status.result : {}
  const failed = status?.state === 'failed'
  const warnings = Array.isArray(result.warnings)
    ? result.warnings.filter((line) => typeof line === 'string' && line !== '')
    : []
  const children = []
  if (status) {
    children.push({ type: 'text', tone: 'muted', text: `${taskTitle(status)} · ${taskTime(status)}` })
    if (status.kind === 'rollback') children.push(rollbackCard(status))
    if (privateOnly(status)) children.push({ type: 'callout', tone: 'warn', text: '只在私有目录，卸载 App 会一起丢。' })
  }
  const exported = ['export', 'export-session'].includes(status?.kind) && hasResult(status.state)
  if (exported) {
    children.push({ type: 'callout', tone: statusTone(status), text: status.state === 'partial' ? '备份已生成，部分内容未写入' : '备份已生成' })
    const items = []
    if (Number.isFinite(result.bytes)) items.push(['归档大小', sizeText(result.bytes)])
    if (Number.isFinite(result.sessions)) items.push(['会话', `${result.sessions} 条`])
    // the count alone hides whether a preset made it in; the pick list already
    // labels each entry, so the result says how many of them are presets
    const pluginRows = Array.isArray(result.plugins) ? result.plugins : []
    if (pluginRows.length > 0) {
      const bundles = pluginRows.filter((plugin) => plugin.bundle === true).length
      items.push(['插件与预设', bundles > 0 ? `${pluginRows.length} 个 · 预设/扩展包 ${bundles} 个` : `${pluginRows.length} 个`])
    }
    if (Number.isFinite(result.pluginData?.files) && result.pluginData.files > 0) items.push(['插件数据', `${result.pluginData.files} 个文件`])
    if (Number.isFinite(result.environment?.count)) items.push(['依赖清单', `${result.environment.count} 项`])
    if (items.length) children.push({ type: 'keyValue', items })
  }
  if (status?.error) children.push({ type: 'callout', tone: failed ? 'bad' : 'warn', text: status.error })
  if (status?.failedPhase) children.push({ type: 'text', tone: 'muted', text: `失败阶段：${PHASE_LABEL[status.failedPhase] ?? status.failedPhase}` })
  if (warnings.length) {
    children.push({ type: 'text', tone: 'muted', text: `提示 · ${warnings.length} 条` })
    // 列表行只显示一行，长提示会被省略；换成段落，App 按宽度折行显示全文。
    for (const line of warnings.slice(0, 8)) children.push({ type: 'text', text: `· ${line}` })
    if (warnings.length > 8) children.push({ type: 'text', tone: 'muted', text: `另有 ${warnings.length - 8} 条提示未展开` })
  }
  if (status?.logFile) {
    const path = join(backupLayout(dshHome()).logs, basename(status.logFile))
    children.push({ type: 'list', items: [{ title: '复制日志路径', icon: 'copy', action: { id: 'copyPath', args: { path } } }] })
  }
  const paths = Array.isArray(result.workspacePaths)
    ? result.workspacePaths.filter((path) => typeof path === 'string' && path !== '')
    : []
  const state = status === null ? null : (registration?.get?.(status.id) ?? null)
  if (paths.length > 0) {
    children.push({
      type: 'list',
      items: paths.map((path) => ({
        title: basename(path) === '' ? path : basename(path),
        subtitle: '点按复制路径',
        action: { id: 'copyPath', args: { path } },
      })),
    })
    if (state !== null && REGISTRATION_HINT[state.state] !== undefined) {
      children.push({ type: 'text', tone: 'muted', text: REGISTRATION_HINT[state.state] })
    }
  }
  const sessions = Number(result.restored)
  if (Number.isFinite(sessions) && sessions > 0) {
    children.push({ type: 'text', tone: 'muted', text: `会话恢复 ${sessions} 条（都是新会话）。` })
  }
  const attachmentFiles = result.attachmentFiles
  if (attachmentFiles?.restored > 0) {
    children.push({ type: 'text', tone: 'muted', text: `附件恢复 ${attachmentFiles.restored} 个（${sizeText(attachmentFiles.bytes ?? 0)}）。` })
  }
  if (attachmentFiles?.conflicts > 0) {
    children.push({ type: 'text', tone: 'warn', text: `${attachmentFiles.conflicts} 个附件本机已有不同内容，已保留本机文件。` })
  }
  if (attachmentFiles?.failed > 0) {
    children.push({ type: 'text', tone: 'warn', text: `${attachmentFiles.failed} 个附件未能恢复，详情见恢复报告。` })
  }
  const pluginData = result.report?.pluginData
  if (pluginData?.files > 0) {
    children.push({ type: 'text', tone: 'muted', text: `插件数据 ${pluginData.files} 个文件（${sizeText(pluginData.bytes ?? 0)}）。` })
  }
  const env = result.environment
  if (env?.plan) {
    children.push({ type: 'list', items: [{ title: `依赖缺失 ${env.plan.missing.length} 项`, subtitle: `版本不同 ${env.plan.different.length} 项 · 无法核对 ${env.plan.unknown.length} 项`, action: 'openEnvironmentResult' }] })
    if (env.installation) children.push({ type: 'text', text: `依赖安装 ${env.installation.installed} 项，失败 ${env.installation.failed} 项；详情见依赖清单。` })
  }
  const settingRows = result.settingResults ?? result.report?.settings ?? []
  if (settingRows.length) children.push({ type: 'list', items: settingRows.slice(0, 12).map(row => ({ title: SETTING_LABEL.get(row.key) ?? '设置项', subtitle: row.action === 'restored' ? (row.backupSaved ? '已恢复 · 原副本已保存' : '已恢复 · 原目标不存在') : row.reason ?? row.action })) })
  const skippedSettings = (Array.isArray(result.settingsSkipped) ? result.settingsSkipped : [])
    .filter((row) => !warnings.includes(`${row.label}：${row.reason}`))
  if (skippedSettings.length) children.push({ type: 'list', items: skippedSettings.slice(0, 12).map(row => ({ title: row.label, subtitle: row.reason })) })
  const outcome = result.outcome
  if (outcome !== null && typeof outcome === 'object' && typeof outcome.reason === 'string' && outcome.reason !== '') {
    children.push({ type: 'callout', tone: outcome.state === 'failed' ? 'bad' : 'warn', text: clip(outcome.reason, 140) })
  }
  const stepRows = Array.isArray(result.steps) ? result.steps.filter((row) => row?.requested === true) : []
  if (stepRows.length) {
    children.push({ type: 'text', tone: 'muted', text: '各步骤结果' })
    children.push({ type: 'list', items: stepRows.map((row) => ({ title: row.label, subtitle: clip(stepSubtitle(row), 80) })) })
  }
  const notes = Array.isArray(result.needRestart) ? result.needRestart.filter((line) => typeof line === 'string' && line !== '') : []
  for (const note of notes.slice(0, 4)) children.push({ type: 'text', tone: 'muted', text: clip(note, 90) })
  if (children.length === 0) children.push({ type: 'text', tone: 'muted', text: '这个任务没有落点。' })
  const restoreId = ui.canRollback && typeof result.restoreId === 'string' ? result.restoreId : null
  const rollbackOpen = restoreId !== null && ui.rollbackOpen === restoreId
  if (rollbackOpen) {
    children.push({ type: 'callout', tone: 'warn', text: '只撤销这次恢复写入的会话和设置。恢复后改过或仍在使用的会话保留；附件和已装依赖不卸载。' })
    children.push({ type: 'confirm', id: 'rollbackRestore', confirmLabel: '回滚这次恢复', cancelLabel: '取消' })
  } else if (restoreId !== null && status?.kind === 'restore' && hasResult(status.state)) {
    children.push({ type: 'actions', items: [
      { label: '回滚这次恢复', action: 'armRollback' },
      { label: '返回', action: 'closeResult' },
    ] })
  } else {
    children.push({ type: 'actions', items: [{ label: '返回', action: 'closeResult' }] })
  }
  return { type: 'stack', title: '任务详情', children }
}

/** Paths, counters and the recovery note — nothing that belongs on the first screen. */
function settingsView(home) {
  const layout = backupLayout(home)
  const entries = mergedArchives(layout, persistentArchivesDir())
  const children = [
    {
      type: 'keyValue',
      items: [
        ['备份位置', displayPath(persistentRoot())],
        ['备份数量', `${entries.length} 份`],
        ['插件包', `${displayPath(persistentRoot())}/plugin`],
        ['版本', `v${VERSION}`],
      ],
    },
    { type: 'list', items: [{ title: '恢复说明', subtitle: '重装后怎么装回插件', action: 'openNote' }] },
    { type: 'callout', tone: 'info', text: 'App 设置项（默认模型、权限、网络、界面等）可以用 App 自带的分享配置备份和恢复。' },
    { type: 'text', tone: 'muted', text: '备份：App「全部功能 › 分享配置」，勾选后「下一步 › 存为文件」，存到 下载/DSH-Go。' },
    { type: 'text', tone: 'muted', text: '恢复：用 dsh-go 打开 下载/DSH-Go 里的 .dshgo，先看差异，勾选后应用。' },
    { type: 'actions', items: [{ label: '返回', action: 'closeSettings' }] },
  ]
  return { type: 'stack', title: '设置与说明', children }
}

const NOTICE_HOLD_MS = 12_000
const privateOnly = job => ['export', 'export-session'].includes(job.kind) && job.result?.persistentPath === null
const noticeKey = job => `${job.id}:${job.state}`
const taskTime = job => localTime(job.finishedAt ?? job.updatedAt ?? job.startedAt)
function taskTitle(job) {
  const label = { export: '备份', 'export-session': '导出对话', restore: '恢复', rollback: '回滚' }[job.kind]
  return `${job.label || label || '任务'} · ${STATE_LABEL[job.state] ?? '状态未知'}`
}

function historyView(layout) {
  const items = recentStatuses(layout).map(job => ({
    title: taskTitle(job), subtitle: taskTime(job),
    action: { id: 'openResult', args: { jobId: job.id } },
  }))
  return { type: 'stack', title: '任务记录', children: [
    { type: 'text', tone: 'muted', text: items.length ? '最近 20 条，按开始时间倒序排列' : '暂无任务记录' },
    ...(items.length ? [{ type: 'list', items }] : []),
    { type: 'actions', items: [{ label: '返回', action: 'closeHistory' }] },
  ] }
}

function selectedJob(layout, ui) {
  const latest = displayStatus(layout)
  if (latest?.id === ui.resultId) return latest
  return recentStatuses(layout).find(job => job.id === ui.resultId) ?? null
}

function fullRestoreView(entry, preview) {
  const { counts, settings, environment } = preview
  const parts = []
  for (const [key, label] of Object.entries({ sessions: '会话', attachments: '附件', workspaces: '工作区', plugins: '插件', pluginData: '插件数据' })) {
    if (counts[key]) parts.push(`${label} ${counts[key]}`)
  }
  for (const [group, label] of [['settings', '基础设置'], ['preferences', '个人偏好'], ['engine', '引擎设置']]) {
    if (SETTINGS.some(def => def.group === group && settings.includes(def.key))) parts.push(label)
  }
  if (environment) parts.push(`依赖缺失 ${environment.plan.missing.length} 项`)
  const children = [{ type: 'text', text: parts.join(' · ') || '没有可恢复的内容' }]
  const warnings = []
  if (settings.length) warnings.push('同名设置会覆盖，先留副本')
  if (counts.pluginData) warnings.push('插件数据会替换，请先停服')
  if (counts.plugins || counts.pluginData || environment?.plan.missing.length) warnings.push('补装插件及缺失依赖可能联网执行脚本，仅恢复可信备份')
  if (warnings.length) children.push({ type: 'callout', tone: 'warn', text: warnings.join('。') + '。' })
  if (counts.pluginData) children.push({ type: 'list', items: [{ title: '恢复后启动插件服务', trailing: preview.start ? '已开启' : '关闭', action: 'toggleServices' }] })
  if (parts.length) children.push({ type: 'confirm', id: 'restoreNow', confirmLabel: '确认恢复', cancelLabel: '取消' })
  else children.push({ type: 'actions', items: [{ label: '返回', action: 'cancelSelection' }] })
  if (environment) children.push({ type: 'list', items: [{ title: '查看依赖明细', action: 'fullDependencies' }] })
  return { type: 'stack', title: `恢复预览 · ${archiveTitle(entry)}`, children }
}

function buildView(home, selected, deleteArmed = false, showNote = false, picking = null, pickedSession = null, settingsArmed = false, pluginsOpen = null, pluginArmed = null, ui = {}, notice = null) {
  if (showNote) return noteView()
  if (pluginsOpen !== null) return pluginView(home, pluginsOpen, pluginArmed)
  if (ui.workspaceOpen !== null && ui.workspaceOpen !== undefined) return workspaceView(home, ui.workspaceOpen, ui)
  if (ui.rangeOpen === true) return scopeView(ui)
  if (ui.settingsOpen === true) return settingsView(home)
  if (ui.environmentOpen) return environmentView(ui)
  if (ui.resultOpen) {
    const jobs = backupLayout(home)
    const job = selectedJob(jobs, ui)
    return resultView(job, ui.registration, { ...ui, canRollback: job && job.id === latestStatus(jobs)?.id })
  }
  if (ui.historyOpen) return historyView(backupLayout(home))
  if (picking !== null) return pickerView(picking, pickedSession, archiveSessions(picking))
  if (selected && ui.fullPreview?.file === selected.file) return fullRestoreView(selected, ui.fullPreview)
  const layout = backupLayout(home)
  const status = displayStatus(layout)
  const entries = mergedArchives(layout, persistentArchivesDir()).slice(0, ARCHIVE_LIMIT)
  const children = []

  if (status && (!isTerminal(status.state) || notice?.id === status.id ||
      ((status.state !== 'done' || privateOnly(status)) && ui.dismissedNotice !== noticeKey(status)))) {
    const active = status.state === 'running' || status.state === 'queued'
    if (active) {
      children.push({ type: 'callout', tone: statusTone(status), text: statusText(status) })
    } else if (notice?.id === status.id || !['restore', 'rollback'].includes(status.kind)) {
      children.push({ type: 'callout', tone: statusTone(status), text: statusText(status) })
    }
    if ((isTerminal(status.state) && status.kind !== 'restore') || status.state === 'queued') children.push({
      type: 'list', items: [{ title: '查看任务详情', subtitle: taskTime(status), action: 'openResult' }],
    })
    if (status.kind === 'restore' && isTerminal(status.state)) {
      children.push(restoreCard(status, ui.registration))
    }
    if (status.kind === 'rollback' && isTerminal(status.state)) {
      children.push(rollbackCard(status))
    }
    // R5: a private-only archive is never a safe backup, and one line is enough
    if (privateOnly(status)) {
      children.push({ type: 'callout', tone: 'warn', text: '这次只在私有目录：卸载 App 会一起丢。' })
    }
    if (isTerminal(status.state) && (status.state !== 'done' || privateOnly(status))) {
      children.push({ type: 'list', items: [{ title: '关闭提醒', subtitle: `${taskTime(status)} · 仍可在任务记录查看`,
        action: { id: 'dismissNotice', args: { key: noticeKey(status) } } }] })
    }
  }

  if (!selected && entries.length > 0) {
    children.push({
      type: 'list',
      items: entries.map((entry) => ({
        title: archiveTitle(entry),
        subtitle: archiveSummary(entry),
        trailing: archiveKind(entry),
        tone: selected !== null && selected.file === entry.file ? 'info' : undefined,
        action: { id: 'pick', args: { file: String(entry.file) } },
      })),
    })
  } else if (!selected) {
    children.push({ type: 'text', tone: 'muted', text: '还没有备份。' })
  }

  if (selected !== null) {
    if (status?.state === 'running' || status?.state === 'queued') return { type: 'stack', children }
    const notices = children.splice(0)
    children.push({ type: 'list', items: [{ title: archiveTitle(selected), subtitle: archiveSummary(selected), trailing: archiveKind(selected), tone: 'info' }] })
    children.push({ type: 'actions', items: [
      { label: '全部恢复', action: 'previewAll', style: 'primary', icon: 'download' },
      { label: '取消', action: 'cancelSelection' },
    ] })
    children.push(...notices)
    children.push({ type: 'list', items: [{ title: '按需恢复', icon: ui.expanded ? 'collapse' : 'expand', action: 'toggleDetails' }] })
    const rows = restoreRows(home, selected, settingsArmed, deleteArmed)
    const deletion = rows.pop()
    if (ui.expanded) {
      if (settingsArmed) {
        const wanted = settingsArmed === 'engine' ? ENGINE_SETTINGS : settingsArmed === 'preferences' ? PREFERENCE_SETTINGS : LOW_RISK_SETTINGS
        const labels = wanted.filter(key => archiveSettingKeys(selected).includes(key)).map(key => SETTING_LABEL.get(key))
        if (settingsArmed === 'engine') children.push({ type: 'text', tone: 'muted', text: '不会恢复认证信息或自动重启。' })
        children.push({ type: 'callout', tone: 'warn', text: `将覆盖：${labels.join('、')}。已有文件先保存原副本，可从恢复记录回滚。` })
      }
      const summary = archiveSidecarSummary(selected)
      if (summary?.pluginData?.length) rows.push({ title: '恢复插件数据', subtitle: ui.pluginDataArmed ? '再点一次：补装依赖并启动服务' : `${summary.pluginData.length} 个插件`, action: 'restorePluginData' })
      if (summary?.environment) rows.push({ title: '检查依赖清单', action: 'openEnvironment' })
      children.push(rows.length ? { type: 'list', items: rows } : { type: 'text', text: '这份备份没有可单独恢复的项目。' })
    }
    children.push({ type: 'list', items: [{ ...deletion, icon: 'delete', subtitle: deleteArmed ? deletion.subtitle : undefined }] })
    return { type: 'stack', children }
  }

  children.push({
    type: 'actions',
    items: [
      { label: '立即备份', action: 'backupNow', style: 'primary' },
      { label: '刷新', action: 'refresh' },
    ],
  })
  children.push({
    type: 'list',
    items: [{ title: '任务记录', icon: 'history', action: 'openHistory' },
      { title: '设置与说明', subtitle: `v${VERSION} · ${entries.length} 份备份`, action: 'openSettings' }],
  })

  return { type: 'stack', title: '备份与恢复', children }
}

/**
 * Pre-write a "queued" status and hand its id to the CLI, so the panel never
 * shows a stale task while the child process is still starting up.
 */
function startJob(home, { kind, label, args }) {
  const layout = backupLayout(home)
  const id = `${timestamp()}-${kind}-${Math.random().toString(36).slice(2, 6)}`
  const now = isoNow()
  const dir = join(layout.jobs, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'status.json'), JSON.stringify({
    id,
    kind,
    label,
    state: 'queued',
    phase: 'queued',
    progress: 0,
    startedAt: now,
    updatedAt: now,
    pid: null,
    launch: 'pending',
    result: null,
    error: null,
  }, null, 2))
  try {
    const pid = startCli(home, [...args, '--job', id], id)
    return { id, pid }
  } catch (error) {
    writeStatus(layout, id, { state: 'failed', phase: 'startup', failedPhase: 'startup', launch: 'failed', error: `任务没有启动：${errorSummary(error.message)}`, finishedAt: isoNow() })
    throw error
  }
}

// Preview in a bounded CLI child so package-manager probes never block the bridge.
function dependencyPreview(home, file, signal, full = false) {
  return new Promise((resolve, reject) => {
    const flags = full ? ['--preview-all'] : ['--with', 'environment', '--dry-run']
    const child = spawn(process.execPath, [join(ROOT, 'bin', 'dshgo-backup.mjs'), 'restore', file, ...flags, '--json', '--dsh-home', home], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], signal })
    let text = '', bytes = 0
    const timer = setTimeout(() => { child.kill(); reject(new Error('预览超时，请重试')) }, 60_000)
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) { child.kill(); reject(new Error('依赖清单过大')) } else text += chunk })
    child.stderr.resume()
    child.on('error', () => { clearTimeout(timer); reject(new Error('无法启动依赖检查')) })
    child.on('close', code => {
      clearTimeout(timer)
      try { const result = JSON.parse(text); if (code !== 0 || !result.ok) throw new Error(); resolve(result.result) }
      catch { reject(new Error('无法读取依赖清单；请检查归档与任务日志')) }
    })
  })
}
function environmentView(ui) {
  const preview = ui.environmentOpen
  const env = preview.environment
  const plan = env.plan
  const rows = [
    ...plan.missing.map(row => ({ ...row, detail: '缺失 · 可安装' })),
    ...plan.different.map(row => ({ ...row, detail: `已装 ${row.currentVersion} · 保留` })),
    ...plan.unknown.map(row => ({ ...row, detail: '无法核对 · 跳过' })),
    ...plan.skipped.map(row => ({ ...row, detail: row.reason === 'base-package' ? '基础包 · 跳过' : '缺少固定版本 · 跳过' })),
  ]
  const results = new Map((env.installation?.results ?? []).map(row => [`${row.manager}:${row.name}`, row]))
  const installStatus = (key, fallback) => {
    const row = results.get(key)
    if (row === undefined) return fallback
    if (row.status === 'installed') return '已安装'
    if (row.status === 'dry-run') return '仅预览'
    if (row.status === 'failed') return row.detail ? `安装失败：${row.detail}` : '安装失败'
    return fallback
  }
  const aptIndex = env.installation?.aptIndex
  const page = ui.environmentPage ?? 0
  const children = [
    { type: 'text', text: `缺失 ${plan.missing.length} 项 · 版本不同 ${plan.different.length} 项 · 无法核对 ${plan.unknown.length} 项` },
    { type: 'text', tone: 'muted', text: '只安装缺失项。已装版本保持不变；apt 索引缺失或过期时会先更新一次索引再重试。安装会联网，可能执行包的安装脚本；成功安装的依赖不会随回滚卸载。' },
    ...(aptIndex?.attempted ? [{ type: 'text', tone: aptIndex.updated ? 'muted' : 'warn', text: aptIndex.updated ? '已更新 apt 索引，并重试了找不到的包。' : 'apt 索引更新失败，仍按原索引安装；可检查网络后重试。' }] : []),
    { type: 'list', items: rows.slice(page * 30, page * 30 + 30).map(row => ({ title: row.name, subtitle: `${row.manager} · ${row.version ?? '无固定版本'} · ${installStatus(`${row.manager}:${row.name}`, row.detail)}` })) },
    { type: 'text', tone: 'muted', text: `已安装且版本一致 ${plan.installed.length} 项。${Object.entries(plan.probes).filter(([, p]) => !p.ok).map(([key]) => `${key} 探测失败，相关项目未安装。`).join('')}${Object.entries(plan.probes).filter(([, p]) => p.skipped > 0).map(([key, p]) => `${key} 跳过 ${p.skipped} 个不能自动迁移的来源条目。`).join('')}` },
  ]
  const paging = []
  if (page > 0) paging.push({ label: '上一页', action: 'previousEnvironment' })
  if ((page + 1) * 30 < rows.length) paging.push({ label: '下一页', action: 'nextEnvironment' })
  if (paging.length) children.push({ type: 'actions', items: paging })
  if (preview.file && plan.missing.length > 0) children.push({ type: 'confirm', id: 'installDependencies', confirmLabel: '确认安装缺失项', cancelLabel: '取消' })
  children.push({ type: 'actions', items: [{ label: '返回', action: 'closeEnvironment' }] })
  return { type: 'stack', title: '依赖清单', children }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const home = dshHome()
    const layout = backupLayout(home)
    let selected = null
    let deleteArmed = false
    let settingsArmed = false
    let showNote = false
    let picking = null
    let pickedSession = null
    let pluginsOpen = null
    let pluginArmed = null
    // Everything the new scope/workspace views need; kept in one object so the
    // older view arguments stay as they were.
    const savedPrefs = readPanelPrefs(layout.panel)
    const ui = {
      rangeOpen: false,
      rangeScope: null,
      backupRange: savedPrefs.backupRange ?? [...DEFAULT_SCOPE],
      includeArchived: savedPrefs.includeArchived === true,
      workspaceOpen: null,
      wsInPlace: false,
      wsOverwrite: false,
      wsArmed: false,
      // Restored directories are added through the host's own registry service,
      // the same call the app's "add workspace" makes; the sidebar updates live.
      settingsOpen: false,
      resultOpen: false,
      dismissedNotice: savedPrefs.dismissedNotice,
      autoRegister: savedPrefs.autoRegisterWorkspaces !== false,
      registration: new Map(Object.entries(savedPrefs.restoreRegistrations ?? {}).map(([id, state]) => [id, { state }])),
    }

    const saveScope = () => writePanelPrefs(layout.panel, {
      backupRange: ui.backupRange, includeArchived: ui.includeArchived,
    })
    const refreshPanel = () => {
      try { ctx.dshGo.refresh('backup', {}) } catch { /* older bridge without refresh */ }
    }
    /**
     * The range view shows four sizes, and walking every session and workspace
     * takes 0.2-2.5 s on this phone (a cold walk right after a 72 MB export
     * measured 2.4 s). The bridge aborts an invoke after 3 s, which the App shows
     * as "连不上插件" until the user retries. So the walk runs on a worker thread,
     * the result is cached, and the view opens at once with "统计中".
     */
    let scopeCache = null
    let scopeAt = 0
    let scopeWorker = null
    let scopeSynced = false
    const scopeFresh = () => scopeCache !== null && Date.now() - scopeAt < SCOPE_TTL_MS
    const applyScope = (value) => {
      if (value === null || typeof value !== 'object') return false
      scopeCache = value
      scopeAt = Date.now()
      ui.rangeScope = value
      return true
    }
    /** Last resort when a worker cannot start: late numbers beat a dead panel. */
    const syncMeasure = () => {
      if (scopeSynced) return
      scopeSynced = true
      const timer = setTimeout(() => {
        let value = null
        try { value = measureScope(home) } catch { /* keep 统计中 */ }
        if (applyScope(value) && ui.rangeOpen === true) refreshPanel()
      }, 0)
      if (typeof timer.unref === 'function') timer.unref()
    }
    const measureScopeLater = () => {
      if (scopeWorker !== null) return
      let worker = null
      try {
        worker = new Worker(new URL('./scope-worker.mjs', import.meta.url), { workerData: { home } })
      } catch { worker = null }
      if (worker === null) { syncMeasure(); return }
      scopeWorker = worker
      let settled = false
      const settle = (value) => {
        if (settled) return
        settled = true
        scopeWorker = null
        try { void worker.terminate() } catch { /* already gone */ }
        if (applyScope(value)) {
          if (ui.rangeOpen === true) refreshPanel()
        } else {
          syncMeasure()
        }
      }
      worker.once('message', (value) => settle(value))
      worker.once('error', () => settle(null))
      worker.once('exit', () => settle(null))
      if (typeof worker.unref === 'function') worker.unref()
    }
    const registryService = () => {
      try { return typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined } catch { return undefined }
    }
    /** Remember the outcome so a reopened panel never re-adds an old restore. */
    const rememberRestore = (id, entry) => {
      ui.registration.set(id, entry)
      const kept = [...ui.registration.entries()].slice(-RESTORE_MEMORY)
      ui.registration = new Map(kept)
      writePanelPrefs(layout.panel, {
        restoreRegistrations: Object.fromEntries(kept.map(([key, value]) => [key, value.state])),
      })
    }
    /**
     * Add every directory a finished restore wrote to the host workspace list.
     * `create` is idempotent (an already registered path comes back unchanged),
     * so a repeated restore or a second refresh cannot duplicate a row.
     */
    const registerRestored = async (status) => {
      const result = status !== null && typeof status.result === 'object' && status.result !== null ? status.result : null
      const paths = Array.isArray(result?.workspacePaths)
        ? result.workspacePaths.filter((path) => typeof path === 'string' && path !== '')
        : []
      if (status === null || paths.length === 0 || ui.registration.has(status.id)) return
      if (ui.autoRegister === false) {
        rememberRestore(status.id, { state: 'off', paths })
        return
      }
      ui.registration.set(status.id, { state: 'pending', paths })
      const registry = registryService()
      if (registry === undefined || typeof registry.create !== 'function') {
        rememberRestore(status.id, { state: 'unavailable', paths })
        refreshPanel()
        return
      }
      const failed = []
      const missing = []
      let added = 0
      for (const path of paths) {
        if (!existsSync(path)) {
          missing.push(path)
          continue
        }
        try {
          await registry.create(path)
          added += 1
        } catch (error) {
          failed.push({ path, message: String(error?.message ?? error) })
        }
      }
      const state = failed.length === 0 && missing.length === 0
        ? 'added'
        : added > 0 ? 'partial' : (failed.length > 0 ? 'failed' : 'gone')
      rememberRestore(status.id, { state, paths, failed, missing })
      refreshPanel()
    }
    /**
     * Poll a job this panel started. On a terminal state the panel is refreshed
     * so the completion line appears once, and a finished restore registers the
     * directories it wrote.
     */
    let observedJob = null
    const watchJob = (jobId) => {
      observedJob = jobId
      if (typeof setInterval !== 'function') return
      let ticks = 0
      const timer = setInterval(() => {
        ticks += 1
        let status = null
        try { status = displayStatus(layout) } catch { /* ignore a broken status file */ }
        const mine = status !== null && status.id === jobId
        if (mine && isTerminal(status.state)) {
          clearInterval(timer)
          if (status.kind === 'restore' && hasResult(status.state)) void registerRestored(status)
          // a finished job changes the sizes the range view reports
          scopeAt = 0
          measureScopeLater()
          refreshPanel()
          return
        }
        if (mine && ticks % 2 === 0) refreshPanel()
        if (ticks >= 400 || (status && !mine)) clearInterval(timer)
      }, 1500)
      if (typeof timer.unref === 'function') timer.unref()
    }

    ctx.dshGo.panel('backup', {
      view: () => {
        let latest = null
        try {
          latest = displayStatus(layout)
          if (latest !== null && latest.kind === 'restore' && hasResult(latest.state)) {
            void registerRestored(latest)
          }
        } catch { /* a broken status file must never hide the panel */ }
        let notice = null
        if (latest && !isTerminal(latest.state)) observedJob = latest.id
        else {
          if (latest && observedJob === latest.id && latest.state === 'done' && !privateOnly(latest)) {
            notice = latest
            setTimeout(refreshPanel, NOTICE_HOLD_MS).unref?.()
          }
          observedJob = null
        }
        try {
          return buildView(home, selected, deleteArmed, showNote, picking, pickedSession, settingsArmed, pluginsOpen, pluginArmed, ui, notice)
        } catch (error) {
          // a half-written sidecar or a new archive shape must not turn the whole
          // panel into the app's "连不上插件" screen
          try { ctx.logger?.warn?.('dshgo-backup: panel view failed', error) } catch { /* ignore */ }
          return {
            type: 'stack',
            title: '备份与恢复',
            children: [
              { type: 'callout', tone: 'warn', text: '这一屏没读出来，点刷新再试。' },
              { type: 'actions', items: [{ label: '刷新', action: 'refresh', style: 'primary' }] },
            ],
          }
        }
      },
      data: (scope, emit) => {
        try {
          const index = loadIndex(layout)
          if (index.archives.length === 0 && existsSync(layout.archives)) {
            try { rebuildIndex(layout) } catch { /* keep empty state */ }
          }
        } catch { /* index rebuild is best effort */ }
        let picked = null
        try {
          picked = pickedSession === null ? null : archiveSessions(picking).find((item) => item.originalId === pickedSession)
        } catch { picked = null }
        emit({
          selectedLabel: selected ? `已选择：${archiveTitle(selected)} · ${archiveSummary(selected)}` : '未选择备份',
          pickedLabel: picking === null
            ? ''
            : (picked ? `将恢复：${sessionLabel(picked).title}` : '未选择会话'),
        })
        return () => { observedJob = null }
      },
      actions: {
        openEnvironment: () => {
          if (!selected) return { toast: '请先选择一份备份' }
          const file = selected.file
          return { pending: { label: '正在检查依赖', timeoutMs: 60_000 }, result: async signal => {
            try {
              const preview = await dependencyPreview(home, file, signal)
              ui.environmentOpen = { ...preview, file }; ui.environmentPage = 0
              refreshPanel()
              return { toast: '依赖检查完成' }
            } catch (error) { return { toast: error.message } }
          } }
        },
        openEnvironmentResult: () => {
          const env = selectedJob(layout, ui)?.result?.environment
          if (!env?.plan) return { toast: '没有依赖报告' }
          ui.environmentOpen = { environment: env }; ui.environmentPage = 0
          return { refresh: true }
        },
        closeEnvironment: () => { ui.environmentOpen = null; return { refresh: true } },
        nextEnvironment: () => { ui.environmentPage = (ui.environmentPage ?? 0) + 1; return { refresh: true } },
        previousEnvironment: () => { ui.environmentPage = Math.max(0, (ui.environmentPage ?? 0) - 1); return { refresh: true } },
        installDependencies: (scope, event) => {
          if (event?.value?.confirmed !== true) return { toast: '已取消' }
          const preview = ui.environmentOpen
          if (!preview?.file || !preview.environment?.token || !preview.archiveSha256) return { toast: '请重新检查依赖清单' }
          try {
          const job = startJob(home, { kind: 'restore', label: '安装缺失依赖', args: ['restore', preview.file, '--with', 'environment', '--install-deps', '--recover-shared', '--deps-plan', preview.environment.token, '--archive-sha256', preview.archiveSha256] })
          ui.environmentOpen = null; ui.resultOpen = false
          watchJob(job.id)
          return { toast: '已开始安装缺失依赖', refresh: true }
          } catch { return { toast: '无法启动安装，请查看任务详情' } }
        },
        openSettings: () => {
          ui.settingsOpen = true
          return { refresh: true }
        },
        closeSettings: () => {
          ui.settingsOpen = false
          return { refresh: true }
        },
        dismissNotice: (_, event) => {
          const job = displayStatus(layout)
          if (!job || !isTerminal(job.state) || event?.value?.key !== noticeKey(job)) return { refresh: true }
          if (!writePanelPrefs(layout.panel, { dismissedNotice: noticeKey(job) })) return { toast: '未能保存，请重试' }
          ui.dismissedNotice = noticeKey(job)
          return { refresh: true }
        },
        openHistory: () => { ui.historyOpen = true; return { refresh: true } },
        closeHistory: () => { ui.historyOpen = false; return { refresh: true } },
        openResult: (_, event) => {
          ui.resultId = event?.value?.jobId ?? latestStatus(layout)?.id
          ui.rollbackOpen = null
          ui.resultOpen = true
          return { refresh: true }
        },
        closeResult: () => {
          ui.resultOpen = false
          ui.rollbackOpen = null
          return { refresh: true }
        },
        armRollback: () => {
          const latest = displayStatus(layout)
          if (!ui.resultOpen || !latest || latest.id !== ui.resultId || !hasResult(latest.state)) return { toast: '只能回滚最近一次恢复任务' }
          const restoreId = latest?.kind === 'restore' ? latest.result?.restoreId : null
          if (typeof restoreId !== 'string' || restoreId === '') return { toast: '这次恢复没有可回滚的记录' }
          ui.rollbackOpen = restoreId
          return { refresh: true }
        },
        cancelRollback: () => {
          ui.rollbackOpen = null
          return { toast: '已取消', refresh: true }
        },
        rollbackRestore: (scope, event) => {
          const restoreId = ui.rollbackOpen
          if (event?.value?.confirmed !== true) {
            ui.rollbackOpen = null
            return { toast: '已取消', refresh: true }
          }
          if (typeof restoreId !== 'string' || restoreId === '') return { toast: '请重新打开恢复结果' }
          const current = latestStatus(layout)
          if (!ui.resultOpen || current?.id !== ui.resultId || current?.result?.restoreId !== restoreId) {
            ui.rollbackOpen = null
            return { toast: '任务已变化，请重新确认', refresh: true }
          }
          try {
            const job = startJob(home, { kind: 'rollback', label: '回滚恢复', args: ['rollback', restoreId] })
            ui.historyOpen = false
            ui.resultOpen = false
            ui.rollbackOpen = null
            watchJob(job.id)
            return { toast: '已开始回滚', refresh: true }
          } catch (error) {
            return { toast: `无法开始回滚：${String(error.message).slice(0, 24)}` }
          }
        },
        openNote: () => {
          showNote = true
          return { refresh: true }
        },
        closeNote: () => {
          showNote = false
          return { refresh: true }
        },
        toggleAutoRegister: () => {
          ui.autoRegister = ui.autoRegister === false
          writePanelPrefs(layout.panel, { autoRegisterWorkspaces: ui.autoRegister })
          return { refresh: true, toast: ui.autoRegister ? '恢复后会自动加入工作区列表' : '已关闭自动加入' }
        },
        copyPath: (scope, event) => {
          const path = event?.value?.path
          if (typeof path !== 'string' || path === '') return { toast: '没有可复制的路径' }
          return { copy: path, toast: '路径已复制' }
        },
        openPicker: () => {
          if (selected === null) return { toast: '请先选择一个备份' }
          picking = selected
          pickedSession = null
          return { refresh: true, patch: { pickedLabel: '未选择会话' } }
        },
        closePicker: () => {
          picking = null
          pickedSession = null
          return { refresh: true, patch: { pickedLabel: '' } }
        },
        pickSession: (scope, event) => {
          const sessions = archiveSessions(picking)
          const wanted = event?.value?.id
          const position = Number(event?.value?.index)
          const item = typeof wanted === 'string' && wanted !== ''
            ? sessions.find((session) => String(session.originalId) === wanted)
            : (Number.isInteger(position) ? orderedSessions(sessions)[position] : undefined)
          if (!item) return { toast: '这个会话不在清单里' }
          pickedSession = item.originalId
          return { refresh: true, patch: { pickedLabel: `将恢复：${sessionLabel(item).title}` } }
        },
        restoreOne: (scope, event) => {
          if (event?.value?.confirmed !== true) {
            pickedSession = null
            return { toast: '已取消', refresh: true, patch: { pickedLabel: '未选择会话' } }
          }
          if (picking === null || pickedSession === null) return { toast: '请先选择一个会话' }
          const file = picking.file
          const sessionId = pickedSession
          picking = null
          pickedSession = null
          try {
            // --recover-shared: the CLI only reads the private dir; a tapped
            // restore is the explicit confirmation to bring the shared copy in
            const job = startJob(home, { kind: 'restore', label: '恢复单个会话', args: ['restore', file, '--session', sessionId, '--recover-shared'] })
            watchJob(job.id)
            return { toast: '已开始恢复这个会话', refresh: true, patch: { pickedLabel: '' } }
          } catch (error) {
            return { toast: `无法开始恢复：${String(error.message).slice(0, 24)}` }
          }
        },
        restoreSettings: (scope, event) => {
          if (selected === null) return { toast: '请先选择一个备份' }
          const which = ['engine', 'preferences'].includes(event?.value?.scope) ? event.value.scope : 'low'
          const wanted = which === 'engine' ? ENGINE_SETTINGS : which === 'preferences' ? PREFERENCE_SETTINGS : LOW_RISK_SETTINGS
          const available = wanted.filter((key) => archiveSettingKeys(selected).includes(key))
          if (available.length === 0) return { toast: '这份备份里没有这类设置' }
          if (settingsArmed !== which) {
            settingsArmed = which
            return { refresh: true, toast: which === 'engine' ? '再点一次确认恢复引擎设置' : '再点一次确认恢复设置' }
          }
          settingsArmed = false
          const args = ['restore', selected.file, '--settings-only', '--settings', available.join(','), '--recover-shared']
          if (which === 'engine') args.push('--allow-engine')
          try {
            const job = startJob(home, { kind: 'restore', label: which === 'engine' ? '恢复引擎设置' : '恢复设置', args })
            watchJob(job.id)
            return {
              toast: which === 'engine' ? '已开始恢复引擎设置，需重启引擎' : '已开始恢复设置',
              refresh: true,
            }
          } catch (error) {
            return { toast: `无法开始恢复：${String(error.message).slice(0, 24)}` }
          }
        },
        openPlugins: () => {
          if (selected === null) return { toast: '请先选择一个备份' }
          if (archivePlugins(selected).length === 0) return { toast: '这份备份里没有插件' }
          pluginsOpen = selected
          pluginArmed = null
          return { refresh: true }
        },
        closePlugins: () => {
          pluginsOpen = null
          pluginArmed = null
          return { refresh: true }
        },
        installPlugin: (scope, event) => {
          if (pluginsOpen === null) return { toast: '请先选择一个备份' }
          const name = event?.value?.name
          const plugin = pluginRowsFor(home, pluginsOpen).find((item) => item.name === name)
          if (plugin === undefined) return { toast: '这个插件不在清单里' }
          if (plugin.restorable === false) return { toast: '这个插件在备份里不完整，无法装回' }
          // a second install of a same-name package silently relinks it (S2), so the
          // conflict is refused here instead of surprising the user afterwards
          if (plugin.conflict !== null) return { toast: '已存在同名插件；要覆盖请用命令行加 --force' }
          if (pluginArmed !== name) {
            pluginArmed = name
            return { toast: '再点一次确认装回', refresh: true }
          }
          pluginArmed = null
          const file = pluginsOpen.file
          try {
            // --recover-shared: the CLI only reads the private dir (0.1.17), and a
            // tapped install is the explicit confirmation to bring the shared copy in
            const job = startJob(home, {
              kind: 'restore',
              label: `装回插件 ${String(name).slice(0, 16)}`,
              args: ['restore', file, '--plugins', String(name), '--session', 'none', '--settings', 'none', '--recover-shared'],
            })
            watchJob(job.id)
            return { toast: '已开始装回，需重启引擎生效', refresh: true }
          } catch (error) {
            return { toast: `无法开始：${String(error.message).slice(0, 20)}` }
          }
        },
        pick: (scope, event) => {
          const entries = mergedArchives(layout, persistentArchivesDir())
          const wanted = event?.value?.file
          const position = Number(event?.value?.index)
          const entry = typeof wanted === 'string' && wanted !== ''
            ? entries.find((candidate) => String(candidate.file) === wanted)
            : (Number.isInteger(position) ? entries[position] : undefined)
          if (!entry) return { toast: '这份备份已不在列表里，点刷新重试' }
          selected = entry
          ui.fullPreview = null
          ui.expanded = false
          deleteArmed = false
          settingsArmed = false
          pluginsOpen = null
          pluginArmed = null
          ui.pluginDataArmed = false
          const label = `已选择：${archiveTitle(entry)} · ${archiveSummary(entry)}`
          return { patch: { selectedLabel: label }, toast: `已选择 ${archiveTitle(entry)}`, refresh: true }
        },
        backupNow: () => {
          ui.rangeOpen = true
          // cached numbers when fresh; otherwise the view says 统计中 and fills in
          ui.rangeScope = scopeFresh() ? scopeCache : null
          if (!scopeFresh()) measureScopeLater()
          return { refresh: true }
        },
        backupEnvironment: (scope, event) => {
          let kinds
          try { kinds = backupKindsFromEvent(event) } catch { return { toast: '不支持的选择' } }
          if (!kinds || kinds.some(kind => kind !== 'environment')) return { toast: '没有读到选择，保持原样' }
          ui.backupRange = [...ui.backupRange.filter(kind => kind !== 'environment'), ...kinds]
          saveScope()
          return { refresh: true }
        },
        backupRange: (scope, event) => {
          let kinds
          try { kinds = backupKindsFromEvent(event) } catch (error) {
            return { toast: String(error.message).slice(0, 40) }
          }
          // a shape we cannot read keeps the old choice: clearing it would let a
          // malformed invoke silently change what the next backup contains
          if (kinds === null) return { toast: '没有读到选择，保持原样' }
          if (ui.backupRange.includes('environment')) kinds.push('environment')
          // A deselected parent clears dependent choices; selecting a dependent alone is rejected.
          if (!kinds.includes('sessions') && kinds.includes('attachments') && !ui.backupRange.includes('sessions')) {
            return { toast: '附件需要先勾选会话' }
          }
          if (!kinds.includes('plugins') && kinds.includes('plugin-data') && !ui.backupRange.includes('plugins')) {
            return { toast: '插件数据需要先勾选插件' }
          }
          const next = normalizeScope({ kinds, includeArchived: ui.includeArchived }, { strict: false })
          if (next.kinds.length > 0) validateScope(next)
          ui.backupRange = next.kinds
          ui.includeArchived = next.includeArchived
          saveScope()
          return { refresh: true }
        },
        applyPreset: (scope, event) => {
          const preset = event?.value?.preset
          if (!Object.hasOwn(PRESETS, preset ?? '')) return { toast: '不支持这个预设' }
          ui.backupRange = [...PRESETS[preset]]
          // Presets never change the independent archived-session switch.
          saveScope()
          return { refresh: true }
        },
        toggleIncludeArchived: () => {
          if (!ui.backupRange.includes('sessions')) return { toast: '含已归档需要先勾选会话' }
          ui.includeArchived = !ui.includeArchived
          saveScope()
          return { refresh: true }
        },
        startBackup: () => {
          const kinds = ui.backupRange ?? DEFAULT_SCOPE
          try {
            validateScope({ kinds, includeArchived: ui.includeArchived })
            if (pendingScopeKinds(kinds).length > 0) return { toast: '请先取消待接入项目再开始' }
            const args = ['export', '--with', kinds.join(',')]
            if (ui.includeArchived) args.push('--include-archived')
            const job = startJob(home, { kind: 'export', label: `备份 ${kinds.length} 类`, args })
            watchJob(job.id)
          } catch (error) {
            return { toast: `无法开始备份：${String(error.message).slice(0, 24)}` }
          }
          ui.rangeOpen = false
          return { toast: '备份已开始', refresh: true }
        },
        closeRange: () => {
          ui.rangeOpen = false
          return { refresh: true }
        },
        openWorkspaces: () => {
          if (selected === null) return { toast: '请先选择一个备份' }
          if (archiveWorkspaces(selected).length === 0) return { toast: '这份备份里没有工作区' }
          ui.workspaceOpen = selected
          ui.wsInPlace = false
          ui.wsOverwrite = false
          ui.wsArmed = false
          return { refresh: true }
        },
        closeWorkspaces: () => {
          ui.workspaceOpen = null
          ui.wsInPlace = false
          ui.wsOverwrite = false
          ui.wsArmed = false
          return { refresh: true }
        },
        toggleInPlace: () => {
          ui.wsInPlace = !ui.wsInPlace
          ui.wsOverwrite = false
          ui.wsArmed = false
          return { refresh: true }
        },
        toggleOverwrite: () => {
          // overwrite renames the old directory aside: it never happens on one tap
          if (!ui.wsOverwrite) {
            if (!ui.wsArmed) {
              ui.wsArmed = true
              return { refresh: true, toast: '再点一次开启覆盖' }
            }
            ui.wsArmed = false
            ui.wsOverwrite = true
            ui.wsInPlace = false
            return { refresh: true, toast: '覆盖已开启，旧目录会改名保留' }
          }
          ui.wsOverwrite = false
          return { refresh: true }
        },
        restoreWorkspaces: (scope, event) => {
          if (event?.value?.confirmed !== true) {
            ui.workspaceOpen = null
            ui.wsInPlace = false
            ui.wsOverwrite = false
            ui.wsArmed = false
            return { toast: '已取消', refresh: true }
          }
          if (ui.workspaceOpen === null) return { toast: '请先选择一个备份' }
          const file = ui.workspaceOpen.file
          const args = ['restore', file, '--workspace', 'all', '--session', 'none', '--settings', 'none', '--recover-shared']
          if (ui.wsInPlace) args.push('--workspace-in-place')
          if (ui.wsOverwrite) args.push('--workspace-overwrite')
          try {
            const job = startJob(home, { kind: 'restore', label: '恢复工作区', args })
            watchJob(job.id)
          } catch (error) {
            return { toast: `无法开始恢复：${String(error.message).slice(0, 24)}` }
          }
          ui.workspaceOpen = null
          ui.wsInPlace = false
          ui.wsOverwrite = false
          ui.wsArmed = false
          return { toast: '已开始恢复工作区', refresh: true }
        },
        toggleDetails: () => {
          ui.expanded = !ui.expanded
          settingsArmed = deleteArmed = ui.pluginDataArmed = false
          return { refresh: true }
        },
        cancelSelection: () => {
          selected = ui.fullPreview = null
          settingsArmed = deleteArmed = ui.pluginDataArmed = false
          return { refresh: true, patch: { selectedLabel: '未选择备份' } }
        },
        previewAll: () => {
          if (!selected) return { toast: '请先选择备份' }
          const entry = selected
          ui.fullPreview = null
          settingsArmed = deleteArmed = ui.pluginDataArmed = false
          return { pending: { label: '正在校验备份', timeoutMs: 60_000 }, result: async signal => {
            try {
              const plan = await dependencyPreview(home, entry.file, signal, true)
              if (signal.aborted || selected !== entry || ui.fullPreview) return { toast: '预览已取消' }
              ui.fullPreview = { ...plan, file: entry.file, start: false }
              refreshPanel()
              return { toast: '请核对恢复范围' }
            } catch { return { toast: '无法预览，请检查备份完整性和剩余空间' } }
          } }
        },
        toggleServices: () => {
          const plan = ui.fullPreview
          if (plan?.counts.pluginData) plan.start = !plan.start
          return { refresh: true }
        },
        fullDependencies: () => {
          if (ui.fullPreview?.environment) {
            ui.environmentOpen = { environment: ui.fullPreview.environment }
            ui.environmentPage = 0
          }
          return { refresh: true }
        },
        restoreNow: (scope, event) => {
          const plan = ui.fullPreview
          ui.fullPreview = null
          if (event?.value?.confirmed !== true) {
            // Cancel must also drop the selection, otherwise "已选择" sticks forever.
            // refresh is required: the patch only rebinds the label, the list rows
            // are painted from the view, so without it "单会话 · 已选" survives.
            selected = null
            deleteArmed = false
            settingsArmed = false
            pluginsOpen = null
            pluginArmed = null
            return { toast: '已取消', refresh: true, patch: { selectedLabel: '未选择备份' } }
          }
          if (selected === null) return { toast: '请先选择一个备份' }
          try {
            if (!plan?.archiveSha256 || selected.file !== plan.file) return { toast: '请重新预览', refresh: true }
            const args = ['restore', plan.file, '--all', '--recover-shared', '--archive-sha256', plan.archiveSha256,
              '--settings', plan.settings.join(',') || 'none', '--allow-engine-settings']
            if (!plan.counts.sessions) args.push('--session', 'none')
            if (plan.environment) args.push('--install-deps', '--deps-plan', plan.environment.token)
            if (plan.counts.pluginData) {
              args.push('--install-plugin-deps')
              if (plan.start) args.push('--start-services')
            }
            const job = startJob(home, { kind: 'restore', label: '全部恢复', args })
            selected = null
            watchJob(job.id)
            return { toast: '恢复已开始', refresh: true }
          } catch (error) {
            return { toast: `无法开始恢复：${String(error.message).slice(0, 24)}` }
          }
        },
        restorePluginData: () => {
          if (selected === null) return { toast: '请先选择一个备份' }
          if (ui.pluginDataArmed !== true) {
            ui.pluginDataArmed = true
            return { refresh: true, toast: '再点一次确认：会恢复数据、安装声明的 npm 包并启动服务' }
          }
          ui.pluginDataArmed = false
          try {
            const job = startJob(home, {
              kind: 'restore',
              label: '恢复插件数据',
              args: ['restore', selected.file, '--with', 'plugins,plugin-data', '--plugins', 'auto', '--install-plugin-deps', '--start-services', '--recover-shared'],
            })
            watchJob(job.id)
            return { toast: '已开始恢复插件数据', refresh: true }
          } catch (error) {
            return { toast: `无法开始：${String(error.message).slice(0, 20)}` }
          }
        },
        deleteSelected: () => {
          if (selected === null) return { toast: '请先选择一个备份' }
          if (!deleteArmed) {
            deleteArmed = true
            return { refresh: true, toast: '再点一次「确认删除所选」' }
          }
          const name = selected.file
          deleteArmed = false
          settingsArmed = false
          try {
            deleteArchive(layout, persistentArchivesDir(), name)
            selected = null
            pluginsOpen = null
            pluginArmed = null
            return { refresh: true, toast: '已删除该备份', patch: { selectedLabel: '未选择备份' } }
          } catch (error) {
            return { toast: `删除失败：${String(error.message).slice(0, 24)}` }
          }
        },
        refresh: () => {
          deleteArmed = false
          ui.pluginDataArmed = false
          return { refresh: true }
        },
        toggleNote: () => {
          showNote = !showNote
          return { refresh: true }
        },
        copyNote: () => {
          const raw = readNote()
          if (raw === '') return { toast: '还没有说明文件' }
          // copy is capped by the protocol; keep a margin for safety
          return { copy: raw.slice(0, 7900), toast: '已复制到剪贴板' }
        },
      },
    })

    const warmScope = setTimeout(() => { if (!scopeFresh()) measureScopeLater() }, 2500)
    if (typeof warmScope.unref === 'function') warmScope.unref()

    ctx.dshGo.on('export-session', (scope) => {
      const sessionId = scope?.sessionId
      if (!sessionId) return { toast: '当前会话不可导出' }
      try {
        startJob(home, { kind: 'export-session', label: '导出对话', args: ['export-session', sessionId] })
        return { toast: '正在导出此对话（后台）' }
      } catch (error) {
        return { toast: `导出失败：${String(error.message).slice(0, 24)}` }
      }
    })
  })
}
