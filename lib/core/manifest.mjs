// Backup manifest: creation, hashing and structural verification.
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { FORMAT, FORMAT_VERSION, SESSION_HEADER_VERSION } from './paths.mjs'

export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const SHA256_RE = /^[0-9a-f]{64}$/

/**
 * The single source of truth for what a backup archive may contain. Three
 * consumers must agree: manifest validation (isAllowedPath), the entry-shape
 * check (verifyArchiveShape in archive.mjs) and the export directory list
 * (archiveRootsFor in archive.mjs). Adding a prefix here propagates to all of
 * them; hard-coding a second list anywhere would fail `test/synthetic.mjs`.
 */
export const ALLOWED_PREFIXES = ['sessions/', 'settings/', 'plugins/']
export const ARCHIVE_ROOTS = ALLOWED_PREFIXES.map((prefix) => prefix.replace(/\/$/, ''))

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
  const manifest = JSON.parse(raw.toString('utf8'))
  assertManifest(manifest)
  return manifest
}

/** Structural checks that do not touch the archive payload. */
export function assertManifest(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('manifest 不是对象')
  }
  if (manifest.format !== FORMAT) throw new Error(`未知归档格式：${manifest.format}`)
  if (manifest.formatVersion !== FORMAT_VERSION) {
    throw new Error(`不支持的归档版本：${manifest.formatVersion}（仅支持 ${FORMAT_VERSION}）`)
  }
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
  for (const entry of manifest.files) {
    if (typeof entry.path !== 'string') throw new Error('files 条目缺少 path')
    if (!isAllowedPath(entry.path)) throw new Error(`归档包含白名单外的路径：${entry.path}`)
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw new Error(`文件大小非法：${entry.path}`)
    if (!SHA256_RE.test(entry.sha256 ?? '')) throw new Error(`文件哈希非法：${entry.path}`)
    if (files.has(entry.path)) throw new Error(`manifest 重复条目：${entry.path}`)
    files.add(entry.path)
  }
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
  return manifest
}

export function isAllowedPath(path) {
  if (path === 'manifest.json') return true
  return ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix)) && !path.split('/').includes('..')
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
    workspaces: (manifest.workspaces ?? []).map((entry) => ({
      key: entry.key,
      title: entry.title,
      files: entry.files,
      bytes: entry.bytes,
    })),
    plugins: (manifest.plugins ?? []).map((entry) => ({ name: entry.name, version: entry.version })),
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
    contains: { sessions: 0, attachments: 0, settings: [], plugins: false, credentials: false },
    totals: { files: 0, bytes: 0 },
    sessions: [],
    settings: [],
    files: [],
  }
}

export function finalizeManifest(manifest) {
  manifest.contains.sessions = manifest.sessions.length
  manifest.totals.files = manifest.files.length
  manifest.totals.bytes = manifest.files.reduce((sum, entry) => sum + entry.bytes, 0)
  manifest.contains.settings = manifest.settings.map((entry) => entry.target)
  return manifest
}