import test from 'node:test'
import assert from 'node:assert/strict'
import pkg from '../../package.json' with { type: 'json' }
import { satisfiesDshRange } from '../../lib/core/plugin-restore.mjs'
import { readSessionEvents } from '../../lib/core/session-rewrite.mjs'

test('restore preflight understands both supported DSH ranges', () => {
  for (const version of ['0.2.1-rc.2', '0.2.2-rc.1', '0.3.0-rc.1', '0.3.0']) {
    assert.equal(satisfiesDshRange(pkg.engines.dsh, version), true, version)
  }
  for (const version of ['0.2.1-rc.1', '0.3.0-alpha.1', '0.4.0-rc.1']) {
    assert.equal(satisfiesDshRange(pkg.engines.dsh, version), false, version)
  }
  assert.equal(satisfiesDshRange('unknown || ^0.3.0', '0.2.2'), null)
})

test('standalone v4 restore accepts new event envelopes but rejects unknown required types', () => {
  const events = ['action-cards/decision', 'team/mode', 'workspace-root/change']
    .map((type, seq) => JSON.stringify({ type, seq, time: 1, data: {} }))
  const log = { header: { isSeeded: false }, events }
  assert.equal(readSessionEvents(log).rows.length, 3)
  events.push(JSON.stringify({ type: 'future/unknown', seq: 3, time: 2, data: {} }))
  assert.throws(() => readSessionEvents(log), /未知的必需类型/)
})
