// Backup manifest: creation, hashing and structural verification.
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { FORMAT, FORMAT_VERSION, SESSION_HEADER_VERSION, isSafeArchivePath } from './paths.mjs'

export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const SHA256_RE = /^[0-9a-f]{64}$/
const WORKSPACE_KEY_RE = /^w[0-9]+$/

/**
 * Versioned whitelist: the single source of truth for what an archive may
 * contain. Three consumers must agree — manifest validation (isAllowedPath),
 * the entry-shape check (verifyArchiveShape) and the export directory list
 * (archiveRootsFor) — so they all derive from this table. The reader picks the
 * list of the version it is reading: a v1 archive must never smuggle a
 * `workspace/` member past the check. Adding a prefix means bumping
 * FORMAT_VERSION and adding a row here; hard-coding a second list anywhere
 * fails `test/synthetic.mjs`.
 */
const PREFIXES_BY_VERSION = new Map([
  [1, ['sessions/', 'settings/', 'plugins/']],
  [2, ['sessions/', 'settings/', 'workspace/', 'plugins/']],
])
export const READABLE_FORMAT_VERSIONS = [...PREFIXES_BY_VERSION.keys()]

export function prefixesForVersion(version) {
  const prefixes = PREFIXES_BY_VERSION.get(version)
  if (prefixes === undefined) {
    throw new Error(`不支持的归档版本：${version}（仅支持 ${READABLE_FORMAT_VERSIONS.join(' / ')}）`)
  }
  return prefixes
}

export function rootsForVersion(version) {
  return prefixesForVersion(version).map((prefix) => prefix.replace(/\/$/, ''))
}

/** The current version's list: the writer only ever emits this one. */
export const ALLOWED_PREFIXES = prefixesForVersion(FORMAT_VERSION)
export const ARCHIVE_ROOTS = rootsForVersion(FORMAT_VERSION)

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function readManifestFile(path) {
  const raw = readFileSync(path)
  if (raw.length > MAX_MANIFEST_BYTES) throw new Error('manifest.json 过大')
  return assertManifest(JSON.parse(raw.toString('utf8')))
}

/**
 * Files are stored as compact tuples — [path, bytes, sha256, x?] — so a 200k
 * file manifest stays around 11 MB. `x` is present only for files with an
 * executable bit, because `tar -x --no-same-permissions` drops it and the
 * restore has to re-apply it from the manifest. v1 archives used objects and
 * stay readable: decoding is applied before validation, in place.
 */
export function encodeFileEntry(entry) {
  return entry.x === true
    ? [entry.path, entry.bytes, entry.sha256, true]
    : [entry.path, entry.bytes, entry.sha256]
}

function decodeFileEntry(entry, index) {
  if (!Array.isArray(entry)) return entry
  if (entry.length < 3 || entry.length > 4) throw new Error(`files 条目格式非法（第 ${index + 1} 项）`)
  const decoded = { path: entry[0], bytes: entry[1], sha256: entry[2] }
  if (entry[3] === true) decoded.x = true
  else if (entry[3] !== undefined && entry[3] !== false) {
    throw new Error(`files 条目执行位标记非法：${String(entry[0])}`)
  }
  return decoded
}

/** Serialise for the archive: compact JSON (no indentation) with tuple files. */
export function serializeManifest(manifest) {
  return JSON.stringify({ ...manifest, files: manifest.files.map(encodeFileEntry) })
}

/**
 * Structural checks that do not touch the archive payload. Normalises
 * `manifest.files` from the on-disk tuple form (or the v1 object form) in
 * place and returns the same manifest.
 */
export function assertManifest(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('manifest 不是对象')
  }
  if (manifest.format !== FORMAT) throw new Error(`未知归档格式：${manifest.format}`)
  const version = manifest.formatVersion
  const prefixes = prefixesForVersion(version)
  if (typeof manifest.createdAt !== 'string') throw new Error('manifest 缺少 createdAt')
  const session = manifest.session
  if (session === null || typeof session !== 'object') throw new Error('manifest 缺少 session')
  if (session.formatVersion !== SESSION_HEADER_VERSION) {
    throw new Error(`会话格式 v${session.formatVersion} 不受支持（仅支持 v${SESSION_HEADER_VERSION}）`)
  }
  if (session.compression !== 'zstd' && session.compression !== 'none') {
    throw new Error(`未知的会话压缩方式：${session.compression}`)
  }
  if (!Array.isArray(manifest.sessions)) throw new Error('manifest 缺少 sessions')
  if (!Array.isArray(manifest.settings)) throw new Error('manifest 缺少 settings')
  if (!Array.isArray(manifest.files)) throw new Error('manifest 缺少 files')

  const files = new Set()
  const decoded = []
  for (let i = 0; i < manifest.files.length; i++) {
    const entry = decodeFileEntry(manifest.files[i], i)
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`files 条目格式非法（第 ${i + 1} 项）`)
    }
    if (typeof entry.path !== 'string') throw new Error('files 条目缺少 path')
    if (!isAllowedPath(entry.path, version, prefixes)) throw new Error(`归档包含白名单外的路径：${entry.path}`)
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw new Error(`文件大小非法：${entry.path}`)
    if (!SHA256_RE.test(entry.sha256 ?? '')) throw new Error(`文件哈希非法：${entry.path}`)
    if (entry.x !== undefined && typeof entry.x !== 'boolean') throw new Error(`files 条目执行位标记非法：${entry.path}`)
    if (files.has(entry.path)) throw new Error(`manifest 重复条目：${entry.path}`)
    files.add(entry.path)
    decoded.push(entry)
  }
  manifest.files = decoded

  for (const entry of manifest.sessions) {
    if (typeof entry.originalId !== 'string' || entry.originalId === '') throw new Error('会话条目缺少 originalId')
    if (typeof entry.file !== 'string' || !entry.file.startsWith('sessions/')) {
      throw new Error(`会话条目路径非法：${entry.file}`)
    }
    if (!files.has(entry.file)) throw new Error(`会话文件未列入 files：${entry.file}`)
    if (typeof entry.projectKey !== 'string' || entry.projectKey === '' || entry.projectKey.includes('/')) {
      throw new Error(`会话 projectKey 非法：${entry.projectKey}`)
    }
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw new Error(`会话大小非法：${entry.file}`)
    if (!SHA256_RE.test(entry.sha256 ?? '')) throw new Error(`会话哈希非法：${entry.file}`)
  }
  for (const entry of manifest.settings) {
    if (typeof entry.path !== 'string' || !entry.path.startsWith('settings/')) {
      throw new Error(`设置条目路径非法：${entry.path}`)
    }
    if (!files.has(entry.path)) throw new Error(`设置文件未列入 files：${entry.path}`)
  }
  // v2 payloads carry their own metadata: every extracted workspace/plugin file
  // must be account for by exactly one declared entry, or the restore would
  // write a directory nothing claims.
  if (version >= 2) {
    assertWorkspaces(manifest, files)
    assertPlugins(manifest, files)
  }
  return manifest
}

function assertWorkspaces(manifest, files) {
  if (!Array.isArray(manifest.workspaces)) throw new Error('manifest 缺少 workspaces')
  const keys = new Set()
  for (const entry of manifest.workspaces) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('workspaces 条目不是对象')
    if (typeof entry.key !== 'string' || !WORKSPACE_KEY_RE.test(entry.key)) throw new Error(`工作区 key 非法：${String(entry.key)}`)
    if (keys.has(entry.key)) throw new Error(`工作区 key 重复：${entry.key}`)
    keys.add(entry.key)
    if (typeof entry.originalPath !== 'string' || entry.originalPath === '') {
      throw new Error(`工作区缺少 originalPath：${entry.key}`)
    }
    if (!Number.isSafeInteger(entry.files) || entry.files < 0) throw new Error(`工作区文件数非法：${entry.key}`)
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw new Error(`工作区字节数非法：${entry.key}`)
    if (entry.skipped !== undefined && !Array.isArray(entry.skipped)) throw new Error(`工作区 skipped 非法：${entry.key}`)
  }
  for (const path of files) {
    if (!path.startsWith('workspace/')) continue
    const parts = path.split('/')
    if (parts.length < 3) throw new Error(`工作区文件路径非法：${path}`)
    if (!keys.has(parts[1])) throw new Error(`工作区文件不属于任何已登记的工作区：${path}`)
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Panel/action ids are what a restore uses to detect duplicate registrations. */
function assertPluginContributes(entry) {
  if (!isPlainObject(entry.contributes)) throw new Error(`插件 contributes 非法：${entry.name}`)
  for (const key of ['panels', 'sessionActions']) {
    const list = entry.contributes[key]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.some((id) => typeof id !== 'string' || id === '')) {
      throw new Error(`插件 contributes 非法：${entry.name}`)
    }
  }
}

function assertPlugins(manifest, files) {
  if (!Array.isArray(manifest.plugins)) throw new Error('manifest 缺少 plugins')
  const names = new Set()
  const safeNames = new Set()
  for (const entry of manifest.plugins) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('plugins 条目不是对象')
    if (typeof entry.name !== 'string' || entry.name === '') throw new Error('插件条目缺少 name')
    if (names.has(entry.name)) throw new Error(`插件重复：${entry.name}`)
    names.add(entry.name)
    const safeName = entry.safeName
    if (typeof safeName !== 'string' || !isSafeArchivePath(safeName) || safeName.includes('/')) {
      throw new Error(`插件 safeName 非法：${String(safeName)}`)
    }
    if (safeNames.has(safeName)) throw new Error(`插件 safeName 重复：${safeName}`)
    safeNames.add(safeName)
    if (entry.version !== undefined && entry.version !== null && typeof entry.version !== 'string') {
      throw new Error(`插件版本非法：${entry.name}`)
    }
    if (entry.engines !== undefined) {
      if (entry.engines === null || typeof entry.engines !== 'object' || Array.isArray(entry.engines)) {
        throw new Error(`插件 engines 非法：${entry.name}`)
      }
      if (entry.engines.dsh !== undefined && typeof entry.engines.dsh !== 'string') {
        throw new Error(`插件 engines.dsh 非法：${entry.name}`)
      }
    }
    if (entry.source !== undefined && typeof entry.source !== 'string') throw new Error(`插件 source 非法：${entry.name}`)
    if (entry.sourcePath !== undefined && typeof entry.sourcePath !== 'string') {
      throw new Error(`插件 sourcePath 非法：${entry.name}`)
    }
    if (entry.kind !== undefined && entry.kind !== 'local' && entry.kind !== 'npm') {
      throw new Error(`插件 kind 非法：${entry.name}`)
    }
    if (entry.restorable !== undefined && typeof entry.restorable !== 'boolean') {
      throw new Error(`插件 restorable 非法：${entry.name}`)
    }
    if (entry.problem !== undefined && typeof entry.problem !== 'string') {
      throw new Error(`插件 problem 非法：${entry.name}`)
    }
    if (entry.contributes !== undefined) assertPluginContributes(entry)
    if (entry.dependencies !== undefined) {
      if (!isPlainObject(entry.dependencies)) throw new Error(`插件 dependencies 非法：${entry.name}`)
      for (const value of Object.values(entry.dependencies)) {
        if (typeof value !== 'string') throw new Error(`插件 dependencies 非法：${entry.name}`)
      }
    }
    if (entry.registered !== undefined) {
      if (!isPlainObject(entry.registered)) throw new Error(`插件 registered 非法：${entry.name}`)
      if (entry.registered.profiles !== undefined) {
        if (!Array.isArray(entry.registered.profiles) || entry.registered.profiles.some((name) => typeof name !== 'string')) {
          throw new Error(`插件 registered 非法：${entry.name}`)
        }
      }
      if (entry.registered.bundles !== undefined && typeof entry.registered.bundles !== 'boolean') {
        throw new Error(`插件 registered 非法：${entry.name}`)
      }
      if (entry.registered.dependency !== undefined && entry.registered.dependency !== null
        && typeof entry.registered.dependency !== 'string') {
        throw new Error(`插件 registered 非法：${entry.name}`)
      }
    }
  }
  for (const path of files) {
    if (!path.startsWith('plugins/')) continue
    const parts = path.split('/')
    if (parts.length < 3) throw new Error(`插件文件路径非法：${path}`)
    if (!safeNames.has(parts[1])) throw new Error(`插件文件不属于任何已登记的插件：${path}`)
  }
}

export function isAllowedPath(path, version = FORMAT_VERSION, prefixes = prefixesForVersion(version)) {
  if (path === 'manifest.json') return true
  return prefixes.some((prefix) => path.startsWith(prefix)) && !path.split('/').includes('..')
}

/**
 * Sidecar summary: everything the panel needs per archive (session picker,
 * settings list, counts) without the per-file list, which is what makes a
 * manifest large. The full manifest stays inside the archive.
 */
export function summarizeManifest(manifest) {
  return {
    format: manifest.format,
    formatVersion: manifest.formatVersion,
    createdAt: manifest.createdAt,
    sessions: manifest.sessions,
    settings: manifest.settings,
    totals: manifest.totals,
    // originalPath lets the panel show where a restore would land without
    // unpacking the tar (0.1.19-0.1.23 sidecars have no such field; the panel
    // still offers the restore and lets the CLI decide)
    workspaces: (manifest.workspaces ?? []).map((entry) => ({
      key: entry.key,
      title: entry.title,
      originalPath: entry.originalPath,
      files: entry.files,
      bytes: entry.bytes,
    })),
    // the panel lists these rows and has to say "已存在 · 将跳过" before anything
    // is written, so safeName/kind/restorable travel in the summary as well
    // (a v2 package written before 0.1.23 has none of them: missing `restorable`
    // means restorable, same rule the CLI applies)
    plugins: (manifest.plugins ?? []).map((entry) => {
      const row = {
        name: entry.name,
        version: entry.version ?? null,
        safeName: entry.safeName ?? null,
        kind: entry.kind === 'npm' ? 'npm' : 'local',
        restorable: entry.restorable !== false,
      }
      if (typeof entry.problem === 'string' && entry.problem !== '') row.problem = entry.problem
      return row
    }),
  }
}

/** Manifest skeleton; callers fill in the entries they actually exported. */
export function createManifest({ dshVersion, nodeVersion, compression, createdBy }) {
  return {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    createdBy,
    host: {
      dshVersion,
      node: nodeVersion,
      platform: process.platform,
    },
    session: { formatVersion: SESSION_HEADER_VERSION, compression },
    contains: { sessions: 0, attachments: 0, settings: [], workspaces: 0, plugins: 0, credentials: false },
    totals: { files: 0, bytes: 0 },
    sessions: [],
    settings: [],
    workspaces: [],
    plugins: [],
    files: [],
  }
}

export function finalizeManifest(manifest) {
  manifest.contains.sessions = manifest.sessions.length
  manifest.contains.workspaces = (manifest.workspaces ?? []).length
  // a count, not a boolean: 0 is a valid manifest and the panel prints it
  manifest.contains.plugins = (manifest.plugins ?? []).length
  manifest.totals.files = manifest.files.length
  manifest.totals.bytes = manifest.files.reduce((sum, entry) => sum + entry.bytes, 0)
  manifest.contains.settings = manifest.settings.map((entry) => entry.target)
  return manifest
}