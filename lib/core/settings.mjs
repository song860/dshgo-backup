// Host-side settings: whitelist, read-only audit, atomic restore with rollback.
// App-private settings (theme, pets, voice...) live in Flutter and are out of reach.
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isInside } from './paths.mjs'

/**
 * dsh-go boots the `web` profile, but the name is not guaranteed elsewhere, so
 * read it from the environment instead of hard-coding "web" into the path.
 */
const PROFILE = (() => {
  const raw = process.env.DSH_PROFILE
  if (typeof raw !== 'string') return 'web'
  if (!/^[A-Za-z0-9._-]+$/.test(raw) || raw === '.' || raw === '..') return 'web'
  return raw
})()

export const SETTINGS = [
  { key: 'ui', path: 'dsh-go/ui.json', defaultExport: true, defaultRestore: true, reload: 'app', label: '界面布局' },
  { key: 'agents', path: 'AGENTS.md', defaultExport: true, defaultRestore: true, reload: 'next-session', label: '运行说明' },
  { key: 'profile-patch', path: `profiles/${PROFILE}/cordis.patch.yml`, defaultExport: true, defaultRestore: false, reload: 'engine', label: '引擎渠道与预设' },
  { key: 'root-patch', path: 'cordis.patch.yml', defaultExport: false, defaultRestore: false, reload: 'engine', label: '全局配置补丁' },
  { key: 'mcp', path: 'mcp-servers.json', defaultExport: false, defaultRestore: false, reload: 'engine', label: 'MCP 服务' },
  // the registry is state, not a document: restoring it merges (see mergeWorkspaceRegistry)
  { key: 'workspace', path: 'storages/workspace.json', defaultExport: true, defaultRestore: false, reload: 'engine', label: '工作区列表', merge: 'workspace-registry' },
  // companion mood/memories are written by the app, so a silent overwrite is surprising:
  // backed up by default, restored only when asked for explicitly
  { key: 'companion', path: 'companion/state.json', defaultExport: true, defaultRestore: false, reload: 'app', label: '伙伴状态' },
]

export const SETTING_BY_KEY = new Map(SETTINGS.map((entry) => [entry.key, entry]))

export function settingsForExport(keys) {
  if (keys === undefined) return SETTINGS.filter((entry) => entry.defaultExport)
  return keys.map((key) => {
    const entry = SETTING_BY_KEY.get(key)
    if (!entry) throw new Error(`未知设置项：${key}`)
    return entry
  })
}

export function settingsForRestore(keys) {
  if (keys === undefined) return SETTINGS.filter((entry) => entry.defaultRestore)
  return keys.map((key) => {
    const entry = SETTING_BY_KEY.get(key)
    if (!entry) throw new Error(`未知设置项：${key}`)
    return entry
  })
}

/** Copy selected settings into staging; missing files are skipped, links refused. */
export function exportSettings(dshHome, stagingDir, keys) {
  const out = []
  for (const entry of settingsForExport(keys)) {
    const source = join(dshHome, entry.path)
    let stat
    try {
      stat = lstatSync(source)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (stat.isSymbolicLink()) continue
    if (!stat.isFile()) continue
    const target = join(stagingDir, 'settings', entry.path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    // best-effort scan: a key pasted into AGENTS.md or the patch would otherwise
    // land in an unencrypted archive without anyone noticing
    const audit = auditSettingContent(entry, readFileSync(target), { skipPrefixes: [dshHome], secretsOnly: true })
    out.push({
      key: entry.key,
      target: entry.path,
      path: `settings/${entry.path}`,
      bytes: statSync(target).size,
      reload: entry.reload,
      label: entry.label,
      risk: entry.defaultRestore ? 'low' : 'high',
      warnings: audit.warnings,
    })
  }
  return out
}

/** Read-only audit; returns human-readable warnings, never throws on content. */
export function auditSettingContent(entry, buffer, { skipPrefixes = [], secretsOnly = false, skipPaths = false } = {}) {
  const warnings = []
  const text = buffer.toString('utf8')
  if (!secretsOnly && entry.path.endsWith('.json')) {
    try {
      JSON.parse(text)
    } catch (error) {
      return { ok: false, warnings: [`无法解析 JSON：${error.message}`] }
    }
  }
  if (!skipPaths) {
    const absPaths = text.match(/(?:^|[\s"':=])(\/[A-Za-z0-9._@/-]+)/g) ?? []
    const checked = new Set()
    for (const raw of absPaths) {
      const candidate = raw.replace(/^[\s"':=]/, '')
      if (checked.has(candidate) || candidate.length > 200) continue
      checked.add(candidate)
      // the engine install and this machine's DSH_HOME are expected to move around
      if (candidate.startsWith('/opt/') || skipPrefixes.some((prefix) => candidate.startsWith(prefix))) continue
      if (!existsSync(candidate)) warnings.push(`引用的路径不存在：${candidate}`)
      if (checked.size >= 8) break
    }
  }
  if (/(sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|token\s*[:=]\s*\S{8,})/.test(text)) {
    warnings.push(secretsOnly ? '文件中出现疑似密钥，备份里会包含它' : '文件中出现疑似密钥，恢复前请自行确认')
  }
  return { ok: true, warnings }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function workspaceTitle(record) {
  if (!plainObject(record)) return null
  return typeof record.title === 'string' && record.title !== '' ? record.title : null
}

function workspacePath(record) {
  if (!plainObject(record)) return null
  return typeof record.path === 'string' && record.path !== '' ? record.path : null
}

/** Object maps are keyed by id; array rows (other engine versions) need an id or a path. */
function rowIdentity(record) {
  if (!plainObject(record)) return null
  if (typeof record.id === 'string' && record.id !== '') return record.id
  const path = workspacePath(record)
  return path === null ? null : `path:${path}`
}

function registryRows(table) {
  if (Array.isArray(table)) return table.filter(plainObject)
  if (!plainObject(table)) return []
  return Object.values(table).filter(plainObject)
}

function missingPathNotes(records, limit = 5) {
  const notes = []
  for (const record of records) {
    const path = workspacePath(record)
    if (path === null || existsSync(path)) continue
    const title = workspaceTitle(record)
    notes.push(`${title === null ? '工作区' : `工作区「${title}」`}的路径在本机不存在：${path}`)
    if (notes.length >= limit) break
  }
  return notes
}

/**
 * `storages/workspace.json` is a registry the engine keeps updating, so a
 * restore must not drop what this machine already has: merge by id (local wins),
 * append archive entries the local file lacks, and keep local ordering first.
 * Returns `{buffer, warnings, merge}` or `{error}`; never writes.
 */
export function mergeWorkspaceRegistry(localBuffer, incomingBuffer) {
  let incoming
  try {
    incoming = JSON.parse(incomingBuffer.toString('utf8'))
  } catch (error) {
    return { error: `归档中的工作区登记无法解析：${error.message}` }
  }
  if (!plainObject(incoming)) return { error: '归档中的工作区登记不是 JSON 对象' }
  const incomingTable = plainObject(incoming.tables) ? incoming.tables.workspaces : undefined
  const incomingRows = registryRows(incomingTable)

  if (localBuffer === null) {
    // nothing to merge with (fresh install): the archive copy is the answer,
    // but a path that is missing here still has to be visible in the report
    const notes = ['本机还没有工作区登记，已按归档内容写入', ...missingPathNotes(incomingRows)]
    return {
      buffer: Buffer.from(`${JSON.stringify(incoming, null, 2)}\n`),
      warnings: notes,
      merge: { added: incomingRows.length, total: incomingRows.length, missing: notes.length - 1, merged: false },
    }
  }

  let local
  try {
    local = JSON.parse(localBuffer.toString('utf8'))
  } catch (error) {
    return { error: `本机工作区登记无法解析（${error.message}），未覆盖` }
  }
  if (!plainObject(local)) return { error: '本机工作区登记不是 JSON 对象，未覆盖' }

  const target = JSON.parse(JSON.stringify(local))
  if (!plainObject(target.tables)) target.tables = {}
  if (!plainObject(target.global)) target.global = {}

  const localTable = target.tables.workspaces
  const added = []
  let conflicts = 0
  let shapeNote = null
  // keep the shape this machine already uses; only a fresh file follows the archive
  const keepArray = Array.isArray(localTable) || (localTable === undefined && Array.isArray(incomingTable))
  if (localTable !== undefined && incomingTable !== undefined && Array.isArray(localTable) !== Array.isArray(incomingTable)) {
    shapeNote = '归档登记表形态与本机不同，已按本机形态合并'
  }
  const incomingEntries = Array.isArray(incomingTable)
    ? incomingRows.map((record) => [rowIdentity(record), record])
    : Object.entries(plainObject(incomingTable) ? incomingTable : {}).filter(([, record]) => plainObject(record))
  if (keepArray) {
    // an array-shaped registry (other engine versions) has to stay an array
    const rows = Array.isArray(localTable)
      ? localTable.filter(plainObject)
      : Object.entries(plainObject(localTable) ? localTable : {})
        .filter(([, record]) => plainObject(record))
        .map(([id, record]) => (typeof record.id === 'string' ? record : { id, ...record }))
    const seen = new Set(rows.map(rowIdentity).filter((id) => id !== null))
    for (const [identity, record] of incomingEntries) {
      if (identity === null) continue
      if (seen.has(identity)) {
        conflicts++
        continue
      }
      seen.add(identity)
      rows.push(record)
      added.push(record)
    }
    if (localTable !== undefined || rows.length > 0) target.tables.workspaces = rows
  } else {
    const rows = plainObject(localTable) ? { ...localTable } : {}
    for (const [id, record] of incomingEntries) {
      if (typeof id !== 'string' || id === '') continue
      if (id in rows) {
        if (workspacePath(rows[id]) !== workspacePath(record)) conflicts++
        continue
      }
      rows[id] = record
      added.push(record)
    }
    if (localTable !== undefined || Object.keys(rows).length > 0) target.tables.workspaces = rows
  }

  // local ids first, archive additions after; archived sessions are a plain union
  const union = (current, incomingIds) => {
    const out = Array.isArray(current) ? [...current] : []
    const seen = new Set(out)
    for (const id of incomingIds) {
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  }
  const incomingIds = Array.isArray(incoming.global?.workspaceIds) ? incoming.global.workspaceIds : []
  const incomingArchived = Array.isArray(incoming.global?.archivedSessionIds) ? incoming.global.archivedSessionIds : []
  const ids = union(target.global.workspaceIds, incomingIds)
  const archived = union(target.global.archivedSessionIds, incomingArchived)
  if (Array.isArray(target.global.workspaceIds) || ids.length > 0) target.global.workspaceIds = ids
  if (Array.isArray(target.global.archivedSessionIds) || archived.length > 0) target.global.archivedSessionIds = archived

  const total = registryRows(target.tables.workspaces).length
  const notes = [
    added.length > 0
      ? `已合并工作区登记：新增 ${added.length} 项，共 ${total} 项`
      : `工作区登记已是最新，没有新增项（共 ${total} 项）`,
  ]
  if (conflicts > 0) notes.push(`归档中 ${conflicts} 项与本地同 id 或同路径，保留本地登记`)
  if (shapeNote !== null) notes.push(shapeNote)
  const addedArchived = archived.filter((id) => !(Array.isArray(local.global?.archivedSessionIds) && local.global.archivedSessionIds.includes(id))).length
  if (addedArchived > 0) notes.push(`已归档会话新增 ${addedArchived} 条记录`)
  const missing = missingPathNotes(added)
  notes.push(...missing)

  return {
    buffer: Buffer.from(`${JSON.stringify(target, null, 2)}\n`),
    warnings: notes,
    merge: { added: added.length, total, missing: missing.length, merged: true },
  }
}

function hasSymlinkInPath(root, target) {
  let current = target
  while (isInside(root, current) || resolve(current) === resolve(root)) {
    try {
      if (lstatSync(current).isSymbolicLink()) return true
    } catch { /* not existing yet */ }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}

function writeAtomic(target, buffer, mode) {
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  const fd = openSync(tmp, 'wx', mode)
  try {
    writeSync(fd, buffer)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, target)
  try {
    const dirFd = openSync(dir, 'r')
    try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
  } catch { /* directory fsync is best effort */ }
}

/**
 * Restore settings from an extracted archive.
 * @param options.allowEngine restore engine-side files (CLI + audit only)
 */
export function restoreSettings({ dshHome, extractedDir, settings, rollbackDir, allowEngine = false, dryRun = false }) {
  const results = []
  for (const entry of settings) {
    const def = SETTING_BY_KEY.get(entry.key ?? entry.target)
    if (!def) {
      results.push({ key: entry.key, target: entry.target, action: 'skipped', reason: '未知设置项' })
      continue
    }
    if (!def.defaultRestore && !allowEngine) {
      results.push({ key: def.key, target: def.path, action: 'skipped', reason: '风险较高，需用命令行显式恢复', reload: def.reload })
      continue
    }
    const source = join(extractedDir, 'settings', def.path)
    if (!existsSync(source)) {
      results.push({ key: def.key, target: def.path, action: 'skipped', reason: '归档中没有该设置', reload: def.reload })
      continue
    }
    const target = join(dshHome, def.path)
    if (!isInside(dshHome, target)) {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: '目标路径越界', reload: def.reload })
      continue
    }
    const buffer = readFileSync(source)
    // a merged registry reports missing paths itself, with workspace titles
    const audit = auditSettingContent(def, buffer, { skipPrefixes: [dshHome], skipPaths: def.merge !== undefined })
    if (!audit.ok) {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: audit.warnings.join('；'), reload: def.reload })
      continue
    }
    if (hasSymlinkInPath(dshHome, target)) {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: '目标路径包含符号链接', reload: def.reload })
      continue
    }
    // registries merge with what this machine already has; documents replace
    let payload = buffer
    let mergeInfo = null
    if (def.merge === 'workspace-registry') {
      const merged = mergeWorkspaceRegistry(existsSync(target) ? readFileSync(target) : null, buffer)
      if (merged.error) {
        results.push({ key: def.key, target: def.path, action: 'failed', reason: merged.error, reload: def.reload })
        continue
      }
      payload = merged.buffer
      mergeInfo = merged.merge ?? null
      audit.warnings.push(...merged.warnings)
    }
    if (dryRun) {
      results.push({ key: def.key, target: def.path, action: 'planned', warnings: audit.warnings, reload: def.reload })
      continue
    }
    try {
      let previous = null
      if (existsSync(target)) {
        previous = join(rollbackDir, 'settings', def.path)
        mkdirSync(dirname(previous), { recursive: true })
        copyFileSync(target, previous)
      }
      const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600
      writeAtomic(target, payload, mode)
      results.push({
        key: def.key,
        target: def.path,
        action: 'restored',
        previous,
        warnings: audit.warnings,
        reload: def.reload,
        label: def.label,
        ...(mergeInfo === null ? {} : { merge: mergeInfo }),
      })
    } catch (error) {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: error.message, reload: def.reload })
    }
  }
  return results
}

/** Roll settings back from rollback/<restoreId>/settings/. */
export function rollbackSettings(dshHome, rollbackDir) {
  const results = []
  for (const def of SETTINGS) {
    const saved = join(rollbackDir, 'settings', def.path)
    if (!existsSync(saved)) continue
    const target = join(dshHome, def.path)
    try {
      writeAtomic(target, readFileSync(saved), statSync(saved).mode & 0o777)
      results.push({ key: def.key, target: def.path, action: 'rolled-back' })
    } catch (error) {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: error.message })
    }
  }
  return results
}

export { writeAtomic }
export function removeQuiet(path) {
  try { rmSync(path, { force: true, recursive: true }) } catch { /* ignore */ }
}
export function isAbsolutePath(value) {
  return typeof value === 'string' && isAbsolute(value)
}