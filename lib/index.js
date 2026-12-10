// dsh-go 原生薄壳：面板 + 一个会话操作。
// 真正的工作全在 CLI 子进程里；插件只负责触发、读状态、画结果。
import { spawn } from 'node:child_process'
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupLayout, displayPath, isoNow, persistentArchivesDir, persistentCliDir, persistentRoot, timestamp } from './core/paths.mjs'
import { latestStatus, writeStatus } from './core/job.mjs'
import { deleteArchive, loadIndex, mergedArchives, readJson, rebuildIndex, sidecarPathFor, sidecarSummary } from './core/report.mjs'
import { SETTINGS } from './core/settings.mjs'
import { pluginTargetPath, registeredPlugins } from './core/plugin-restore.mjs'

export const name = '@song860/dshgo-backup'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const VERSION = '0.1.23'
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

/**
 * What the one-tap backup will actually contain. Only stats the default-export
 * settings (3 files at most); never walks the session tree, so the view stays fast.
 */
function scopeText(home) {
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
  const size = bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`
  const part = count === 0 ? '不含设置' : `${count} 项设置（${size}）`
  return `范围：全部会话 + ${part}，不含附件/工作区/插件/凭据`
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
  return `最近任务：${status.label ?? status.kind} · ${state}${progress}${failure}`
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
 * a plugin replaces running code, so it never happens on a single stray tap and
 * never as a side effect of "全部恢复".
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

const NOTE_MAX_LINES = 60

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
 */
function noteView() {
  const raw = readNote()
  const children = []
  if (raw === '') {
    children.push({ type: 'callout', tone: 'info', text: '还没有说明文件：先做一次备份，成功后会自动生成。' })
  } else {
    const lines = raw.split('\n').map((line) => line.replace(/\s+$/, '')).filter((line) => line !== '')
    for (const line of lines.slice(0, NOTE_MAX_LINES)) children.push({ type: 'text', text: line })
    if (lines.length > NOTE_MAX_LINES) {
      children.push({ type: 'text', tone: 'muted', text: `…还有 ${lines.length - NOTE_MAX_LINES} 行，完整内容见文件` })
    }
    children.push({ type: 'text', tone: 'muted', text: notePath() })
  }
  children.push({
    type: 'actions',
    items: [
      ...(raw === '' ? [] : [{ label: '复制全文', action: 'copyNote', style: 'primary' }]),
      { label: '返回', action: 'toggleNote' },
    ],
  })
  return { type: 'stack', title: '恢复说明', children }
}

function buildView(home, selected, deleteArmed = false, showNote = false, picking = null, pickedSession = null, settingsArmed = false, pluginsOpen = null, pluginArmed = null) {
  if (showNote) return noteView()
  if (pluginsOpen !== null) return pluginView(home, pluginsOpen, pluginArmed)
  if (picking !== null) return pickerView(picking, pickedSession, archiveSessions(picking))
  const layout = backupLayout(home)
  const status = displayStatus(layout)
  const entries = mergedArchives(layout, persistentArchivesDir()).slice(0, ARCHIVE_LIMIT)
  const children = []

  children.push({
    type: 'keyValue',
    items: [
      ['备份位置', displayPath(persistentRoot())],
      ['备份数量', `${entries.length} 份`],
      ['插件包', `${displayPath(persistentRoot())}/plugin`],
      ['版本', `v${VERSION}`],
    ],
  })
  children.push({
    type: 'text',
    tone: 'muted',
    text: scopeText(home),
  })
  children.push({
    type: 'text',
    tone: 'muted',
    text: '恢复总是生成新会话，不覆盖已有对话；设置可在下面单独恢复（会覆盖当前配置）。',
  })

  if (status) {
    children.push({ type: 'callout', tone: statusTone(status), text: statusText(status) })
  }

  if (entries.length > 0) {
    children.push({ type: 'text', text: '选择要恢复的备份：' })
    children.push({
      type: 'list',
      items: entries.map((entry) => {
        const picked = selected !== null && selected.file === entry.file
        return {
          title: archiveTitle(entry),
          subtitle: archiveSummary(entry),
          trailing: `${archiveKind(entry)}${picked ? ' · 已选' : ''}`,
          tone: picked ? 'info' : undefined,
          action: { id: 'pick', args: { file: String(entry.file) } },
        }
      }),
    })
  } else {
    children.push({ type: 'text', tone: 'muted', text: '还没有备份，先点「立即备份」。' })
  }

  children.push({ type: 'text', text: { $: 'data.selectedLabel' } })
  if (selected !== null) {
    const keys = archiveSettingKeys(selected)
    const low = LOW_RISK_SETTINGS.filter((key) => keys.includes(key))
    const engine = ENGINE_SETTINGS.filter((key) => keys.includes(key))
    if (low.length > 0 || engine.length > 0) {
      children.push({ type: 'text', text: `这份备份里的设置：${low.concat(engine).map((key) => SETTING_LABEL.get(key) ?? key).join('、')}` })
      const rows = []
      if (low.length > 0) {
        rows.push({
          title: '恢复设置',
          subtitle: settingsArmed === 'low'
            ? '再点一次确认：会覆盖当前 ui.json / AGENTS.md'
            : '界面与说明（ui.json / AGENTS.md）',
          action: { id: 'restoreSettings', args: { scope: 'low' } },
        })
      }
      if (engine.length > 0) {
        rows.push({
          title: '恢复引擎设置',
          subtitle: settingsArmed === 'engine'
            ? '再点一次确认：会覆盖渠道/工作区，并需重启引擎'
            : '渠道补丁、MCP、工作区（需重启引擎）',
          action: { id: 'restoreSettings', args: { scope: 'engine' } },
        })
      }
      children.push({ type: 'list', items: rows })
    }
  }
  if (selected !== null) {
    const plugins = pluginRowsFor(home, selected)
    if (plugins.length > 0) {
      const restorable = plugins.filter((plugin) => plugin.restorable !== false && plugin.conflict === null).length
      children.push({
        type: 'list',
        items: [{
          title: '恢复插件',
          subtitle: `${plugins.length} 个，可装回 ${restorable} 个 · 需重启引擎`,
          action: 'openPlugins',
        }],
      })
    }
  }
  if (selected !== null && (selected.sessions ?? 0) > 1) {
    children.push({
      type: 'list',
      items: [{
        title: '挑一个会话恢复',
        subtitle: `共 ${selected.sessions} 个会话，只写回选中的那一条`,
        action: 'openPicker',
      }],
    })
  }
  children.push({
    type: 'actions',
    items: [
      { label: '立即备份', action: 'backupNow', style: 'primary' },
      { label: deleteArmed ? '确认删除所选' : '删除所选', action: 'deleteSelected' },
      { label: '刷新', action: 'refresh' },
      { label: '恢复说明', action: 'toggleNote' },
    ],
  })
  children.push({ type: 'confirm', id: 'restoreNow', confirmLabel: '恢复所选备份', cancelLabel: '取消' })
  children.push({ type: 'text', tone: 'muted', text: `备份、CLI 和插件包都在 ${displayPath(persistentRoot())}；重装后按「恢复说明」装回插件。共享存储里的文件其他应用可能读到。` })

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

    ctx.dshGo.panel('backup', {
      view: () => buildView(home, selected, deleteArmed, showNote, picking, pickedSession, settingsArmed, pluginsOpen, pluginArmed),
      data: (scope, emit) => {
        try {
          const index = loadIndex(layout)
          if (index.archives.length === 0 && existsSync(layout.archives)) {
            try { rebuildIndex(layout) } catch { /* keep empty state */ }
          }
        } catch { /* index rebuild is best effort */ }
        const picked = pickedSession === null ? null : archiveSessions(picking).find((item) => item.originalId === pickedSession)
        emit({
          selectedLabel: selected ? `已选择：${archiveTitle(selected)} · ${archiveSummary(selected)}` : '未选择备份',
          pickedLabel: picking === null
            ? ''
            : (picked ? `将恢复：${sessionLabel(picked).title}` : '未选择会话'),
        })
        return () => {}
      },
      actions: {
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
            startJob(home, { kind: 'restore', label: '恢复单个会话', args: ['restore', file, '--session', sessionId, '--recover-shared'] })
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
            startJob(home, { kind: 'restore', label: which === 'engine' ? '恢复引擎设置' : '恢复设置', args })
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
            startJob(home, {
              kind: 'restore',
              label: `装回插件 ${String(name).slice(0, 16)}`,
              args: ['restore', file, '--plugins', String(name), '--session', 'none', '--settings', 'none', '--recover-shared'],
            })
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
          try {
            startJob(home, { kind: 'export', label: '备份会话', args: ['export'] })
            return { toast: '备份已开始，稍后点刷新看结果', refresh: true }
          } catch (error) {
            return { toast: `无法开始备份：${String(error.message).slice(0, 24)}` }
          }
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
            startJob(home, { kind: 'restore', label: '恢复备份', args: ['restore', selected.file, '--recover-shared'] })
            return { toast: '恢复已开始，稍后点刷新', refresh: true }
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