// Archive index, restore ledger and on-disk reports.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isoNow } from './paths.mjs'

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(path, value) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${basename(path)}.${process.pid.toString(36)}.tmp`)
  try {
    // a truncated index or ledger silently degrades to "no backups"/"never
    // restored", so write-then-rename instead of writing in place
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw error
  }
}

export function loadIndex(layout) {
  const data = readJson(layout.index, null)
  if (!data || !Array.isArray(data.archives)) return { version: 1, archives: [] }
  return data
}

export function saveIndex(layout, index) {
  writeJson(layout.index, index)
}

export function addIndexEntry(layout, entry) {
  const index = loadIndex(layout)
  index.archives = index.archives.filter((item) => item.file !== entry.file)
  index.archives.push(entry)
  index.archives.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  saveIndex(layout, index)
  return index
}

const BACKUP_NAME_RE = /^dshgo-backup-\d{8}-\d{6}(-\d+)?(-session)?\.tar$/

/**
 * Read the summary out of a sidecar. Newer sidecars store it at the top level
 * (the per-file manifest stays inside the archive); archives written before
 * 0.1.17 nested a full copy of the manifest, which must keep working.
 */
export function sidecarSummary(sidecar) {
  if (sidecar === null || typeof sidecar !== 'object') return null
  if (Array.isArray(sidecar.sessions) || Array.isArray(sidecar.settings)) return sidecar
  const nested = sidecar.manifest
  return nested !== null && typeof nested === 'object' && !Array.isArray(nested) ? nested : null
}

/** Rebuild the index from the archive directory when it is missing or stale. */
export function rebuildIndex(layout) {
  let names = []
  try {
    names = readdirSync(layout.archives).filter((name) => BACKUP_NAME_RE.test(name))
  } catch {
    return { version: 1, archives: [] }
  }
  const archives = []
  for (const file of names) {
    const full = join(layout.archives, file)
    let stat
    try { stat = statSync(full) } catch { continue }
    const sidecar = readJson(full.replace(/\.tar$/, '.json'), null)
    const summary = sidecarSummary(sidecar)
    archives.push({
      file,
      bytes: stat.size,
      sha256: sidecar?.sha256 ?? null,
      createdAt: summary?.createdAt ?? stat.mtime.toISOString(),
      sessions: summary?.sessions?.length ?? null,
      settings: summary?.settings?.map((entry) => entry.target) ?? [],
      totalBytes: summary?.totals?.bytes ?? null,
      stale: sidecar === null,
    })
  }
  archives.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  const index = { version: 1, archives }
  saveIndex(layout, index)
  return index
}

export function loadLedger(layout) {
  const data = readJson(layout.ledger, null)
  if (!data || !Array.isArray(data.entries)) return { version: 1, entries: [] }
  return data
}

export function appendLedger(layout, entry) {
  const ledger = loadLedger(layout)
  ledger.entries.push(entry)
  if (ledger.entries.length > 200) ledger.entries = ledger.entries.slice(-200)
  writeJson(layout.ledger, ledger)
  return ledger
}

/** Drop one restore from the ledger (used after rollback, so it can run again). */
export function removeLedgerEntry(layout, restoreId) {
  const ledger = loadLedger(layout)
  const before = ledger.entries.length
  ledger.entries = ledger.entries.filter((entry) => entry.restoreId !== restoreId)
  if (ledger.entries.length !== before) writeJson(layout.ledger, ledger)
  return before - ledger.entries.length
}

/** Insert or replace one restore entry (used while writing sessions). */
export function upsertLedgerEntry(layout, entry) {
  const ledger = loadLedger(layout)
  const index = ledger.entries.findIndex((item) => item.restoreId === entry.restoreId)
  if (index === -1) ledger.entries.push(entry)
  else ledger.entries[index] = entry
  if (ledger.entries.length > 200) ledger.entries = ledger.entries.slice(-200)
  writeJson(layout.ledger, ledger)
  return ledger
}

export function findRestore(layout, restoreId) {
  return loadLedger(layout).entries.find((entry) => entry.restoreId === restoreId) ?? null
}

export function writeReport(layout, name, data) {
  const file = join(layout.logs, name)
  writeJson(file, data)
  return file
}

export function listReports(layout, limit = 20) {
  let names = []
  try {
    names = readdirSync(layout.logs).filter((name) => name.endsWith('.json')).sort().reverse()
  } catch {
    return []
  }
  return names.slice(0, limit).map((name) => {
    const full = join(layout.logs, name)
    let bytes = 0
    try { bytes = statSync(full).size } catch { /* ignore */ }
    return { name, file: full, bytes }
  })
}

const TAR_NAME_RE = /^dshgo-backup-\d{8}-\d{6}(-\d+)?(-session)?\.tar$/

/**
 * Archives found in an arbitrary directory (used for the persistent download dir).
 * Metadata comes from the sidecar written next to each archive.
 */
export function scanArchiveDir(dir) {
  let names = []
  try {
    names = readdirSync(dir).filter((name) => TAR_NAME_RE.test(name))
  } catch {
    return []
  }
  const out = []
  for (const file of names) {
    const full = join(dir, file)
    let stat
    try { stat = statSync(full) } catch { continue }
    const sidecar = readJson(full.replace(/\.tar$/, '.json'), null)
    const summary = sidecarSummary(sidecar)
    out.push({
      file,
      path: full,
      location: 'persistent',
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: sidecar?.sha256 ?? null,
      createdAt: summary?.createdAt ?? stat.mtime.toISOString(),
      sessions: summary?.sessions?.length ?? null,
      kind: file.includes('-session.tar') ? 'session' : 'full',
    })
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return out
}

/** Merged view of the private index and the persistent directory (deduplicated by name). */
export function mergedArchives(layout, persistentDir) {
  const index = loadIndex(layout)
  const seen = new Set()
  const out = []
  for (const entry of index.archives) {
    const privatePath = join(layout.archives, entry.file)
    const persistentPath = join(persistentDir, entry.file)
    const inPrivate = existsSync(privatePath)
    const inPersistent = existsSync(persistentPath)
    if (!inPrivate && !inPersistent) continue
    seen.add(entry.file)
    out.push({
      ...entry,
      path: inPrivate ? privatePath : persistentPath,
      location: inPrivate ? 'private' : 'persistent',
      mirrored: inPrivate && inPersistent,
    })
  }
  for (const entry of scanArchiveDir(persistentDir)) {
    if (seen.has(entry.file)) continue
    out.push({ ...entry, sessions: entry.sessions, mirrored: false })
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return out
}


/**
 * Retention across both stores, keeping each archive once.
 * Full backups are large, so only `keepFull` generations survive; single-session
 * exports are small and kept `keepSession` times.
 *
 * Only archives listed in THIS home's index are candidates. The shared store is
 * not owned by one home: a file there may belong to another DSH_HOME (or to an
 * index that was lost), and deleting it would destroy someone else's backup.
 * That is not hypothetical — a test export run against a temp `--dsh-home`
 * while the shared store still pointed at the real one pruned three real
 * archives, because the old code ranked every file it found on disk.
 */
export function pruneStores(layout, persistentDir, { keepFull = 2, keepSession = 5 } = {}) {
  const index = loadIndex(layout)
  const entries = []
  for (const entry of index.archives) {
    if (typeof entry.file !== 'string' || !TAR_NAME_RE.test(entry.file)) continue
    const privatePath = join(layout.archives, entry.file)
    const persistentPath = join(persistentDir, entry.file)
    const path = existsSync(privatePath) ? privatePath : existsSync(persistentPath) ? persistentPath : null
    if (path === null) continue
    let mtimeMs = 0
    try { mtimeMs = statSync(path).mtimeMs } catch { /* gone */ }
    entries.push({ ...entry, path, mtimeMs })
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const counts = { full: 0, session: 0 }
  const kept = new Set()
  const removed = []
  for (const entry of entries) {
    const kind = entry.file.includes('-session.tar') ? 'session' : 'full'
    const limit = kind === 'session' ? keepSession : keepFull
    if (counts[kind] < limit) {
      counts[kind]++
      kept.add(entry.file)
      continue
    }
    for (const dir of [layout.archives, persistentDir]) {
      const path = join(dir, entry.file)
      try {
        rmSync(path, { force: true })
        rmSync(path.replace(/\.tar$/, '.json'), { force: true })
      } catch { /* ignore */ }
    }
    removed.push(entry.file)
  }
  index.archives = index.archives.filter((entry) => kept.has(entry.file))
  saveIndex(layout, index)
  return { removed, kept: [...kept] }
}

/**
 * Delete one archive from both stores and drop it from the index.
 * Only names this plugin generates can be deleted.
 */
export function deleteArchive(layout, persistentDir, name) {
  if (!TAR_NAME_RE.test(name)) throw new Error('不是本插件生成的备份名，已拒绝删除')
  const removed = []
  for (const dir of [layout.archives, persistentDir]) {
    for (const path of [join(dir, name), join(dir, name.replace(/\.tar$/, '.json'))]) {
      if (!existsSync(path)) continue
      rmSync(path, { force: true })
      removed.push(path)
    }
  }
  if (removed.length === 0) throw new Error(`找不到归档：${name}`)
  const index = loadIndex(layout)
  index.archives = index.archives.filter((entry) => entry.file !== name)
  saveIndex(layout, index)
  return { name, removed }
}

export function sidecarPathFor(archivePath) {
  return archivePath.replace(/\.tar$/, '.json')
}

export function archiveBaseName(archivePath) {
  return basename(archivePath)
}

export function nowIso() {
  return isoNow()
}

export function exists(path) {
  return existsSync(path)
}