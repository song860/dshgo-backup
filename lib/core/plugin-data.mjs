// Plugin run-data backup/restore (7.12).
//
// A native plugin may declare where it keeps its own state in `package.json`:
//
//   "dshGo": {
//     "backup": {
//       "dataDirs": [{ "path": "~/.agentmemory", "exclude": ["logs", "tmp"] }],
//       "npmGlobal": ["@agentmemory/agentmemory@0.9.34"],
//       "service": { "start": ["agentmemory"], "health": "http://127.0.0.1:3111/health" },
//       "secretPaths": ["~/.agentmemory/secret"]
//     }
//   }
//
// Only an installed, registered plugin is asked for this declaration. The archive
// carries data, never commands: on restore the declaration is re-read from the
// plugin on disk, so a modified archive cannot make the CLI run arbitrary
// commands or write outside the home directory.
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { displayPath, isInside, isSafeArchivePath } from './paths.mjs'

export const DEFAULT_PLUGIN_DATA_MAX_BYTES = 200 * 1024 * 1024
export const PLUGIN_DATA_MAX_FILES = 20_000
export const PLUGIN_DATA_MAX_DIRS = 8
export const PLUGIN_DATA_MAX_NPM = 32
export const PLUGIN_DATA_MAX_SECRETS = 32
export const SERVICE_DEFAULT_TIMEOUT_MS = 30_000
const NPM_LS_TIMEOUT_MS = 15_000
const NPM_INSTALL_TIMEOUT_MS = 300_000
const OUTPUT_LIMIT = 1024 * 1024
const FORBIDDEN_ROOTS = ['/proc', '/sys', '/dev', '/data', '/sdcard']
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
function exactVersion(value) {
  if (typeof value !== 'string' || value.length > 256) return false
  const match = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/u.exec(value)
  return !!match && !value.includes('_') && match[1].split('.').every(n => Number.isSafeInteger(Number(n)))
    && !match[2]?.split('.').some(n => /^0\d+$/.test(n))
}
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(message) {
  throw new Error(message)
}

/** `~/x` or an absolute path; relative paths are refused rather than guessed. */
function expandHome(raw, home) {
  if (typeof raw !== 'string' || raw.trim() === '') fail('路径需要非空字符串')
  if (raw.includes('\u0000') || raw.includes('\n')) fail('路径含非法字符')
  const text = raw.trim()
  if (text === '~') return resolve(home)
  if (text.startsWith('~/')) return resolve(home, text.slice(2))
  if (!isAbsolute(text)) fail(`路径必须写绝对路径或 ~/：${text}`)
  return resolve(text)
}

function assertNoSymlink(home, target) {
  const base = resolve(home)
  const rel = relative(base, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) fail(`路径不在 HOME 内：${target}`)
  let current = base
  for (const part of rel.split(sep)) {
    current = join(current, part)
    let info
    try {
      info = lstatSync(current)
    } catch {
      return // a missing tail is created by the restore, not followed
    }
    if (info.isSymbolicLink()) fail(`路径含符号链接，拒绝：${displayPath(current, home)}`)
  }
}

/**
 * Resolve one declared data/secret path. Returns both the absolute path and the
 * portable `~/...` form that goes into the manifest (never the home path itself).
 */
export function resolveDeclaredPath(raw, home) {
  const base = resolve(home)
  const abs = expandHome(raw, base)
  if (!isInside(base, abs)) fail(`路径必须在 HOME 内：${displayPath(abs, base)}`)
  if (abs === base) fail('不能把整个 HOME 当数据目录')
  const rel = relative(base, abs)
  if (rel.split(sep).some((part) => part === '..' || part === '')) fail(`路径非法：${String(raw)}`)
  for (const root of FORBIDDEN_ROOTS) {
    if (abs === root || abs.startsWith(root + sep)) fail(`不允许的路径：${abs}`)
  }
  assertNoSymlink(base, abs)
  return { abs, display: displayPath(abs, base) }
}

function normalizeExcludes(raw) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > 64) fail('exclude 需要字符串数组')
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '' || item.includes('\u0000') || item.includes('\\')) {
      fail('exclude 条目非法')
    }
    let text = item.trim().replace(/^\.\//, '').replace(/\/+$/, '')
    if (text === '' || text.split('/').includes('..') || text.startsWith('/')) fail(`exclude 条目非法：${item}`)
    if (!out.includes(text)) out.push(text)
  }
  return out
}

function normalizeService(raw) {
  if (raw === undefined) return null
  if (!plainObject(raw)) fail('service 需要对象')
  const start = raw.start
  if (!Array.isArray(start) || start.length === 0 || start.length > 8) fail('service.start 需要命令数组')
  const argv = start.map((item) => {
    if (typeof item !== 'string' || item === '' || item.includes('\u0000') || item.includes('\n')) {
      fail('service.start 条目非法')
    }
    return item
  })
  let health = null
  if (raw.health !== undefined) {
    if (typeof raw.health !== 'string') fail('service.health 需要 URL')
    let url
    try { url = new URL(raw.health) } catch { fail('service.health 不是合法 URL') }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('service.health 只支持 http(s)')
    if (!LOOPBACK_HOSTS.has(url.hostname)) fail('service.health 只允许本机地址')
    health = url.toString()
  }
  const timeoutMs = raw.timeoutMs === undefined ? SERVICE_DEFAULT_TIMEOUT_MS : raw.timeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) fail('service.timeoutMs 非法')
  return { start: argv, health, timeoutMs }
}

function normalizeNpmGlobal(raw, requireVersion = false) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > PLUGIN_DATA_MAX_NPM) fail('npmGlobal 需要字符串数组')
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') fail('npmGlobal 条目非法')
    const text = item
    const at = text.lastIndexOf('@')
    const name = at > 0 ? text.slice(0, at) : text
    const version = at > 0 ? text.slice(at + 1) : null
    if (!NPM_NAME_RE.test(name) || (version === null ? requireVersion : !exactVersion(version))) fail('npmGlobal 包名或精确版本非法')
    if (seen.has(name)) fail(`npmGlobal 重复：${name}`)
    seen.add(name)
    out.push({ name, version })
  }
  return out
}

export function pluginNpmPlan(declared, saved) {
  const versions = new Map(normalizeNpmGlobal(saved, true).map(item => [item.name, item.version]))
  return declared.flatMap(({ name, version }) => {
    const selected = versions.get(name) ?? version
    return selected ? [{ name, version: selected }] : []
  })
}

function dataExcludes(path, exclude) {
  // Compose regenerates host-specific state and executables on startup.
  if (path === '~/.agentmemory') return [...exclude, 'bin', 'engine-state.json']
  if (path === '~/.local/share/agentmemory') return [...exclude, 'compose', 'compose-state', 'observability']
  return exclude
}

function privateFile(rel) {
  return rel.split('/').some(part => part === 'secret' || part === '.env')
}

/**
 * Parse and validate `dshGo.backup`. Returns `{ declaration: null }` when the
 * plugin has no declaration, or `{ problem }` when the declaration is malformed
 * (the backup skips that plugin instead of failing the whole run).
 */
export function parsePluginDataDeclaration(pkg) {
  const block = pkg?.dshGo?.backup
  if (block === undefined) return { declaration: null }
  if (!plainObject(block)) return { problem: 'dshGo.backup 不是对象' }
  try {
    const dataDirs = []
    if (block.dataDirs !== undefined) {
      if (!Array.isArray(block.dataDirs) || block.dataDirs.length > PLUGIN_DATA_MAX_DIRS) fail('dataDirs 需要数组')
      for (const item of block.dataDirs) {
        const raw = typeof item === 'string' ? item : (plainObject(item) ? item.path : null)
        if (raw === null) fail('dataDirs 条目缺少 path')
        dataDirs.push({ path: raw, exclude: normalizeExcludes(typeof item === 'string' ? undefined : item.exclude) })
      }
    }
    const npmGlobal = normalizeNpmGlobal(block.npmGlobal)
    const service = normalizeService(block.service)
    const secretPaths = []
    if (block.secretPaths !== undefined) {
      if (!Array.isArray(block.secretPaths) || block.secretPaths.length > PLUGIN_DATA_MAX_SECRETS) fail('secretPaths 需要数组')
      for (const item of block.secretPaths) {
        if (typeof item !== 'string' || item.trim() === '') fail('secretPaths 条目非法')
        secretPaths.push(item)
      }
    }
    if (dataDirs.length === 0 && npmGlobal.length === 0 && service === null) {
      return { problem: 'dshGo.backup 没有 dataDirs/npmGlobal/service' }
    }
    return { declaration: { dataDirs, npmGlobal, service, secretPaths } }
  } catch (error) {
    return { problem: String(error.message) }
  }
}

/** Read the declaration of an installed plugin package directory. */
export function declarationOfPluginDir(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return parsePluginDataDeclaration(pkg)
  } catch {
    return { problem: '插件 package.json 无法读取' }
  }
}

function exclusionMatches(rel, excludes) {
  return excludes.some((entry) => rel === entry || rel.startsWith(`${entry}/`))
}

function secretMatches(abs, secrets) {
  for (const secret of secrets) {
    if (abs === secret || abs.startsWith(secret + sep)) return true
  }
  return false
}

/**
 * Walk one data directory without following symlinks and without crossing a
 * secret path. Excludes are relative prefixes; a bare `logs` covers the whole
 * subtree, `*.log` is NOT a glob.
 */
function walkDataDir({ abs, display, excludes, secrets, maxBytes }) {
  const files = []
  const skipped = []
  let bytes = 0
  const visit = (dir, rel) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch {
      skipped.push({ path: rel === '' ? display : `${display}/${rel}`, reason: 'unreadable' })
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      const full = join(dir, entry.name)
      if (!isSafeArchivePath(childRel)) {
        skipped.push({ path: `${display}/${childRel}`, reason: 'unsafe-name' })
        continue
      }
      if (display === '~/.agentmemory' && /^compose-\d+\.log$/.test(childRel)) continue
      if (exclusionMatches(childRel, excludes)) continue
      if (privateFile(childRel) || secretMatches(full, secrets)) {
        skipped.push({ path: `${display}/${childRel}`, reason: 'secret' })
        continue
      }
      let info
      try { info = lstatSync(full) } catch {
        skipped.push({ path: `${display}/${childRel}`, reason: 'unreadable' })
        continue
      }
      if (info.isSymbolicLink()) {
        skipped.push({ path: `${display}/${childRel}`, reason: 'symlink' })
        continue
      }
      if (info.isDirectory()) {
        visit(full, childRel)
        continue
      }
      if (!info.isFile()) {
        skipped.push({ path: `${display}/${childRel}`, reason: 'special' })
        continue
      }
      if (files.length >= PLUGIN_DATA_MAX_FILES) fail(`插件数据文件超过 ${PLUGIN_DATA_MAX_FILES} 个`)
      bytes += info.size
      if (bytes > maxBytes) fail('插件数据超过大小上限')
      files.push({ rel: childRel, from: full, bytes: info.size })
    }
  }
  visit(abs, '')
  return { files, bytes, skipped }
}

/**
 * Copy declared plugin data into staging. One entry per plugin that actually has
 * at least one existing data directory. Throws per plugin on size/limit errors;
 * the caller catches and reports it as a skipped plugin.
 */
export function collectPluginData({ home, plugins, staging, maxBytes = DEFAULT_PLUGIN_DATA_MAX_BYTES, run = spawnSync }) {
  const base = resolve(home)
  const entries = []
  const warnings = []
  const skippedPlugins = []
  let bytes = 0
  let files = 0
  for (const plugin of plugins) {
    const parsed = plugin.declaration ?? declarationOfPluginDir(plugin.sourcePath)
    if (parsed.problem !== undefined) {
      skippedPlugins.push({ plugin: plugin.name, reason: parsed.problem })
      continue
    }
    if (parsed.declaration === null) continue
    const declaration = parsed.declaration
    const secretAbs = []
    try {
      for (const raw of declaration.secretPaths) secretAbs.push(resolveDeclaredPath(raw, base).abs)
    } catch (error) {
      skippedPlugins.push({ plugin: plugin.name, reason: `secretPaths：${error.message}` })
      continue
    }
    const entry = {
      plugin: plugin.name,
      safeName: plugin.safeName,
      version: plugin.version ?? null,
      bytes: 0,
      files: 0,
      dirs: [],
    }
    const pluginSkipped = []
    try {
      for (let index = 0; index < declaration.dataDirs.length; index++) {
        const dir = declaration.dataDirs[index]
        const resolved = resolveDeclaredPath(dir.path, base)
        let info
        try { info = lstatSync(resolved.abs) } catch {
          pluginSkipped.push({ path: resolved.display, reason: 'missing' })
          continue
        }
        if (!info.isDirectory()) {
          pluginSkipped.push({ path: resolved.display, reason: 'not-directory' })
          continue
        }
        const walked = walkDataDir({
          abs: resolved.abs, display: resolved.display, excludes: dataExcludes(resolved.display, dir.exclude),
          secrets: secretAbs, maxBytes: maxBytes - entry.bytes,
        })
        if (walked.files.length === 0) {
          pluginSkipped.push({ path: resolved.display, reason: walked.skipped.length > 0 ? walked.skipped[0].reason : 'empty' })
          continue
        }
        const prefix = `plugin-data/${plugin.safeName}/${entry.dirs.length}`
        for (const file of walked.files) {
          const target = join(staging, prefix, file.rel)
          mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 })
          copyFileSync(file.from, target)
          chmodSync(target, 0o600)
          if (statSync(target).size !== file.bytes) fail(`复制时文件发生变化：${resolved.display}/${file.rel}`)
        }
        entry.dirs.push({
          path: resolved.display,
          prefix,
          bytes: walked.bytes,
          files: walked.files.length,
          skipped: walked.skipped.length,
        })
        entry.bytes += walked.bytes
        entry.files += walked.files.length
        for (const item of walked.skipped) pluginSkipped.push(item)
      }
    } catch (error) {
      rmSync(join(staging, 'plugin-data', plugin.safeName), { recursive: true, force: true })
      skippedPlugins.push({ plugin: plugin.name, reason: error.message })
      if (error.code === 'ENOSPC') throw error
      continue
    }
    if (entry.dirs.length === 0) {
      // A declared-but-never-used directory is normal, not a partial backup:
      // only a real problem (unreadable, oversized, bad path) is reported.
      const benign = pluginSkipped.length > 0
        && pluginSkipped.every((item) => ['missing', 'empty', 'not-directory'].includes(item.reason))
      if (!benign) {
        skippedPlugins.push({
          plugin: plugin.name,
          reason: pluginSkipped[0]?.reason ?? '没有可备份的数据',
        })
      }
      continue
    }
    if (pluginSkipped.some((item) => item.reason === 'symlink')) {
      warnings.push(`插件 ${plugin.name} 的数据里有符号链接，已跳过（不跟随）`)
    }
    if (declaration.npmGlobal.length) {
      const { rows } = npmGlobalRows(declaration.npmGlobal, { run })
      entry.npmGlobal = rows.filter(row => exactVersion(row.current)).map(row => `${row.name}@${row.current}`)
      if (entry.npmGlobal.length !== rows.length) warnings.push(`插件 ${plugin.name} 部分 npm 版本未查到，恢复时仅使用声明中的精确版本`)
    }
    entries.push(entry)
    bytes += entry.bytes
    files += entry.files
  }
  return { entries, files, bytes, skippedPlugins, warnings }
}

/** Manifest-side shape check; every plugin-data file must belong to one entry. */
export function assertPluginDataManifest(manifest, files) {
  if (manifest.pluginData === undefined) return
  const allFiles = files instanceof Set ? [...files] : files
  if (!Array.isArray(manifest.pluginData)) fail('manifest 缺少 pluginData')
  const dataPlugins = new Set()
  const pluginNames = new Set((manifest.plugins ?? []).map((entry) => entry?.name))
  const safeNames = new Set()
  const claimed = new Set()
  for (const [index, entry] of manifest.pluginData.entries()) {
    if (!plainObject(entry)) fail(`插件数据条目不是对象（第 ${index + 1} 项）`)
    if (typeof entry.plugin !== 'string' || entry.plugin === '') fail('插件数据条目缺少 plugin')
    if (!pluginNames.has(entry.plugin)) fail(`插件数据不属于任何已登记插件：${entry.plugin}`)
    if (typeof entry.safeName !== 'string' || !isSafeArchivePath(entry.safeName) || entry.safeName.includes('/')) {
      fail(`插件数据 safeName 非法：${entry.plugin}`)
    }
    if (safeNames.has(entry.safeName)) fail(`插件数据 safeName 重复：${entry.safeName}`)
    safeNames.add(entry.safeName)
    if (dataPlugins.has(entry.plugin)) fail('插件数据重复')
    dataPlugins.add(entry.plugin)
    normalizeNpmGlobal(entry.npmGlobal, true)
    if (!countField(entry.bytes) || !countField(entry.files)) fail(`插件数据计数非法：${entry.plugin}`)
    if (!Array.isArray(entry.dirs) || entry.dirs.length === 0) fail(`插件数据缺少目录：${entry.plugin}`)
    for (const [dirIndex, dir] of entry.dirs.entries()) {
      if (!plainObject(dir)) fail(`插件数据目录条目非法：${entry.plugin}`)
      if (typeof dir.path !== 'string' || dir.path === '' || dir.path === '~') fail(`插件数据目录路径非法：${entry.plugin}`)
      const prefix = `plugin-data/${entry.safeName}/${dirIndex}`
      if (dir.prefix !== prefix) fail(`插件数据目录前缀非法：${dir.path}`)
      if (!countField(dir.bytes) || !countField(dir.files)) fail(`插件数据目录计数非法：${dir.path}`)
    }
    let fileSum = 0
    for (const dir of entry.dirs) {
      const count = allFiles.filter((path) => path.startsWith(`${dir.prefix}/`)).length
      if (count !== dir.files) fail(`插件数据文件数与清单不符：${dir.path}`)
      fileSum += count
    }
    if (fileSum !== entry.files) fail(`插件数据文件总数与清单不符：${entry.plugin}`)
    for (const path of files) {
      if (!path.startsWith(`plugin-data/${entry.safeName}/`)) continue
      if (!entry.dirs.some((dir) => path.startsWith(`${dir.prefix}/`))) {
        fail(`插件数据文件不属于任何目录：${path}`)
      }
      if (claimed.has(path)) fail(`插件数据文件重复登记：${path}`)
      claimed.add(path)
    }
  }
  for (const path of allFiles) {
    if (path.startsWith('plugin-data/') && !claimed.has(path)) {
      fail(`插件数据文件不属于任何条目：${path}`)
    }
  }
}

function countField(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function uniqueBackupPath(target, stamp) {
  const base = `${target}.bak-${stamp}`
  let candidate = base
  for (let i = 1; existsSync(candidate); i++) candidate = `${base}-${i}`
  return candidate
}

/**
 * Restore one plugin's data. `declaration` must come from the installed plugin,
 * not from the archive; a directory that the plugin no longer declares is
 * skipped (the user may have edited its package.json).
 */
export function restorePluginData({ home, entry, extractionDir, extractionFiles, declaration, stamp }) {
  const base = resolve(home)
  const rows = []
  let restored = 0
  let restoredFiles = 0
  let restoredBytes = 0
  let failed = 0
  const declared = []
  try {
    for (const dir of declaration.dataDirs) declared.push(resolveDeclaredPath(dir.path, base))
  } catch (error) {
    return {
      rows: [{ path: null, action: 'failed', reason: error.message }],
      restored: 0, files: 0, bytes: 0, failed: 1,
    }
  }
  const filesByPath = new Map(extractionFiles.map((file) => [file.path, file]))
  for (const dir of entry.dirs) {
    const match = declared.find((candidate) => candidate.display === dir.path)
    const row = {
      plugin: entry.plugin, path: dir.path, files: 0, bytes: 0,
      backupPath: null, action: 'failed', reason: null,
    }
    if (match === undefined) {
      row.action = 'skipped'
      row.reason = '插件声明里已没有这个目录'
      rows.push(row)
      continue
    }
    let backupPath = null
    let created = false
    try {
      const target = match.abs
      if (existsSync(target)) {
        const info = lstatSync(target)
        if (info.isSymbolicLink()) fail('目标是符号链接，拒绝写入')
        backupPath = uniqueBackupPath(target, stamp)
        renameSync(target, backupPath)
        row.backupPath = backupPath
      }
      mkdirSync(target, { recursive: true, mode: 0o700 })
      created = true
      for (const [path, file] of filesByPath) {
        if (!path.startsWith(`${dir.prefix}/`)) continue
        const rel = path.slice(dir.prefix.length + 1)
        if (rel === '' || !isSafeArchivePath(rel)) fail(`归档内的数据路径非法：${path}`)
        if (privateFile(rel) || exclusionMatches(rel, dataExcludes(dir.path, []))) continue
        const destination = join(target, rel)
        if (!isInside(target, destination)) fail(`归档内的数据路径越界：${path}`)
        mkdirSync(join(destination, '..'), { recursive: true, mode: 0o700 })
        copyFileSync(join(extractionDir, path), destination)
        chmodSync(destination, 0o600)
        if (statSync(destination).size !== file.bytes) fail(`恢复后大小不符：${path}`)
        row.files++
        row.bytes += file.bytes
      }
      row.action = 'restored'
      restored++
      restoredFiles += row.files
      restoredBytes += row.bytes
    } catch (error) {
      if (created) {
        try { rmSync(join(match.abs), { recursive: true, force: true }) } catch { /* best effort */ }
      }
      if (backupPath !== null) {
        try { renameSync(backupPath, match.abs) } catch { row.reason = `${error.message}；原目录未能还原：${backupPath}` }
      }
      row.action = 'failed'
      row.reason = row.reason ?? error.message
      failed++
    }
    rows.push(row)
  }
  return { rows, restored, files: restoredFiles, bytes: restoredBytes, failed }
}

// --- npm global packages ----------------------------------------------------

function runCommand(run, command, args, timeoutMs) {
  try {
    const result = run(command, args, {
      encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
    })
    const output = `${result?.stdout ?? ''}${result?.stderr ?? ''}`
    if (output.length > OUTPUT_LIMIT) return { ok: false, error: 'output-limit' }
    if (!result || result.status !== 0 || result.error) return { ok: false, error: 'command-failed' }
    return { ok: true, stdout: String(result.stdout ?? '') }
  } catch {
    return { ok: false, error: 'command-failed' }
  }
}

/**
 * Compare the declared npm globals with what this host has. Installed-but-
 * different versions are reported as `different` and never replaced.
 */
export function npmGlobalRows(list, { run = spawnSync } = {}) {
  const rows = list.map((item) => ({
    name: item.name, version: item.version, installed: false, current: null, status: 'unknown',
  }))
  const result = runCommand(run, 'npm', ['ls', '-g', '--depth=0', '--json'], NPM_LS_TIMEOUT_MS)
  if (!result.ok) {
    for (const row of rows) row.status = 'unknown'
    return { rows, probe: { ok: false } }
  }
  let data
  try { data = JSON.parse(result.stdout) } catch { return { rows, probe: { ok: false } } }
  const dependencies = plainObject(data?.dependencies) ? data.dependencies : {}
  for (const row of rows) {
    const found = Object.hasOwn(dependencies, row.name) ? dependencies[row.name] : undefined
    if (found === undefined || found?.missing === true) {
      row.status = 'missing'
      continue
    }
    row.installed = true
    row.current = typeof found.version === 'string' ? found.version : null
    row.status = row.current === row.version ? 'installed' : 'different'
  }
  return { rows, probe: { ok: true } }
}

/**
 * Install only the rows marked `missing`; exact `name@version`, argv array.
 *
 * npm can exit 0 while the global tree still lacks the package (a broken
 * prefix, a half-written install, a registry that served something else), so
 * the result is confirmed with one re-probe. A package that does not show up is
 * reported as failed instead of "installed" — the contradiction the panel used
 * to show for a missing AgentMemory.
 */
export function installNpmGlobals(rows, { run = spawnSync } = {}) {
  const results = []
  const attempted = []
  let installed = 0
  let failed = 0
  for (const row of rows) {
    if (row.status !== 'missing' || !exactVersion(row.version)) continue
    const result = runCommand(run, 'npm', ['install', '-g', `${row.name}@${row.version}`], NPM_INSTALL_TIMEOUT_MS)
    attempted.push({ row, ok: result.ok, error: result.error })
    results.push({ ...row, action: result.ok ? 'installed' : 'failed', error: result.ok ? null : result.error })
    if (result.ok) installed++
    else failed++
  }
  if (attempted.length === 0) return { results, installed, failed, probe: { ok: true } }
  const confirmed = npmGlobalRows(attempted.map(({ row }) => ({ name: row.name, version: row.version })), { run })
  for (let index = 0; index < attempted.length; index++) {
    const { row, ok, error } = attempted[index]
    if (!ok) continue
    const fresh = confirmed.rows[index]
    const merged = { ...results[index] }
    if (!confirmed.probe.ok) {
      // an unreadable confirmation cannot overturn a successful command
      merged.unverified = true
      results[index] = merged
      continue
    }
    merged.installed = fresh.installed
    merged.current = fresh.current
    merged.status = fresh.status
    if (fresh.status !== 'installed') {
      merged.action = 'failed'
      merged.error = fresh.status === 'different' ? 'version-mismatch' : 'not-registered'
      installed--
      failed++
    }
    results[index] = merged
  }
  return { results, installed, failed, probe: confirmed.probe }
}

// --- service ----------------------------------------------------------------

/**
 * Known startup symptoms, in the order they are checked. A service that never
 * answers its health URL usually printed the reason before going quiet; the
 * panel gets that cause instead of a bare timeout. Only these fixed phrases
 * leave the module — third-party output can carry paths, tokens and versions.
 */
const SERVICE_SYMPTOMS = [
  [/curl: (?:command )?not found|\bcurl: not found/i, '缺少运行依赖（curl 等命令找不到）'],
  [/cannot find module|MODULE_NOT_FOUND/i, '服务依赖没有安装完整'],
  [/EADDRINUSE|address already in use|port .* in use/i, '端口被占用'],
  [/permission denied|\bEACCES\b|\bEPERM\b/i, '权限不足'],
  [/iii-engine|engine (?:is )?(?:missing|not found)|has not been built/i, '运行时组件缺失（可能需要先安装 iii-engine）'],
]

/** Returns a short, fixed explanation for a known startup symptom, or null. */
export function serviceFailureHint(text) {
  const value = typeof text === 'string' ? text : ''
  if (value === '') return null
  for (const [pattern, hint] of SERVICE_SYMPTOMS) {
    if (pattern.test(value)) return hint
  }
  return null
}

function readLogTail(path, limit = 8192) {
  try {
    const text = readFileSync(path, 'utf8')
    return text.slice(-limit)
  } catch {
    return ''
  }
}

/**
 * Start a declared service and poll its loopback health URL. A started process
 * without a health URL is reported as started but unverified; a timeout is a
 * report, never a rollback of the restored data.
 *
 * When `logPath` is given the child's stdout/stderr go straight there (an fd,
 * not a pipe: a detached service outlives this process), and a failed start
 * reports the classified cause plus that path. A child that exits is reported
 * at once instead of waiting out the health deadline.
 */
export async function startPluginService(service, {
  spawnImpl = spawn, fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
  now = Date.now, logPath = null, readTail = readLogTail,
} = {}) {
  if (service === null) return { ok: true, started: false, health: null, logPath: null }
  let exit = null
  let fd = null
  let child = null
  try {
    if (logPath !== null) {
      mkdirSync(join(logPath, '..'), { recursive: true })
      fd = openSync(logPath, 'a', 0o600)
    }
    child = spawnImpl(service.start[0], service.start.slice(1), {
      detached: true,
      stdio: fd === null ? 'ignore' : ['ignore', fd, fd],
      env: process.env,
    })
    // a missing binary emits 'error' after spawn returns; without a listener that
    // would be an uncaught exception and take the restore job down with it
    if (child && typeof child.on === 'function') {
      child.on('error', () => {})
      child.on('exit', (code, signal) => { exit = { code, signal } })
    }
    if (child?.unref) child.unref()
    if (child?.error || child?.status === 1) return { ok: false, started: false, reason: '服务启动命令失败', logPath }
  } catch {
    return { ok: false, started: false, reason: '无法启动服务', logPath }
  } finally {
    // the child holds its own copy of the descriptor
    if (fd !== null) { try { closeSync(fd) } catch { /* already closed */ } }
  }
  const cause = () => (logPath === null ? null : serviceFailureHint(readTail(logPath)))
  if (service.health === null) return { ok: true, started: true, health: null, logPath }
  const deadline = now() + service.timeoutMs
  let lastError = null
  // a child may exit while a health check or a sleep is in flight, so the exit
  // flag is read again after every await instead of only at the loop top
  const exited = () => exit !== null && {
    ok: false, started: false, health: 'exited', exitCode: exit.code ?? null, signal: exit.signal ?? null,
    reason: `服务进程已退出（代码 ${exit.code ?? '未知'}）`, detail: cause(), logPath,
  }
  while (now() < deadline) {
    const gone = exited()
    if (gone) return gone
    try {
      const response = await fetchImpl(service.health, { signal: AbortSignal.timeout(1500) })
      if (response.ok) return { ok: true, started: true, health: 'ok', logPath }
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error?.name === 'TimeoutError' ? '健康检查超时' : '健康检查失败'
    }
    const goneAfterProbe = exited()
    if (goneAfterProbe) return goneAfterProbe
    await sleep(2000)
  }
  const goneBeforeTimeout = exited()
  if (goneBeforeTimeout) return goneBeforeTimeout
  return {
    ok: false, started: true, health: 'timeout', reason: lastError ?? '健康检查超时',
    detail: cause() ?? '服务没有在时限内就绪', logPath,
  }
}

// --- panel estimate ---------------------------------------------------------

/**
 * Count declared directories and their on-disk size for the scope view, without
 * hashing or copying. Bounded so opening the panel never walks a huge tree.
 */
export function pluginDataTotals(home, plugins) {
  const base = resolve(home)
  let count = 0
  let bytes = 0
  let truncated = false
  let files = 0
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    const parsed = plugin.pkg ? parsePluginDataDeclaration(plugin.pkg) : declarationOfPluginDir(plugin.sourcePath)
    if (parsed.declaration === null || parsed.problem !== undefined) continue
    count++
    for (const dir of parsed.declaration.dataDirs) {
      let resolved
      try { resolved = resolveDeclaredPath(dir.path, base) } catch { continue }
      let info
      try { info = lstatSync(resolved.abs) } catch { continue }
      if (!info.isDirectory()) continue
      const stack = [resolved.abs]
      const excludes = dataExcludes(resolved.display, dir.exclude)
      const privatePaths = parsed.declaration.secretPaths.map(path => expandHome(path, base))
      while (stack.length > 0) {
        const current = stack.pop()
        let entries
        try { entries = readdirSync(current, { withFileTypes: true }) } catch { continue }
        for (const entry of entries) {
          const full = join(current, entry.name)
          const rel = relative(resolved.abs, full)
          if (privateFile(rel) || secretMatches(full, privatePaths) || exclusionMatches(rel, excludes)) continue
          if (resolved.display === '~/.agentmemory' && /^compose-\d+\.log$/.test(rel)) continue
          if (entry.isSymbolicLink()) continue
          if (entry.isDirectory()) { stack.push(full); continue }
          if (!entry.isFile()) continue
          files++
          if (files > 5000) { truncated = true; break }
          try { bytes += statSync(full).size } catch { /* gone */ }
        }
        if (truncated) break
      }
      if (truncated) break
    }
    if (truncated) break
  }
  return { count, bytes, truncated }
}
