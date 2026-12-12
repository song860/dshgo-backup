import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COPY_CHUNK_BYTES, checkImportSpace, copyArchive, createImportStage, fileDigest, finishImportStage, streamCopy, sweepImportStages } from '../../lib/core/archive-io.mjs'

async function fixture(fn) {
  const root = mkdtempSync(join(tmpdir(), `archive-io-${process.pid}-`))
  const source = join(root, 'source.tar'), part = join(root, 'archive.part')
  writeFileSync(source, Buffer.alloc(COPY_CHUNK_BYTES * 3 + 17, 65))
  try { await fn({ root, source, part }) } finally { rmSync(root, { recursive: true, force: true }) }
}
for (const fault of ['short', 'hash', 'changed', 'tar']) {
  test(`${fault} failure falls back exactly once to bounded stream copy`, () => fixture(async ({ source, part }) => {
    let copies = 0, streams = 0, validations = 0
    const result = await copyArchive(source, part, {
      io: {
        copy: (s, d) => { copies++; copyFileSync(s, d); if (fault === 'short') writeFileSync(d, 'short'); if (fault === 'hash') writeFileSync(d, Buffer.alloc(statSync(s).size, 66)); if (fault === 'changed') writeFileSync(s, Buffer.alloc(statSync(s).size + 1, 67)) },
        stream: async (s, d) => { streams++; await streamCopy(s, d) },
      },
      validate: () => { validations++; if (fault === 'tar' && validations === 1) throw new Error('tar 读取失败') },
    })
    assert.equal(copies, 1); assert.equal(streams, 1)
    assert.equal(result.attempts.length, 2)
    assert.equal(result.sha256, await fileDigest(source))
    assert.equal(await fileDigest(part), result.sha256)
    assert.equal(statSync(part).mode & 0o777, 0o600)
  }))
}
test('two failures carry safe stage, attempts and both sizes', () => fixture(async ({ source, part }) => {
  await assert.rejects(copyArchive(source, part, { validate: () => { throw new Error('tar 读取失败：不是有效 tar 归档') } }), (error) => {
    assert.match(error.message, /源归档无法读取（2 次）/)
    assert.equal(error.importDiagnostics.attempts.length, 2)
    for (const attempt of error.importDiagnostics.attempts) {
      assert.equal(attempt.stage, 'structure'); assert.equal(attempt.sourceBytes, attempt.targetBytes)
    }
    return true
  })
}))
test('space preflight fails before any copy and does not retry', () => fixture(async ({ source, part, root }) => {
  let copies = 0
  await assert.rejects(copyArchive(source, part, { io: { copy: () => { copies++ }, space: (dir, n) => checkImportSpace(dir, n, () => 0) } }), /空间不足/)
  assert.equal(copies, 0); assert.equal(existsSync(part), false)
  assert.throws(() => checkImportSpace(root, 100, () => 99), { exitCode: 5 })
}))
test('fallback reclaims its first copy before checking remaining space', () => fixture(async ({ root, source, part }) => {
  const bytes = statSync(source).size
  const result = await copyArchive(source, part, { reserveBytes: bytes,
    io: {
      copy: (s, d) => writeFileSync(d, Buffer.alloc(bytes, 66)),
      space: (dir, needed) => checkImportSpace(dir, needed, () => Math.floor(bytes * 2.5) - (existsSync(part) ? statSync(part).size : 0)),
    },
  })
  assert.equal(result.attempts.length, 2)
  assert.equal(result.sha256, await fileDigest(source))
}))

test('stream fallback reads bounded chunks without whole-file buffers', () => fixture(async ({ source, part }) => {
  // The source spans multiple highWaterMarks. Forbid whole-file fs reads in a
  // child integration test too; here exercise the real streaming implementation.
  const result = await copyArchive(source, part, { io: { copy: () => { throw new Error('native copy unavailable') } } })
  assert.ok(result.bytes > COPY_CHUNK_BYTES * 3)
  assert.equal(result.attempts[1].method, 'stream')
  assert.equal(result.sha256, await fileDigest(part))
}))
test('task lifecycle cleans ordinary leftovers, preserves requested part and active owner', () => fixture(async ({ root }) => {
  const layout = { tmp: join(root, 'tmp') }; mkdirSync(layout.tmp)
  const dead = createImportStage(layout, 'dead')
  writeFileSync(join(dead, 'archive.part'), 'ordinary')
  writeFileSync(join(dead, 'owner.json'), JSON.stringify({ pid: 2147483647, keep: false }))
  const retained = createImportStage(layout, 'retained')
  writeFileSync(join(retained, 'archive.part'), 'diagnostic')
  writeFileSync(join(retained, 'extra'), 'remove me')
  assert.equal(finishImportStage(retained, true), join(retained, 'archive.part'))
  const active = createImportStage(layout, 'active')
  sweepImportStages(layout)
  assert.equal(existsSync(dead), false)
  assert.deepEqual(readdirSync(retained).sort(), ['archive.part', 'owner.json'])
  assert.ok(existsSync(active))
  assert.equal(statSync(retained).mode & 0o777, 0o700)
  finishImportStage(active)
  assert.equal(readFileSync(join(retained, 'archive.part'), 'utf8'), 'diagnostic')
}))
