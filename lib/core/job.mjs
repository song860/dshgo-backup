// Job status files and the single-writer lock. The UI only ever reads these.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { isoNow, timestamp } from './paths.mjs'

const STALE_MS = 30 * 60 * 1000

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

export function latestStatus(layout) {
  let names
  try {
    names = readdirSync(layout.jobs, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return null
  }
  // Directory names carry a timestamp plus a random suffix: two jobs started in
  // the same second can sort either way, so pick by startedAt instead.
  let best = null
  for (const name of names) {
    const status = readStatus(layout, name)
    if (status === null) continue
    if (best === null || String(status.startedAt ?? '') > String(best.startedAt ?? '')) best = status
  }
  return best
}

export function runningStatus(layout) {
  const status = latestStatus(layout)
  if (!status || status.state !== 'running') return null
  if (status.pid && !isAlive(status.pid)) {
    writeStatus(layout, status.id, { state: 'failed', phase: 'interrupted', error: '进程已退出' })
    return null
  }
  return status
}

function isAlive(pid) {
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
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let lock = null
      try { lock = JSON.parse(readFileSync(file, 'utf8')) } catch { lock = null }
      const age = lock === null ? Number.POSITIVE_INFINITY : Date.now() - Date.parse(lock.startedAt)
      if (lock !== null && lock.pid && isAlive(lock.pid) && age < STALE_MS) {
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