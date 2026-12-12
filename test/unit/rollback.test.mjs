import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, openSync, closeSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Buffer } from '../../lib/core/manifest.mjs'
import { checkSessionReceipt, inspectRestoredSession, rollbackReason, sessionInUse } from '../../lib/core/rollback.mjs'

const dir = mkdtempSync(join(tmpdir(), `dshgo-rb-${process.pid}-`))
const file = join(dir, 'log')
const first = Buffer.from('{"seq":0}\n{"seq":1}\n')
writeFileSync(file, first)
const receipt = { newId: 'session-x', file, bytes: first.length, sha256: sha256Buffer(first) }
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

test('an untouched log matches its receipt', () => {
  assert.deepEqual(checkSessionReceipt(file, receipt), { ok: true })
})

test('a log with new events is not rolled back', () => {
  appendFileSync(file, '{"seq":2}\n')
  assert.equal(checkSessionReceipt(file, receipt).reason, 'appended')
  writeFileSync(file, first)
})

test('a rewritten log is not rolled back', () => {
  const changed = Buffer.from(first)
  changed[2] = 0x39
  writeFileSync(file, changed)
  assert.equal(checkSessionReceipt(file, receipt).reason, 'changed')
  writeFileSync(file, first)
})

test('a truncated log is not rolled back', () => {
  writeFileSync(file, first.subarray(0, 5))
  assert.equal(checkSessionReceipt(file, receipt).reason, 'truncated')
  writeFileSync(file, first)
})

test('a missing log and an old ledger are reported, not guessed', () => {
  assert.equal(checkSessionReceipt(join(dir, 'gone'), receipt).reason, 'missing')
  assert.equal(checkSessionReceipt(file, { newId: 'session-x', file }).reason, 'no-digest')
})

test('rollbackReason names the state in Chinese', () => {
  assert.match(rollbackReason({ reason: 'appended' }), /新消息/u)
  assert.match(rollbackReason({ reason: 'no-digest' }), /缺少日志摘要/u)
})

test('sessionInUse notices a process holding the log open', () => {
  // the test process itself is excluded by default; include it for the check
  const fd = openSync(file, 'r')
  try {
    const seen = sessionInUse(file, { excludePid: -1 })
    assert.equal(seen.known, true)
    assert.equal(seen.inUse, true)
    assert.equal(seen.pid, process.pid)
  } finally { closeSync(fd) }
  assert.equal(sessionInUse(file).inUse, false)
})

test('inspectRestoredSession refuses a receipt outside the session store', () => {
  const fakeHome = join(dir, 'home')
  const outside = inspectRestoredSession({ dshHome: fakeHome, receipt: { newId: 'session-x', file } })
  assert.equal(outside.status, 'mismatch')
})
