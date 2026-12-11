// dsh-go 原生薄壳：面板 + 一个会话操作。
// 真正的工作全在 CLI 子进程里；插件只负责触发、读状态、画结果。
import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupLayout, displayPath, isoNow, persistentArchivesDir, persistentCliDir, persistentRoot, PLAIN_LOG_NAME, timestamp, ZSTD_LOG_NAME } from './core/paths.mjs'
import { latestStatus, writeStatus } from './core/job.mjs'
import { deleteArchive, loadIndex, mergedArchives, readJson, rebuildIndex, sidecarPathFor, sidecarSummary } from './core/report.mjs'
import { SETTINGS } from './core/settings.mjs'
import { pluginTargetPath, registeredPlugins } from './core/plugin-restore.mjs'
import { collectPluginFiles, discoverNativePlugins } from './core/plugins.mjs'
import { collectWorkspaceFiles, discoverWorkspaces, planWorkspaceTarget } from './core/workspace.mjs'
import { BACKUP_KINDS, DEFAULT_BACKUP_KINDS, RESTORE_MEMORY, normalizeBackupKinds, readPanelPrefs, writePanelPrefs } from './core/prefs.mjs'

export const name = '@song860/dshgo-backup'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const VERSION = '0.1.40'
const STATE_LABEL = { running: '进行中', done: '完成', failed: '失败', partial: '部分完成', queued: '排队中' }
const PHASE_LABEL = {
  init: '准备中',
  queued: '排队中',
  collect: '收集会话',
  sessions: '写入会话',
  settings: '收集设置',
  archive: '打包归档',
  'scan-workspace': '扫描工作区',
  'copy-workspace': '复制工作区',
  'scan-plugin': '扫描插件',
  'copy-plugin': '复制插件',
  'restore-workspace': '恢复工作区',
  'install-plugin': '安装插件',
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

const KIND_LABEL = { sessions: '会话', settings: '设置', workspace: '工作区', plugins: '插件' }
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
  const kinds = ui.backupRange ?? DEFAULT_BACKUP_KINDS
  if (kinds.length === 0) return '范围：还没勾选，点「立即备份」选择'
  return `范围：${kinds.map((kind) => KIND_LABEL[kind] ?? kind).join(' + ')}（在「立即备份」里可改）`
}

/**
 * Read a multi-select result. The app sends `{ values: [...] }` (plan S1); older
 * bridges may hand over the array itself or one value. Anything else returns
 * `null` so the caller keeps its previous choice instead of resetting it.
 */
function backupKindsFromEvent(event) {
  const value = event?.value
  const raw = Array.isArray(value)
    ? value
    : (value !== null && typeof value === 'object' && Array.isArray(value.values)
      ? value.values
      : (typeof value === 'string' && BACKUP_KINDS.includes(value) ? [value] : null))
  if (raw === null) return null
  const kinds = raw.filter((item) => typeof item === 'string' && BACKUP_KINDS.includes(item))
  if (kinds.length !== raw.length) return null
  return normalizeBackupKinds(kinds)
}

/** Count the session logs the exporter would pack (two directory levels). */
function sessionTotals(home) {
  const root = join(home, 'sessions')
  let projects = []
  try {
    projects = readdirSync(root, { withFileTypes: true })
  } catch {
    return { count: 0, bytes: 0 }
  }
  let count = 0
  let bytes = 0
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
          count++
          bytes += stat.size
          break
        } catch { /* the other encoding may be the one present */ }
      }
    }
  }
  return { count, bytes }
}

/** Settings the default export would carry (a handful of files at most). */
function settingsTotals(home) {
  let count = 0
  let bytes = 0
  for (const entry of SETTINGS.filter((item) => item.defaultExport)) {
    try {
      const stat = statSync(join(home, entry.path))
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

/** Registered native plugins and the bytes their packages would add. */
function pluginTotals(home) {
  try {
    const discovery = discoverNativePlugins({ dshHome: home })
    let bytes = 0
    for (const plugin of discovery.plugins) {
      try { bytes += collectPluginFiles(plugin.sourcePath).totalBytes } catch { /* unreadable source */ }
    }
    return { count: discovery.plugins.length, bytes }
  } catch {
    return { count: 0, bytes: 0 }
  }
}

/**
 * Stats every kind once, when the scope view opens. Tapping checkboxes must not
 * re-walk a workspace, so the snapshot lives in the panel state until the next
 * open; sizes can be a minute stale, the actual export is not.
 */
export function measureScope(home) {
  return {
    sessions: sessionTotals(home),
    settings: settingsTotals(home),
    workspaces: workspaceTotals(home),
    plugins: pluginTotals(home),
  }
}

/** The range view: four checkboxes, sizes, and the two buttons. */
function scopeView(ui) {
  // sizes arrive from the background walk; until then the boxes stay usable
  const scope = ui.rangeScope ?? null
  const selected = ui.backupRange ?? DEFAULT_BACKUP_KINDS
  const sizing = scope === null
  const bytesOf = {
    sessions: scope?.sessions.bytes,
    settings: scope?.settings.bytes,
    workspace: scope?.workspaces.bytes,
    plugins: scope?.plugins.bytes,
  }
  const total = selected.reduce((sum, kind) => sum + (bytesOf[kind] ?? 0), 0)
  const truncated = scope?.workspaces.truncated ? '≥' : ''
  const children = [
    { type: 'text', tone: 'muted', text: '勾选要写进归档的内容；下次打开会记住这次的选择。' },
    {
      type: 'options',
      id: 'backupRange',
      multi: true,
      selected,
      options: [
        { label: sizing ? '会话 · 统计中' : `会话 ${scope.sessions.count} 个（${sizeText(scope.sessions.bytes)}）`, value: 'sessions' },
        { label: sizing ? '设置 · 统计中' : `设置 ${scope.settings.count} 项（${sizeText(scope.settings.bytes)}）`, value: 'settings' },
        { label: sizing ? '工作区 · 统计中' : `工作区 ${scope.workspaces.count} 个（${truncated}${sizeText(scope.workspaces.bytes)}）`, value: 'workspace' },
        { label: sizing ? '插件 · 统计中' : `插件 ${scope.plugins.count} 个（${sizeText(scope.plugins.bytes)}）`, value: 'plugins' },
      ],
    },
    {
      type: 'text',
      tone: 'muted',
      text: selected.length === 0
        ? '还没勾选任何内容，至少选一项。'
        : sizing
          ? '大小在后台统计，不影响勾选和开始；算好后这一页会自己刷新。'
          : `预计约 ${sizeText(total)}；不含凭据，疑似敏感文件默认不备份。`,
    },
  ]
  if (!sizing && selected.includes('workspace') && scope.workspaces.sensitive > 0) {
    children.push({ type: 'text', tone: 'muted', text: `工作区里 ${scope.workspaces.sensitive} 个疑似敏感文件默认跳过。` })
  }
  if (selected.includes('plugins')) {
    children.push({ type: 'text', tone: 'muted', text: '含插件时归档会附带本备份插件自身的源码，重装后可从这里装回。' })
  }
  children.push({
    type: 'actions',
    items: [
      { label: '开始备份', action: 'startBackup', style: 'primary' },
      { label: '返回', action: 'closeRange' },
    ],
  })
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
  if (!existsSync(cli)) {
    mkdirSync(dir, { recursive: true })
    cpSync(join(ROOT, 'bin'), join(dir, 'bin'), { recursive: true })
    cpSync(join(ROOT, 'lib', 'core'), join(dir, 'lib', 'core'), { recursive: true })
    cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'))
    // keep the licence (and readme) with the copy: MIT requires it to travel
    for (const name of ['LICENSE', 'README.md']) {
      const from = join(ROOT, name)
      if (existsSync(from)) cpSync(from, join(dir, name))
    }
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

function startCli(home, args) {
  const layout = backupLayout(home)
  mkdirSync(layout.logs, { recursive: true })
  const cli = runtimeCli(home)
  const logFile = join(layout.logs, `cli-${Date.now().toString(36)}.log`)
  const fd = openSync(logFile, 'a')
  try {
    const child = spawn(process.execPath, [cli, ...args], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, DSH_HOME: home },
    })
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
  const state = STATE_LABEL[status.state] ?? status.state
  const progress = status.state === 'running'
    ? ` · ${PHASE_LABEL[status.phase] ?? status.phase ?? ''}${Number.isFinite(status.progress) ? ` ${status.progress}%` : ''}`
    : ''
  const failure = status.state === 'failed' && status.error ? `：${status.error}` : ''
  return `${status.label ?? status.kind} · ${state}${progress}${failure}`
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
  if (status.state !== 'running' && status.state !== 'queued') return status
  const updated = Date.parse(status.updatedAt ?? '')
  const stale = Number.isFinite(updated) && Date.now() - updated > 2 * 60 * 1000
  const dead = status.state === 'running' && !processAlive(status.pid)
  if (!dead && !(status.state === 'queued' && stale)) return status
  const patch = { state: 'failed', phase: 'interrupted', error: dead ? '进程已退出' : '任务没有启动' }
  try { writeStatus(layout, status.id, patch) } catch { /* the panel still shows the patched copy */ }
  return { ...status, ...patch }
}

function statusTone(status) {
  if (status.state === 'failed') return 'bad'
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
const LOW_RISK_SETTINGS = SETTINGS.filter((entry) => entry.defaultRestore).map((entry) => entry.key)
const ENGINE_SETTINGS = SETTINGS.filter((entry) => !entry.defaultRestore && entry.reload === 'engine').map((entry) => entry.key)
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
  const kinds = ui.backupRange ?? DEFAULT_BACKUP_KINDS
  if (kinds.length === 0) return '范围未选'
  return kinds.map((kind) => KIND_SHORT[kind] ?? kind).join(' + ')
}

/** One line for "what happened"; the details live behind a tap. */
function restoreHeadline(status, registration) {
  const result = status !== null && typeof status.result === 'object' && status.result !== null ? status.result : {}
  const parts = []
  const workspaces = Number(result.workspaces?.restored)
  if (Number.isFinite(workspaces) && workspaces > 0) parts.push(`工作区 ${workspaces} 个`)
  const sessions = Number(result.restored)
  if (Number.isFinite(sessions) && sessions > 0) parts.push(`会话 ${sessions} 条`)
  const state = registration?.get?.(status.id)?.state
  const paths = Array.isArray(result.workspacePaths)
    ? result.workspacePaths.filter((path) => typeof path === 'string' && path !== '')
    : []
  const vanished = paths.length > 0 && paths.every((path) => !existsSync(path))
  if (vanished) parts.push('目录已不在')
  else if (state === 'added') parts.push('已加入工作区列表')
  else if (state === 'pending') parts.push('正在加入工作区')
  else if (state === 'gone') parts.push('目录已不在')
  else if (state === 'failed' || state === 'partial') parts.push('未加入工作区')
  return parts.length === 0 ? '已完成' : parts.join(' · ')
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
      title: '恢复界面设置',
      subtitle: settingsArmed === 'low' ? '再点一次确认' : `${low} 项 · 覆盖当前`,
      action: { id: 'restoreSettings', args: { scope: 'low' } },
    })
  }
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

/** Where a restore landed and what it wants the user to know. */
function resultView(status, registration) {
  const result = status !== null && typeof status.result === 'object' && status.result !== null ? status.result : {}
  const children = []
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
  const notes = Array.isArray(result.needRestart) ? result.needRestart.filter((line) => typeof line === 'string' && line !== '') : []
  for (const note of notes.slice(0, 4)) children.push({ type: 'text', tone: 'muted', text: clip(note, 90) })
  if (children.length === 0) children.push({ type: 'text', tone: 'muted', text: '这个任务没有落点。' })
  children.push({ type: 'actions', items: [{ label: '返回', action: 'closeResult' }] })
  return { type: 'stack', title: '恢复结果', children }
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
    { type: 'actions', items: [{ label: '返回', action: 'closeSettings' }] },
  ]
  return { type: 'stack', title: '设置与说明', children }
}

const NOTICE_HOLD_MS = 12_000
const NOTICE_FRESH_MS = 15 * 60 * 1000
const noticeShown = new Map()

/**
 * A finished job deserves one line, not a permanent banner: the first render
 * after it ends paints the callout, a timer then re-renders without it. Results
 * older than the freshness window are skipped, so restarting the engine does not
 * replay yesterday's job.
 */
function takeNotice(status, refresh) {
  if (status === null || status === undefined) return false
  if (status.state !== 'done' && status.state !== 'partial' && status.state !== 'failed') return false
  const now = Date.now()
  for (const [key, at] of noticeShown) if (now - at > NOTICE_FRESH_MS) noticeShown.delete(key)
  const key = `${status.id}:${status.state}`
  if (noticeShown.has(key)) return false
  const updated = Date.parse(status.updatedAt ?? '')
  if (Number.isFinite(updated) && now - updated > NOTICE_FRESH_MS) return false
  noticeShown.set(key, now)
  const timer = setTimeout(() => {
    try { refresh() } catch { /* the next open renders without it anyway */ }
  }, NOTICE_HOLD_MS)
  if (typeof timer.unref === 'function') timer.unref()
  return true
}

function buildView(home, selected, deleteArmed = false, showNote = false, picking = null, pickedSession = null, settingsArmed = false, pluginsOpen = null, pluginArmed = null, ui = {}, notice = null) {
  if (showNote) return noteView()
  if (pluginsOpen !== null) return pluginView(home, pluginsOpen, pluginArmed)
  if (ui.workspaceOpen !== null && ui.workspaceOpen !== undefined) return workspaceView(home, ui.workspaceOpen, ui)
  if (ui.rangeOpen === true) return scopeView(ui)
  if (ui.settingsOpen === true) return settingsView(home)
  if (ui.resultOpen === true) return resultView(displayStatus(backupLayout(home)), ui.registration)
  if (picking !== null) return pickerView(picking, pickedSession, archiveSessions(picking))
  const layout = backupLayout(home)
  const status = displayStatus(layout)
  const entries = mergedArchives(layout, persistentArchivesDir()).slice(0, ARCHIVE_LIMIT)
  const children = []

  if (status) {
    // While a job runs the line is the progress display; once it ends the same
    // line is shown for a few seconds and then goes away.
    const active = status.state === 'running' || status.state === 'queued'
    if (active) {
      children.push({ type: 'callout', tone: statusTone(status), text: statusText(status) })
    } else if (notice !== null && notice.id === status.id) {
      children.push({ type: 'callout', tone: statusTone(status), text: statusText(status) })
    }
    if (status.kind === 'restore' && (status.state === 'done' || status.state === 'partial')) {
      children.push({
        type: 'list',
        items: [{ title: restoreHeadline(status, ui.registration), subtitle: '落点与提醒', action: 'openResult' }],
      })
    }
    // R5: a private-only archive is never a safe backup, and one line is enough
    if (status.kind === 'export' && status.result !== null && typeof status.result === 'object' && status.result.persistentPath === null) {
      children.push({ type: 'callout', tone: 'warn', text: '这次只在私有目录：卸载 App 会一起丢。' })
    }
  }

  if (entries.length > 0) {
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
  } else {
    children.push({ type: 'text', tone: 'muted', text: '还没有备份。' })
  }

  if (selected !== null) {
    const rows = restoreRows(home, selected, settingsArmed, deleteArmed)
    if (rows.length > 0) children.push({ type: 'list', items: rows })
    if (pluginRowsFor(home, selected).length > 0) {
      children.push({
        type: 'text',
        tone: 'muted',
        text: '「全部恢复」= 工作区 → 全部会话 → 默认设置 → 这份备份里的插件（已在本机装过的会跳过）；装完需重启引擎。',
      })
    }
    children.push({ type: 'confirm', id: 'restoreNow', confirmLabel: '全部恢复', cancelLabel: '取消' })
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
    items: [{ title: '设置与说明', subtitle: `v${VERSION} · ${entries.length} 份备份`, action: 'openSettings' }],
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
    pid: process.pid,
    result: null,
    error: null,
  }, null, 2))
  const pid = startCli(home, [...args, '--job', id])
  return { id, pid }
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
      backupRange: savedPrefs.backupRange ?? [...DEFAULT_BACKUP_KINDS],
      workspaceOpen: null,
      wsInPlace: false,
      wsOverwrite: false,
      wsArmed: false,
      // Restored directories are added through the host's own registry service,
      // the same call the app's "add workspace" makes; the sidebar updates live.
      settingsOpen: false,
      resultOpen: false,
      autoRegister: savedPrefs.autoRegisterWorkspaces !== false,
      registration: new Map(Object.entries(savedPrefs.restoreRegistrations ?? {}).map(([id, state]) => [id, { state }])),
    }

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
    const watchJob = (jobId) => {
      if (typeof setInterval !== 'function') return
      let ticks = 0
      const timer = setInterval(() => {
        ticks += 1
        let status = null
        try { status = displayStatus(layout) } catch { /* ignore a broken status file */ }
        const mine = status !== null && status.id === jobId
        if (mine && (status.state === 'done' || status.state === 'partial' || status.state === 'failed')) {
          clearInterval(timer)
          if (status.kind === 'restore' && (status.state === 'done' || status.state === 'partial')) void registerRestored(status)
          // a finished job changes the sizes the range view reports
          scopeAt = 0
          measureScopeLater()
          refreshPanel()
          return
        }
        if (ticks >= 400) clearInterval(timer)
      }, 1500)
      if (typeof timer.unref === 'function') timer.unref()
    }

    ctx.dshGo.panel('backup', {
      view: () => {
        let latest = null
        try {
          latest = displayStatus(layout)
          if (latest !== null && latest.kind === 'restore' && (latest.state === 'done' || latest.state === 'partial')) {
            void registerRestored(latest)
          }
        } catch { /* a broken status file must never hide the panel */ }
        let notice = null
        try {
          if (takeNotice(latest, refreshPanel)) notice = latest
        } catch { /* a failed notice must never hide the panel */ }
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
        return () => {}
      },
      actions: {
        openSettings: () => {
          ui.settingsOpen = true
          return { refresh: true }
        },
        closeSettings: () => {
          ui.settingsOpen = false
          return { refresh: true }
        },
        openResult: () => {
          ui.resultOpen = true
          return { refresh: true }
        },
        closeResult: () => {
          ui.resultOpen = false
          return { refresh: true }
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
          const which = event?.value?.scope === 'engine' ? 'engine' : 'low'
          const wanted = which === 'engine' ? ENGINE_SETTINGS : LOW_RISK_SETTINGS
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
          deleteArmed = false
          settingsArmed = false
          pluginsOpen = null
          pluginArmed = null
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
        backupRange: (scope, event) => {
          const kinds = backupKindsFromEvent(event)
          // a shape we cannot read keeps the old choice: clearing it would let a
          // malformed invoke silently change what the next backup contains
          if (kinds === null) return { toast: '没有读到选择，保持原样' }
          ui.backupRange = kinds
          writePanelPrefs(layout.panel, { backupRange: kinds })
          return { refresh: true }
        },
        startBackup: () => {
          const kinds = ui.backupRange ?? DEFAULT_BACKUP_KINDS
          if (kinds.length === 0) return { toast: '至少选一项再开始' }
          try {
            const job = startJob(home, { kind: 'export', label: `备份 ${kinds.length} 类`, args: ['export', '--with', kinds.join(',')] })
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
        restoreNow: (scope, event) => {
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
            // --all: workspaces, then every session, then the default settings
            const job = startJob(home, { kind: 'restore', label: '全部恢复', args: ['restore', selected.file, '--all', '--recover-shared'] })
            watchJob(job.id)
            return { toast: '恢复已开始', refresh: true }
          } catch (error) {
            return { toast: `无法开始恢复：${String(error.message).slice(0, 24)}` }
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