// Job status files and the single-writer lock. The UI only ever reads these.
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { isoNow, timestamp } from './paths.mjs'
import { sweepImportStages } from './archive-io.mjs'

export function errorSummary(value) {
  return String(value ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/\b(Bearer\s+)[^\s"']+/gi, '$1[已隐藏]')
    .replace(/((?:api[_-]?key|token|password|secret)\s*[=:]\s*)[^\s,;]+/gi, '$1[已隐藏]')
    .replace(/\s+/g, ' ').trim().slice(0, 1200)
}

// Read only a bounded tail, never an entire potentially large CLI log.
export function jobLogTail(layout, status) {
  const name = typeof status?.logFile === 'string' ? status.logFile : ''
  if (!/^cli-[A-Za-z0-9._-]+\.log$/.test(name)) return ''
  let fd
  try {
    fd = openSync(join(layout.logs, name), 'r')
    const size = fstatSync(fd).size
    const buffer = Buffer.alloc(Math.min(size, 8192))
    const count = readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length))
    return errorSummary(buffer.subarray(0, count).toString('utf8').split('\n').filter(Boolean).slice(-8).join('\n'))
  } catch { return '' } finally { if (fd !== undefined) closeSync(fd) }
}

export function ensureLayout(layout) {
  for (const dir of [layout.root, layout.archives, layout.jobs, layout.logs, layout.rollback, layout.tmp]) {
    mkdirSync(dir, { recursive: true })
  }
  mkdirSync(layout.runtime, { recursive: true })
}

export function newJobId(kind) {
  const rand = Math.random().toString(36).slice(2, 6)
  return `${timestamp()}-${kind}-${rand}`
}

export function jobDir(layout, jobId) {
  return join(layout.jobs, jobId)
}

export function createJob(layout, { kind, label, ranges = {}, id }) {
  const jobId = id ?? newJobId(kind)
  const dir = jobDir(layout, jobId)
  mkdirSync(dir, { recursive: true })
  const status = {
    id: jobId,
    kind,
    label,
    state: 'running',
    phase: 'init',
    progress: 0,
    startedAt: isoNow(),
    updatedAt: isoNow(),
    pid: process.pid,
    result: null,
    error: null,
    ranges,
  }
  writeStatus(layout, jobId, status)
  return status
}

export function writeStatus(layout, jobId, patch) {
  const dir = jobDir(layout, jobId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'status.json')
  let current = {}
  if (existsSync(file)) {
    try { current = JSON.parse(readFileSync(file, 'utf8')) } catch { current = {} }
  }
  const next = { ...current, ...patch, updatedAt: isoNow() }
  const tmp = join(dir, '.status.tmp')
  writeFileSync(tmp, JSON.stringify(next, null, 2))
  renameSync(tmp, file)
  return next
}

export function readStatus(layout, jobId) {
  try {
    return JSON.parse(readFileSync(join(jobDir(layout, jobId), 'status.json'), 'utf8'))
  } catch {
    return null
  }
}

export function recentStatuses(layout, limit = 20) {
  let names
  try {
    names = readdirSync(layout.jobs, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
  // Directory names carry a timestamp plus a random suffix: two jobs started in
  // the same second can sort either way, so pick by startedAt instead.
  const jobs = []
  for (const name of names) {
    const status = readStatus(layout, name)
    if (status === null) continue
    const index = jobs.findIndex(job => String(status.startedAt ?? '') > String(job.startedAt ?? ''))
    if (index >= 0) jobs.splice(index, 0, status)
    else jobs.push(status)
    if (jobs.length > limit) jobs.pop()
  }
  return jobs
}

export function latestStatus(layout) {
  return recentStatuses(layout, 1)[0] ?? null
}

export function runningStatus(layout) {
  const status = latestStatus(layout)
  if (!status || status.state !== 'running') return null
  if (status.pid && !isAlive(status.pid)) {
    writeStatus(layout, status.id, { state: 'failed', failedPhase: status.phase, error: status.error || jobLogTail(layout, status) || '进程已退出，请查看日志后重试', finishedAt: isoNow() })
    return null
  }
  return status
}

export function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

export function acquireLock(layout, jobId) {
  const file = join(layout.root, 'jobs', 'lock')
  mkdirSync(join(layout.root, 'jobs'), { recursive: true })
  // O_EXCL: two CLIs starting at the same moment must not both believe they own
  // the lock (existsSync + writeFileSync is not atomic).
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: isoNow(), jobId }))
      } finally {
        closeSync(fd)
      }
      try { sweepImportStages(layout) } catch { /* stale cleanup must not strand the new lock */ }
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let lock = null
      try { lock = JSON.parse(readFileSync(file, 'utf8')) } catch { lock = null }
      if (lock === null || !Number.isSafeInteger(lock.pid) || lock.pid <= 0) {
        throw new Error('任务锁正在初始化或无法读取，请稍后重试；仍失败时请检查任务日志')
      }
      if (isAlive(lock.pid)) {
        throw new Error(`已有任务在运行（${lock.jobId ?? '未知'}），请稍后再试`)
      }
      // stale lock from a dead process: take it over
      try { rmSync(file, { force: true }) } catch { /* retry once */ }
    }
  }
  throw new Error('无法获取任务锁，请稍后再试')
}

export function releaseLock(layout, jobId) {
  const file = join(layout.root, 'jobs', 'lock')
  try {
    const lock = JSON.parse(readFileSync(file, 'utf8'))
    if (lock.jobId !== jobId) return
  } catch {
    return
  }
  rmSync(file, { force: true })
}
