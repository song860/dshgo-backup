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
  { key: 'workspace', path: 'storages/workspace.json', defaultExport: false, defaultRestore: false, reload: 'engine', label: '工作区列表' },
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
export function auditSettingContent(entry, buffer, { skipPrefixes = [], secretsOnly = false } = {}) {
  const warnings = []
  const text = buffer.toString('utf8')
  if (!secretsOnly && entry.path.endsWith('.json')) {
    try {
      JSON.parse(text)
    } catch (error) {
      return { ok: false, warnings: [`无法解析 JSON：${error.message}`] }
    }
  }
  if (secretsOnly) {
    if (/(sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|token\s*[:=]\s*\S{8,})/.test(text)) {
      return { ok: true, warnings: ['文件中出现疑似密钥，备份里会包含它'] }
    }
    return { ok: true, warnings: [] }
  }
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
  if (/(sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|token\s*[:=]\s*\S{8,})/.test(text)) {
    warnings.push('文件中出现疑似密钥，恢复前请自行确认')
  }
  return { ok: true, warnings }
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
    const audit = auditSettingContent(def, buffer, { skipPrefixes: [dshHome] })
    if (!audit.ok) {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: audit.warnings.join('；'), reload: def.reload })
      continue
    }
    if (hasSymlinkInPath(dshHome, target)) {
      results.push({ key: def.key, target: def.path, action: 'failed', reason: '目标路径包含符号链接', reload: def.reload })
      continue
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
      writeAtomic(target, buffer, mode)
      results.push({
        key: def.key,
        target: def.path,
        action: 'restored',
        previous,
        warnings: audit.warnings,
        reload: def.reload,
        label: def.label,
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