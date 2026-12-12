import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RESTORE_STEP_DEFS, createRestoreSteps, setRestoreStep, stepAction, restoreOutcome } from '../../lib/core/restore-steps.mjs'

test('the step order is fixed and plugin data follows plugins', () => {
  assert.deepEqual(RESTORE_STEP_DEFS.map((step) => step.id), [
    'workspace', 'attachments', 'sessions', 'settings', 'preferences', 'engine', 'plugins', 'plugin-data', 'environment',
  ])
})

test('steps the user did not select never make a restore partial', () => {
  const steps = createRestoreSteps({ sessions: true })
  setRestoreStep(steps, 'sessions', { action: 'done', counts: { restored: 2 } })
  const outcome = restoreOutcome(steps)
  assert.equal(outcome.state, 'done')
  assert.equal(outcome.restored, 2)
  assert.deepEqual(outcome.failedSteps, [])
})

test('a partial step reports partial while another step succeeded', () => {
  const steps = createRestoreSteps({ sessions: true, settings: true })
  setRestoreStep(steps, 'sessions', { action: 'partial', counts: { restored: 2, skipped: 1 }, reason: '1 条会话缺少工作区' })
  setRestoreStep(steps, 'settings', { action: 'done', counts: { restored: 1 } })
  const outcome = restoreOutcome(steps)
  assert.equal(outcome.state, 'partial')
  assert.equal(outcome.reason, '1 条会话缺少工作区')
  assert.equal(outcome.nothingRestored, false)
})

test('nothing restored but reported failures is partial with an explicit reason', () => {
  const steps = createRestoreSteps({ plugins: true })
  setRestoreStep(steps, 'plugins', { action: 'failed', counts: { restored: 0, failed: 1 }, reason: '插件安装失败' })
  const outcome = restoreOutcome(steps)
  assert.equal(outcome.state, 'partial')
  assert.match(outcome.reason, /^没有恢复任何内容：插件安装失败/u)
  assert.equal(outcome.nothingRestored, true)
})

test('an authorization block with no success is failed, not partial', () => {
  const steps = createRestoreSteps({ engine: true })
  setRestoreStep(steps, 'engine', { action: 'blocked', reason: '引擎配置需 --allow-engine' })
  const outcome = restoreOutcome(steps)
  assert.equal(outcome.state, 'failed')
  assert.match(outcome.reason, /没有恢复任何内容/u)
})

test('verified re-use is counted but is not a problem', () => {
  const steps = createRestoreSteps({ sessions: true, settings: true })
  setRestoreStep(steps, 'sessions', { action: 'done', counts: { restored: 0, reused: 3 } })
  setRestoreStep(steps, 'settings', { action: 'done', counts: { restored: 1 } })
  const outcome = restoreOutcome(steps)
  assert.equal(outcome.state, 'done')
  assert.equal(outcome.reused, 3)
  assert.equal(outcome.restored, 1)
})

test('stepAction keeps expected skips apart from problem skips', () => {
  assert.equal(stepAction({ restored: 1 }), 'done')
  assert.equal(stepAction({ restored: 2, failed: 1 }), 'partial')
  assert.equal(stepAction({ restored: 0, failed: 1 }), 'failed')
  assert.equal(stepAction({ restored: 0, problem: 1 }), 'failed')
  assert.equal(stepAction({ restored: 0, failed: 1, blocked: 1 }), 'blocked')
})
