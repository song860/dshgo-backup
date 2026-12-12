// Host-side settings: whitelist, read-only audit, atomic restore with rollback.
// App-private settings (theme, pets, voice...) live in Flutter and are out of reach.
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { sanitizeSetting, suspiciousContent } from './settings-privacy.mjs'
import { sha256Buffer } from './manifest.mjs'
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
  { key: 'profile-patch', group: 'engine', path: `profiles/${PROFILE}/cordis.patch.yml`, defaultExport: true, defaultRestore: false, reload: 'engine', label: '引擎渠道与预设' },
  { key: 'root-patch', group: 'engine', path: 'cordis.patch.yml', defaultExport: false, defaultRestore: false, reload: 'engine', label: '全局配置补丁' },
  { key: 'mcp', group: 'engine', path: 'mcp-servers.json', defaultExport: false, defaultRestore: false, reload: 'engine', label: 'MCP 服务' },
  // the registry is state, not a document: restoring it merges (see mergeWorkspaceRegistry)
  { key: 'workspace', path: 'storages/workspace.json', defaultExport: true, defaultRestore: false, reload: 'engine', label: '工作区列表', merge: 'workspace-registry' },
  // companion mood/memories are written by the app, so a silent overwrite is surprising:
  // backed up by default, restored only when asked for explicitly
  { key: 'companion', path: 'companion/state.json', defaultExport: true, defaultRestore: false, reload: 'app', label: '伙伴状态' },
  { key: 'agents-home', base: 'home', group: 'preferences', path: '.agents/AGENTS.md', defaultExport: true, defaultRestore: false, reload: 'next-session', label: '个人偏好' },
  { key: 'agents-local', base: 'home', group: 'preferences', path: '.agents/AGENTS.local.md', defaultExport: true, defaultRestore: false, reload: 'next-session', label: '本地偏好' },
].map(entry => ({ base: 'dshHome', group: 'settings', ...entry }))

export const SETTING_BY_KEY = new Map(SETTINGS.map((entry) => [entry.key, entry]))

export function settingsForExport(keys, kinds) {
  if (keys === undefined) return SETTINGS.filter(entry => kinds === undefined ? entry.defaultExport : kinds.includes(entry.group))
  return keys.map(key => {
    const entry = SETTING_BY_KEY.get(key)
    if (!entry) throw new Error('未知设置项（请查看 --help 的设置白名单）')
    return entry
  })
}

export function settingsForRestore(keys) {
  if (keys === undefined) return SETTINGS.filter(entry => entry.defaultRestore)
  return settingsForExport(keys)
}

export function settingArchivePath(entry) {
  return `settings/${entry.base === 'home' ? '_home/' : ''}${entry.path}`
}

/** Recognized credentials are filtered in memory before staging writes. */
export function exportSettings(dshHome, stagingDir, keys, { home = homedir(), kinds, report = [] } = {}) {
  const out = []
  for (const entry of settingsForExport(keys, kinds)) {
    const root = entry.base === 'home' ? home : dshHome
    const source = join(root, entry.path)
    try {
      if (hasSymlinkInPath(root, source)) throw new Error('路径包含符号链接，需手动迁移')
      const stat = lstatSync(source)
      if (!stat.isFile()) throw new Error('不是普通文件，需手动迁移')
      if (stat.size > 4 * 1024 * 1024) throw new Error('设置文件超过 4 MiB，需手动迁移')
      const cleaned = sanitizeSetting(entry, readFileSync(source))
      const path = settingArchivePath(entry)
      const target = join(stagingDir, path)
      mkdirSync(dirname(target), { recursive: true })
      writeAtomic(target, cleaned.buffer, 0o600)
      out.push({ key: entry.key, base: entry.base, target: entry.path, path,
        bytes: cleaned.buffer.length, reload: entry.reload, label: entry.label,
        risk: entry.defaultRestore ? 'low' : 'high', sanitized: cleaned.sanitized,
        warnings: cleaned.sanitized ? ['已移除凭据；恢复后请单独配置认证信息'] : [],
      })
    } catch (error) {
      if (error.code === 'ENOENT') continue
      report.push({ key: entry.key, label: entry.label, action: 'skipped', reason: error.safeReason ?? (error.message.startsWith('路径包含') || error.message.startsWith('不是普通') || error.message.startsWith('设置文件超过') ? error.message : '无法安全读取或处理，需手动迁移') })
    }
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
      return { ok: false, warnings: ['无法解析 JSON，请检查该设置文件'] }
    }
  }
  if (!skipPaths) {
    const absPaths = text.match(/(?:^|[\s"':=])(\/[A-Za-z0-9._@/-]+)/g) ?? []
    const checked = new Set()
    for (const raw of absPaths) {
      const candidate = raw.replace(/^[\s"':=]/, '')
      if (checked.has(candidate) || candidate.length > 200) continue
      // `https://host/path` reaches this regex as `//host/path`: a URL is not a
      // local path that has to exist
      if (candidate.startsWith('//')) continue
      checked.add(candidate)
      // the engine install and this machine's DSH_HOME are expected to move around
      if (candidate.startsWith('/opt/') || skipPrefixes.some((prefix) => candidate.startsWith(prefix))) continue
      if (!existsSync(candidate)) warnings.push(`引用的路径不存在：${candidate}`)
      if (checked.size >= 8) break
    }
  }
  if (suspiciousContent(text)) {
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
    return { error: '归档中的工作区登记无法解析，请检查 JSON 格式' }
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
    return { error: '本机工作区登记无法解析，未覆盖；请检查 JSON 格式' }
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
export function restoreSettings({ dshHome, home = homedir(), extractedDir, settings, rollbackDir, allowEngine = false, allowPreferences = false, allowSettings = false, dryRun = false, onBeforeWrite = () => {} }) {
  const results = []
  for (const entry of settings) {
    const def = SETTING_BY_KEY.get(entry.key ?? entry.target)
    const row = { key: def?.key ?? entry.key, target: def?.path ?? entry.target, base: def?.base, reload: def?.reload }
    if (!def) { results.push({ ...row, action: 'skipped', reason: '未知设置项' }); continue }
    const path = settingArchivePath(def)
    if ((entry.base !== undefined && entry.base !== def.base) || entry.target !== def.path || (entry.path !== undefined && entry.path !== path) || (def.base === 'home' && entry.base !== 'home')) {
      results.push({ ...row, action: 'failed', reason: '设置目标与本机白名单不符' }); continue
    }
    const allowed = def.group === 'engine' ? allowEngine : def.group === 'preferences' ? allowPreferences : (def.defaultRestore || allowSettings || allowEngine)
    const root = def.base === 'home' ? home : dshHome
    const source = join(extractedDir, path), target = join(root, def.path)
    try {
      if (!isInside(root, target) || hasSymlinkInPath(root, target)) throw new Error('目标路径越界或包含符号链接')
      if (!isInside(extractedDir, source) || hasSymlinkInPath(extractedDir, source)) throw new Error('归档设置路径不安全')
      if (!existsSync(source)) { results.push({ ...row, action: 'skipped', reason: '归档中没有该设置' }); continue }
      if (!allowed) { results.push({ ...row, action: 'skipped', reason: def.group === 'engine' ? '引擎配置需 --allow-engine' : '风险较高，需显式确认恢复', }); continue }
      if (!lstatSync(source).isFile()) throw new Error('归档设置不是普通文件')
      if (statSync(source).size > 4 * 1024 * 1024) throw new Error('归档设置超过 4 MiB，需手动迁移')
      const buffer = readFileSync(source)
      const audit = auditSettingContent(def, buffer, { skipPrefixes: [dshHome, home], skipPaths: def.merge !== undefined })
      if (!audit.ok) throw new Error(audit.warnings.join('；'))
      // Parse engine YAML as well; never return parser text containing file contents.
      let payload = def.group === 'engine' ? sanitizeSetting(def, buffer).buffer : buffer
      let mergeInfo = null
      if (def.merge === 'workspace-registry') {
        const merged = mergeWorkspaceRegistry(existsSync(target) ? readFileSync(target) : null, buffer)
        if (merged.error) throw new Error(merged.error)
        payload = merged.buffer; mergeInfo = merged.merge ?? null; audit.warnings.push(...merged.warnings)
      }
      if (dryRun) { results.push({ ...row, action: 'planned', warnings: audit.warnings }); continue }
      let previous = null
      if (existsSync(target)) {
        if (!lstatSync(target).isFile()) throw new Error('现有目标不是普通文件')
        if (statSync(target).size > 4 * 1024 * 1024) throw new Error('现有设置超过 4 MiB，需手动保存原副本')
        previous = join(rollbackDir, path)
        if (hasSymlinkInPath(rollbackDir, previous)) throw new Error('回滚路径包含符号链接')
        mkdirSync(dirname(previous), { recursive: true })
        // Exclusive creation protects an earlier rollback snapshot on retries.
        const fd = openSync(previous, 'wx', 0o600)
        try { writeSync(fd, readFileSync(target)); fsyncSync(fd) } finally { closeSync(fd) }
      }
      onBeforeWrite({ ...row, previous, backupSaved: previous !== null, action: 'prepared', sha256: sha256Buffer(payload), bytes: payload.length })
      writeAtomic(target, payload, existsSync(target) ? statSync(target).mode & 0o777 : 0o600)
      results.push({ ...row, action: 'restored', previous, backupSaved: previous !== null, label: def.label, warnings: audit.warnings, sha256: sha256Buffer(payload), bytes: payload.length, ...(mergeInfo === null ? {} : { merge: mergeInfo }) })
    } catch (error) {
      results.push({ ...row, action: 'failed', reason: error.safeReason ?? (error.code ? `设置读写失败（${error.code}），请检查权限和原副本` : error.message) })
    }
  }
  return results
}

/** Rollback uses the same fixed roots and rejects links, including for preferences. */
export function rollbackSettings(dshHome, rollbackDir, { home = homedir() } = {}) {
  const results = []
  for (const def of SETTINGS) {
    const saved = join(rollbackDir, settingArchivePath(def))
    if (!existsSync(saved)) continue
    const root = def.base === 'home' ? home : dshHome
    const target = join(root, def.path)
    try {
      if (!isInside(root, target) || hasSymlinkInPath(root, target) || hasSymlinkInPath(rollbackDir, saved)) throw new Error('回滚路径越界或包含符号链接')
      writeAtomic(target, readFileSync(saved), statSync(saved).mode & 0o777)
      results.push({ key: def.key, target: def.path, action: 'rolled-back' })
    } catch {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: '回滚失败，请检查路径和原副本' })
    }
  }
  return results
}

/**
 * Roll one setting back by key. `previous` is the snapshot path recorded in the
 * restore ledger; `null` means the restore created the file (remove it). The
 * caller has already proved the target still equals the restored digest.
 */
export function rollbackSettingSnapshot(dshHome, { key, previous = null }, { home = homedir(), rollbackDir } = {}) {
  const def = SETTING_BY_KEY.get(key)
  if (def === undefined) return { key, action: 'failed', reason: '未知设置项' }
  const root = def.base === 'home' ? home : dshHome
  const target = join(root, def.path)
  try {
    if (!isInside(root, target) || hasSymlinkInPath(root, target)) throw new Error('回滚目标越界或包含符号链接')
    if (typeof previous === 'string' && previous !== '') {
      if (rollbackDir !== undefined && (!isInside(rollbackDir, previous) || hasSymlinkInPath(rollbackDir, previous))) {
        throw new Error('回滚原副本路径不安全')
      }
      if (!existsSync(previous) || !lstatSync(previous).isFile()) throw new Error('回滚原副本不存在')
      writeAtomic(target, readFileSync(previous), statSync(previous).mode & 0o777)
      return { key, target: def.path, action: 'rolled-back' }
    }
    let stat
    try {
      stat = lstatSync(target)
    } catch (error) {
      if (error.code === 'ENOENT') return { key, target: def.path, action: 'missing' }
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('目标不是普通文件')
    rmSync(target)
    return { key, target: def.path, action: 'removed' }
  } catch (error) {
    return { key, target: def.path, action: 'failed', reason: error.message }
  }
}

export { writeAtomic }
export function removeQuiet(path) {
  try { rmSync(path, { force: true, recursive: true }) } catch { /* ignore */ }
}
export function isAbsolutePath(value) {
  return typeof value === 'string' && isAbsolute(value)
}