// Archived-session filter: the registry is engine state, so a bad file only
// downgrades the filter. Pure fs reads against a temp DSH_HOME.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { archivedSessionIds } from '../../lib/core/archived.mjs'

const ROOT = join(tmpdir(), `dshgo-archived-test-${process.pid}`)
let counter = 0
function home(name, body) {
  const dir = join(ROOT, `${name}-${counter++}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'storages'), { recursive: true })
  if (body !== undefined) writeFileSync(join(dir, 'storages', 'workspace.json'), body)
  return dir
}
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }))

test('string ids are read and deduped', () => {
  const dir = home('ok', JSON.stringify({ global: { archivedSessionIds: ['a', 'b', 'a'] } }))
  const { ids, warning } = archivedSessionIds(dir)
  assert.equal(warning, null)
  assert.deepEqual([...ids], ['a', 'b'])
})

test('non-string entries are ignored', () => {
  const dir = home('mixed', JSON.stringify({ global: { archivedSessionIds: ['a', 7, null, {}, ''] } }))
  assert.deepEqual([...archivedSessionIds(dir).ids], ['a'])
})

test('a missing registry is normal, no warning', () => {
  const dir = home('missing')
  const { ids, warning } = archivedSessionIds(dir)
  assert.equal(ids.size, 0)
  assert.equal(warning, null)
})

test('a missing global field means no archived sessions', () => {
  const dir = home('noglobal', JSON.stringify({ tables: {} }))
  const { ids, warning } = archivedSessionIds(dir)
  assert.equal(ids.size, 0)
  assert.equal(warning, null)
})

test('a corrupt registry yields an empty set and one warning', () => {
  for (const body of ['{not json', JSON.stringify({ global: { archivedSessionIds: 'a' } })]) {
    const { ids, warning } = archivedSessionIds(home('bad', body))
    assert.equal(ids.size, 0)
    assert.match(warning, /已归档/)
  }
})
