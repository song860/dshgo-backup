import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { constants, zstdCompressSync } from 'node:zlib'
import { decodeLog, encodeLog } from '../../lib/core/session.mjs'
import { DELIVERY, HISTORICAL_DELIVERY, loadSessionEngine, readSessionEvents, rewriteSession, validateRestoredSession } from '../../lib/core/session-rewrite.mjs'

const OLD = 'session-source'
const NEW = 'session-restored'
const header = (fields = {}) => ({ type: 'session', version: 4, id: OLD, createdAt: 1, isSeeded: false, delegationDepth: 0, ...fields })
const row = (seq, type, data, fields = {}) => ({ type, seq, time: 10 + seq, data, ...fields })
const message = (seq) => row(seq, 'user/message', {
  id: `message-${seq}`, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: '测试' }],
}, { surfaceOp: 'append' })
const acceptance = (seq, id, throughSeq, sessionFormatVersion = 4) => row(seq, DELIVERY, { sessionId: id, sessionFormatVersion, throughSeq })
const makeLog = (head, rows, compression = 'zstd') => decodeLog(encodeLog({ header: head, events: rows.map((r) => JSON.stringify(r)), compression }), compression)

test('rewrite preserves inherited and older-format confirmations, event coordinates and opaque rows', () => {
  const rows = [message(0), acceptance(1, 'ancestor', 0), row(2, 'session/end-seed', { inherited: true }), message(3),
    acceptance(4, OLD, 3), row(5, 'session/end-seed', { inherited: true }), message(6), acceptance(7, OLD, 6),
    acceptance(8, OLD, 4, 3), row(9, 'example/custom', { id: OLD }, { ignorable: true }),
    row(10, 'subagent/catalog', { version: 1, childId: 'old-child', childCreatedAt: 2, mode: 'unknown' }),
    row(11, 'subagent/catalog', { version: 1, childId: 'unrestored', childCreatedAt: 3, mode: 'unknown' })]
  const log = makeLog(header({ isSeeded: true, parentSession: 'old-parent' }), rows)
  const args = { log, parsed: readSessionEvents(log), newId: NEW, parentId: 'new-parent', children: new Map([['old-child', 'new-child']]) }
  assert.equal(args.parsed.cut, 5)
  const result = rewriteSession(args)
  assert.deepEqual(result, rewriteSession(args))
  assert.equal(result.header.id, NEW)
  assert.equal(result.header.parentSession, 'new-parent')
  assert.equal(result.deliveryRewritten, 1)
  assert.equal(result.catalogRewritten, 1)
  assert.deepEqual(result.unmappedChildren, ['unrestored'])
  for (const seq of [1, 4, 5, 8, 9, 11]) assert.equal(result.events[seq], log.events[seq])
  assert.deepEqual(JSON.parse(result.events[7]), { ...rows[7], type: HISTORICAL_DELIVERY, ignorable: true })
  assert.equal(JSON.parse(result.events[10]).data.childId, 'new-child')
  assert.deepEqual(result.events.map((line) => JSON.parse(line).seq), rows.map(({ seq }) => seq))
})

test('rejects missing or unexpected inherited markers, gaps and unknown required records', () => {
  assert.throws(() => readSessionEvents(makeLog(header({ isSeeded: true }), [message(0)])), /继承结束/)
  assert.throws(() => readSessionEvents(makeLog(header(), [row(0, 'session/end-seed', { inherited: true })])), /继承结束/)
  assert.throws(() => readSessionEvents(makeLog(header(), [message(1)])), /序号不连续/)
  assert.throws(() => readSessionEvents(makeLog(header(), [row(0, 'new/required', {})])), /未知的必需类型/)
  assert.throws(() => readSessionEvents(makeLog(header(), [row(0, 'new/required', {}, { ignorable: false })])), /格式无效/)
  assert.throws(() => readSessionEvents(makeLog(header(), [message(0), acceptance(1, OLD, 1)])), /投递确认无效/)
  assert.throws(() => readSessionEvents({ header: header(), events: ['{'] }), /JSON 损坏/)
  assert.equal(readSessionEvents(makeLog(header({ isSeeded: true }), [row(0, 'session/end-seed', { inherited: true })])).cut, 0)
})

test('plain and zstd recovery keep only complete records from a torn tail', () => {
  const first = JSON.stringify(message(0))
  const plain = encodeLog({ header: header(), events: [first], compression: 'none' })
  const tail = Buffer.from(`${JSON.stringify(message(1))}\n{"type":`)
  const expected = [first, JSON.stringify(message(1))]
  const plainLog = decodeLog(Buffer.concat([plain, tail]), 'none')
  assert.equal(plainLog.tornTail, true)
  assert.deepEqual(plainLog.events, expected)
  const zstd = encodeLog({ header: header(), events: [first], compression: 'zstd' })
  const frame = zstdCompressSync(tail, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const compressedLog = decodeLog(Buffer.concat([zstd, frame.subarray(0, -2)]), 'zstd')
  assert.equal(compressedLog.tornTail, true)
  assert.deepEqual(compressedLog.events, expected)
  assert.deepEqual(compressedLog.frames, [], 'recovered records require reframing')
})

import { restoreTestSession } from '../engine-session.mjs'

test('installed v4 admission and official request contribution use a fresh watermark', async (t) => {
  const engine = await loadSessionEngine()
  if (!engine) return t.skip('DSH engine unavailable')
  const require = createRequire(resolve(process.env.DSH_ROOT ?? '/opt/dsh', 'package.json'))
  const load = (name) => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href)
  const [{ SessionLogDeepSeekService }, { Context }] = await Promise.all([
    load('dsh-session-log-deepseek'), load('cordis'),
  ])
  const source = makeLog(header(), [message(0), acceptance(1, OLD, 0), message(2)])
  function admit(head, events) {
    const reader = engine.catalog.createRestore(head, { recovery: 'strict', validation: 'current' })
    for (const line of events) reader.decodeRow(JSON.parse(line))
    return reader.finish()
  }
  assert.throws(() => admit({ ...source.header, id: NEW }, source.events), /marker names the wrong Session/)
  const restored = rewriteSession({ log: source, parsed: readSessionEvents(source), newId: NEW })
  validateRestoredSession({ ...restored, tornTail: false }, { id: NEW, cut: 0, events: 3 }, engine)
  const admitted = admit(restored.header, restored.events)
  const ctx = new Context()
  const session = await restoreTestSession(load, ctx, NEW, admitted)
  let prepare
  ctx.provide('sessions', { get: (id) => id === NEW ? session : undefined })
  ctx.provide('deepseekLlmApiExtensions', { registerHeader() {}, register: (name, extension) => {
    assert.equal(name, 'dsh_session_log')
    prepare = extension.prepare
  } })
  new SessionLogDeepSeekService(ctx, { enabled: { get: () => true }, maxBytes: 1024 * 1024 })
  const first = await prepare({ sessionId: NEW, hostname: 'api.deepseek.com' })
  assert.equal(first.value.session.id, NEW)
  assert.equal(first.value.afterSeq, -1)
  assert.deepEqual(first.value.events.slice(0, 3).map(({ seq }) => seq), [0, 1, 2])
  assert.equal(first.value.events[1].data.sessionId, OLD)
  first.accept()
  const next = await prepare({ sessionId: NEW, hostname: 'api.deepseek.com' })
  assert.equal(next.value.afterSeq, first.value.throughSeq)
  assert.equal(next.value.events[0].seq, first.value.throughSeq + 1)
  assert.equal(next.value.events[0].data.sessionId, NEW)
})
