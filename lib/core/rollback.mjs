// Safe rollback helpers: did anything change since the restore, is it in use?
// Rollback defaults to keeping user content; only provably unchanged restored
// copies are removed.
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { sha256Buffer } from './manifest.mjs'
import { isInside, sessionDir } from './paths.mjs'
import { logName, readHeader } from './session.mjs'

/**
 * Compare a live log against the receipt written when the restore published it.
 * The receipt hashes exactly the bytes that were written; a longer file means
 * the engine appended new events, which rollback must keep.
 */
export function checkSessionReceipt(path, receipt) {
  if (receipt === null || typeof receipt !== 'object'
    || typeof receipt.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(receipt.sha256)
    || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0) {
    return { ok: false, reason: 'no-digest' }
  }
  let bytes
  try {
    bytes = readFileSync(path)
  } catch (error) {
    return { ok: false, reason: error.code === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  if (bytes.length < receipt.bytes) return { ok: false, reason: 'truncated' }
  if (sha256Buffer(bytes.subarray(0, receipt.bytes)) !== receipt.sha256) return { ok: false, reason: 'changed' }
  if (bytes.length > receipt.bytes) return { ok: false, reason: 'appended' }
  return { ok: true }
}

/** Locate a restored log and prove it is still the file the ledger describes. */
export function inspectRestoredSession({ dshHome, receipt }) {
  if (receipt === null || typeof receipt !== 'object'
    || typeof receipt.newId !== 'string' || typeof receipt.file !== 'string') {
    return { status: 'mismatch', reason: '恢复记录不完整' }
  }
  const root = join(dshHome, 'sessions')
  const path = resolve(dshHome, receipt.file)
  const name = basename(path)
  const compression = name === logName('zstd') ? 'zstd' : name === logName('none') ? 'none' : null
  if (compression === null) return { status: 'mismatch', reason: '恢复记录中的会话路径无效' }
  try {
    if (!isInside(root, path) || !lstatSync(path).isFile()
      || !isInside(realpathSync(root), realpathSync(path))) {
      return { status: 'mismatch', reason: '会话路径不在会话库内或不是普通文件' }
    }
    const header = readHeader(path, compression)
    if (header.id !== receipt.newId) return { status: 'mismatch', reason: '会话文件与恢复记录不符' }
    if (path !== join(sessionDir(root, header.cwd, header.id), logName(compression))) {
      return { status: 'mismatch', reason: '会话目录与记录不符' }
    }
    if (receipt.parentId !== undefined && receipt.parentId !== (header.parentSession ?? null)) {
      return { status: 'mismatch', reason: '父子关系与恢复记录不符' }
    }
    return { status: 'ok', path, compression }
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' }
    return { status: 'unreadable', reason: '无法读取会话文件' }
  }
}

/**
 * Whether any other process holds the log open. When /proc cannot be read the
 * answer is `known:false`, and rollback keeps the session because it cannot
 * prove the file is idle.
 */
export function sessionInUse(path, { proc = '/proc', excludePid = process.pid } = {}) {
  let names
  try {
    names = readdirSync(proc)
  } catch {
    return { known: false, inUse: false, reason: '无法检查进程占用' }
  }
  const target = resolve(path)
  for (const name of names) {
    if (!/^[0-9]+$/u.test(name) || Number(name) === excludePid) continue
    let fds
    try { fds = readdirSync(join(proc, name, 'fd')) } catch { continue }
    for (const fd of fds) {
      let link
      try { link = readlinkSync(join(proc, name, 'fd', fd)) } catch { continue }
      if (link === target) return { known: true, inUse: true, pid: Number(name) }
    }
  }
  return { known: true, inUse: false }
}

/** Human reason for keeping a restored session instead of deleting it. */
export function rollbackReason(check) {
  switch (check?.reason) {
    case 'no-digest': return '恢复记录缺少日志摘要，无法确认是否改动'
    case 'missing': return '会话文件已不存在'
    case 'changed': return '恢复后日志内容已改变，已保留'
    case 'appended': return '恢复后会话已有新消息，已保留'
    case 'truncated': return '恢复后日志被截短，已保留'
    case 'unreadable': return '无法读取会话日志，已保留'
    default: return '无法确认会话内容，已保留'
  }
}

/** Digest of a current settings file, or null when it cannot be read. */
export function fileDigest(path) {
  try {
    return sha256Buffer(readFileSync(path))
  } catch {
    return null
  }
}

export function fileExists(path) {
  try { return existsSync(path) && lstatSync(path).isFile() } catch { return false }
}
