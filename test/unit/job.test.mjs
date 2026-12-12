import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupLayout } from '../../lib/core/paths.mjs'
import { acquireLock, ensureLayout, errorSummary, jobLogTail, releaseLock } from '../../lib/core/job.mjs'

test('live locks do not expire and failed contenders cannot release them', () => {
  const root = mkdtempSync(join(tmpdir(), `dshgo-job-${process.pid}-`))
  try {
    const layout = backupLayout(root)
    ensureLayout(layout)
    const file = join(layout.jobs, 'lock')
    const owner = JSON.stringify({ pid: process.pid, jobId: 'owner', startedAt: '2000-01-01T00:00:00Z' })
    writeFileSync(file, owner)
    assert.throws(() => acquireLock(layout, 'contender'), /已有任务在运行/)
    releaseLock(layout, 'contender')
    assert.equal(readFileSync(file, 'utf8'), owner)
    writeFileSync(file, '')
    assert.throws(() => acquireLock(layout, 'contender'), /初始化|无法读取/)
    assert.equal(readFileSync(file, 'utf8'), '')
    writeFileSync(file, JSON.stringify({ pid: 999999, jobId: 'dead' }))
    acquireLock(layout, 'replacement')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).jobId, 'replacement')
    releaseLock(layout, 'replacement')
  } finally {
    // root is the exact directory returned by mkdtempSync above.
    rmSync(root, { recursive: true, force: true })
  }
})

test('log fallback is bounded, sanitized and confined to a task log basename', () => {
  const root = mkdtempSync(join(tmpdir(), `dshgo-log-${process.pid}-`))
  try {
    const layout = backupLayout(root)
    ensureLayout(layout)
    writeFileSync(join(layout.logs, 'cli-test.log'), `${'prefix\n'.repeat(10000)}\u001b[31m错误：token=synthetic-secret\n`)
    const tail = jobLogTail(layout, { logFile: 'cli-test.log' })
    assert.match(tail, /错误/)
    assert.ok(tail.length <= 1200)
    assert.ok(!tail.includes('synthetic-secret'))
    assert.ok(!tail.includes('\u001b'))
    assert.equal(jobLogTail(layout, { logFile: '../secret' }), '')
    assert.equal(jobLogTail(layout, { logFile: '/tmp/cli-test.log' }), '')
    assert.equal(errorSummary('Bearer synthetic-secret'), 'Bearer [已隐藏]')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
