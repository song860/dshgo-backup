import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { previewMigration, conversationV1 } from '../../lib/migration/index.mjs'
import { writeConversations } from '../../lib/migration/writer.mjs'
import { decodeLog, listSessionFiles } from '../../lib/core/session.mjs'
import { loadSessionEngine } from '../../lib/core/session-rewrite.mjs'

const sample = { version: 1, title: '示例', messages: [
  { role: 'user', text: '问题', time: 2000, attachments: ['missing.png'] },
  { role: 'assistant', text: '回答', time: 1000 },
], unmapped: [{ content: 'tool/call', reason: '不执行历史工具' }] }
const json = { id: 'json', detect: s => s.startsWith('['), parse: JSON.parse }
const lines = { id: 'lines', detect: s => s.startsWith('Q:'), parse: input => [{
  version: 1, title: '问答', unmapped: [], messages: input.split('\n').map(line => ({
    role: ({ Q: 'user', A: 'assistant' })[line[0]], text: line.slice(2),
  })),
}] }
function setup(t) {
  const parent = realpathSync(tmpdir())
  const directory = mkdtempSync(join(parent, 'migration-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(directory)), parent)
    rmSync(directory, { recursive: true })
  })
  return { directory, adapters: [json, lines], input: JSON.stringify([sample]) }
}

test('uncertain detection, validation and cancellation never write', async t => {
  const opts = setup(t)
  assert.equal((await previewMigration({ ...opts, input: '?' })).status, 'choose')
  const ambiguous = { ...opts, adapters: [json, { ...json, id: 'other' }] }
  assert.equal((await previewMigration(ambiguous)).status, 'choose')
  const preview = await previewMigration({ ...ambiguous, source: 'json' })
  assert.equal(preview.count, 1)
  assert.deepEqual(preview.missingAttachments, ['missing.png'])
  assert.deepEqual(preview.unmapped, sample.unmapped)
  assert.equal((await preview.confirm()).status, 'cancelled')
  await assert.rejects(preview.confirm({ confirmed: true }), /重新预览/)
  for (const role of ['system', 'developer', 'tool']) {
    await assert.rejects(previewMigration({ ...opts, input: JSON.stringify([{ ...sample, messages: [{ role, text: 'x' }] }]) }), /ConversationV1/)
  }
  assert.deepEqual(readdirSync(opts.directory), [])
})

test('second adapter only adds registration', async t => {
  const preview = await previewMigration({ ...setup(t), input: 'Q:你好\nA:收到' })
  assert.equal(preview.source, 'lines')
  assert.deepEqual(preview.conversations[0].messages.map(m => m.role), ['user', 'assistant'])
})

test('engine round trip, snapshot, order and repeat import', async t => {
  if (!await loadSessionEngine()) return t.skip('DSH catalog unavailable')
  const opts = setup(t)
  const preview = await previewMigration(opts)
  preview.conversations[0].messages[0].role = 'system'
  const result = await preview.confirm({ confirmed: true })
  assert.equal(result.readOnly, true)
  const [entry] = listSessionFiles(result.root)
  const log = decodeLog(readFileSync(entry.file), entry.compression)
  assert.equal(log.header.id, result.ids[0])
  const rows = log.events.map(JSON.parse)
  assert.deepEqual(rows.map(r => r.type), ['session/title', 'user/message', 'turn/start', 'step/start',
    'assistant/message', 'step/end', 'turn/end'])
  assert.match(rows[0].data.title, /仅供阅读/)
  assert.match(rows[1].data.content[0].text, /问题.*\n.*missing.png/)
  assert.equal(rows[4].data.message.content[0].text, '回答')
  const again = await previewMigration(opts)
  assert.equal(again.duplicate, true)
  assert.equal((await again.confirm({ confirmed: true })).status, 'duplicate')
  const copy = await (await previewMigration(opts)).confirm({ confirmed: true, allowDuplicate: true })
  assert.notEqual(copy.ids[0], result.ids[0])
  assert.equal(listSessionFiles(result.root).length, 1)
})

test('writer cleans a failed batch including earlier sessions', async t => {
  if (!await loadSessionEngine()) return t.skip('DSH catalog unavailable')
  const { directory } = setup(t)
  const valid = conversationV1(sample)
  const broken = structuredClone(valid)
  broken.messages[0].time = 1n
  await assert.rejects(writeConversations([valid, broken], { directory, digest: 'a'.repeat(64) }), /BigInt/)
  assert.deepEqual(readdirSync(directory), [])
})
