// Bounded archive copying and task-owned import staging. Never reads a tar into RAM.
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, copyFileSync, chmodSync, existsSync, lstatSync, mkdirSync, openSync, fsyncSync, closeSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'

export const COPY_CHUNK_BYTES = 256 * 1024
export async function fileDigest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { highWaterMark: COPY_CHUNK_BYTES })) hash.update(chunk)
  return hash.digest('hex')
}
export async function streamCopy(source, dest) {
  await pipeline(createReadStream(source, { highWaterMark: COPY_CHUNK_BYTES }), createWriteStream(dest, { flags: 'wx', mode: 0o600, highWaterMark: COPY_CHUNK_BYTES }))
}
const same = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => a[key] === b[key])
/** Reuse an existing private copy without allocating another full archive. */
export async function matchingArchive(source, target) {
  const before = [lstatSync(source), lstatSync(target)]
  if (before.some((entry) => !entry.isFile()) || before[0].size !== before[1].size) return null
  const sourceHash = await fileDigest(source)
  const targetHash = await fileDigest(target)
  if (!same(before[0], lstatSync(source)) || !same(before[1], lstatSync(target))) throw new Error('归档在校验期间发生变化，请停止写入后重试')
  return sourceHash === targetHash ? { bytes: before[0].size, sha256: sourceHash } : null
}
export function checkImportSpace(dir, bytes, available = () => { const s = statfsSync(dir); return s.bavail * s.bsize }) {
  const free = available()
  if (free < bytes) {
    const error = new Error(`导入空间不足：需要 ${Math.ceil(bytes)} 字节，可用 ${free} 字节；请释放空间后重试`)
    error.exitCode = 5
    throw error
  }
}

/** Two attempts total: native copy first, bounded streaming fallback second.
 * validate checks tar structure only; caller verifies payload before applying data.
 * Injectable I/O permits deterministic short-read and source-mutation tests.
 */
export async function copyArchive(source, part, { validate = () => null, reserveBytes = 0, io = {} } = {}) {
  const ops = { stat: statSync, digest: fileDigest, copy: copyFileSync, stream: streamCopy, space: checkImportSpace, ...io }
  const attempts = []
  for (let attempt = 1; attempt <= 2; attempt++) {
    const detail = { attempt, method: attempt === 1 ? 'native' : 'stream', sourceBytes: null, targetBytes: null, stage: 'copy' }
    try {
      const before = ops.stat(source)
      if (!before.isFile()) throw new Error('归档必须是普通文件')
      detail.sourceBytes = before.size
      rmSync(part, { force: true }) // reclaim this task's previous attempt before checking free space
      ops.space(resolve(part, '..'), before.size + reserveBytes)
      if (attempt === 1) await ops.copy(source, part)
      else await ops.stream(source, part)
      chmodSync(part, 0o600)
      const fd = openSync(part, 'r+')
      try { fsyncSync(fd) } finally { closeSync(fd) }
      detail.targetBytes = ops.stat(part).size
      const sourceHash = await ops.digest(source)
      const targetHash = await ops.digest(part)
      const after = ops.stat(source)
      if (!same(before, after)) throw new Error('源归档在复制期间发生变化，请停止写入后重试')
      if (detail.targetBytes !== before.size) throw new Error('归档复制短读，源与副本大小不符')
      if (sourceHash !== targetHash) throw new Error('归档复制哈希不符')
      detail.stage = 'structure'
      const value = await validate(part, { attempt, bytes: before.size, sha256: targetHash })
      return { bytes: before.size, sha256: targetHash, value, attempts: [...attempts, detail] }
    } catch (error) {
      if (detail.targetBytes === null) {
        try { detail.targetBytes = statSync(part).size } catch { /* no copy was created */ }
      }
      // No raw filesystem/tar buffers are retained in diagnostics.
      detail.error = String(error.message).slice(0, 600)
      attempts.push(detail)
      if (attempt === 2 || error.exitCode === 5) {
        const failure = new Error(`${error.exitCode === 5 ? '导入空间预检失败' : detail.stage === 'structure' ? '源归档无法读取' : '导入复制失败'}（${attempt} 次）：${detail.error}`)
        failure.exitCode = error.exitCode ?? 3
        failure.importDiagnostics = { attempts }
        throw failure
      }
    }
  }
}

export function createImportStage(layout, jobId, { keepFailed = false } = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(jobId)) throw new Error('无效导入任务 ID')
  const dir = join(layout.tmp, `import-${jobId}`)
  mkdirSync(dir, { mode: 0o700 }) // exclusive task directory, never reuse stale files
  chmodSync(dir, 0o700)
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, jobId, keep: false, keepFailed }), { mode: 0o600 })
  return dir
}
export function finishImportStage(dir, keep = false) {
  if (!dir) return
  const part = join(dir, 'archive.part')
  if (keep && existsSync(part) && lstatSync(part).isFile()) {
    for (const name of readdirSync(dir)) if (!['archive.part', 'owner.json'].includes(name)) rmSync(join(dir, name), { recursive: true, force: true })
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, keep: true }), { mode: 0o600 })
    return part
  }
  rmSync(dir, { recursive: true, force: true })
  return null
}
/** Only called after acquiring the single-writer lock. Unknown directories stay untouched. */
export function sweepImportStages(layout) {
  for (const entry of readdirSync(layout.tmp, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('import-')) continue
    const dir = join(layout.tmp, entry.name)
    let owner
    try { owner = JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) } catch { continue }
    if (owner.keep === true || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) continue
    try { process.kill(owner.pid, 0); continue } catch (error) { if (error.code !== 'ESRCH') continue }
    finishImportStage(dir, owner.keepFailed === true)
  }
}
