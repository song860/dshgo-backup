import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizeRestore } from '../../lib/core/summary.mjs'

test('success has short title, bounded counts and separate registration', () => {
  const value = summarizeRestore({ state: 'done', restored: 195, workspaces: { restored: 2 } }, 'added')
  assert.deepEqual(value, { title: '恢复完成', subtitle: '工作区 2 · 会话 195', tone: 'good', registration: '已加入工作区列表', reason: null })
  assert.ok(value.subtitle.length < 28)
})
test('any failed step makes a successful subset partial', () => {
  for (const result of [{ restored: 1, failed: 1 }, { restored: 1, settings: { failed: 1 } }, { restored: 1, plugins: { failed: 1 } }, { restored: 1, workspaces: { failed: 1 } }]) {
    assert.equal(summarizeRestore(result).title, '部分完成')
  }
  assert.equal(summarizeRestore({ state: 'partial', result: { restored: 1 } }).tone, 'warn')
})
test('nothing restored on failure is a failed restore; reason is separate', () => {
  const value = summarizeRestore({ state: 'failed', error: '空间不足', result: null })
  assert.equal(value.title, '恢复失败')
  assert.equal(value.subtitle, '')
  assert.equal(value.reason, '空间不足')
  assert.equal(value.tone, 'bad')
})
test('zero counts omitted and at most three count segments', () => {
  assert.equal(summarizeRestore({ restored: 0, settings: { restored: 2 } }).subtitle, '设置 2')
  const value = summarizeRestore({ restored: 123456, workspaces: { restored: 987654 }, settings: { restored: 25 }, plugins: { installed: 2 } })
  assert.equal(value.subtitle.split(' · ').length, 3)
  assert.ok(value.subtitle.length < 28)
  assert.ok(!value.subtitle.includes('…'))
})

 test('dependency-only report and successful subset use accurate result summaries', () => {
  assert.equal(summarizeRestore({ environment: { plan: { missing: [1, 2] } } }).subtitle, '依赖缺失 2 项')
  const result = summarizeRestore({ state: 'partial', environment: { plan: {}, installation: { installed: 1, failed: 1 } } })
  assert.equal(result.title, '部分完成')
  assert.equal(result.subtitle, '依赖安装 1')
})
