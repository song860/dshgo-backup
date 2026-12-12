// Restore steps: fixed order, honest per-step outcome, one task state.
// This module is pure so the CLI and the panel tell the same story without I/O.

/** Fixed 0.2.0 restore order; plugin data follows the plugin it belongs to. */
export const RESTORE_STEP_DEFS = Object.freeze([
  { id: 'workspace', label: '工作区' },
  { id: 'attachments', label: '附件' },
  { id: 'sessions', label: '会话' },
  { id: 'settings', label: '基础设置' },
  { id: 'preferences', label: '个人偏好' },
  { id: 'engine', label: '引擎配置' },
  { id: 'plugins', label: '插件' },
  { id: 'plugin-data', label: '插件数据' },
  { id: 'environment', label: '依赖' },
])

/**
 * A step the user did not select is `skipped`/not requested: it must never
 * turn a restore into a partial one. A step that was reached starts `pending`.
 */
export function createRestoreSteps(requested = {}) {
  return RESTORE_STEP_DEFS.map(({ id, label }) => {
    const wanted = requested[id] === true
    return {
      id,
      label,
      requested: wanted,
      action: wanted ? 'pending' : 'skipped',
      reason: wanted ? null : '本次未选择',
      counts: {},
    }
  })
}

export function setRestoreStep(steps, id, patch) {
  const row = steps.find((step) => step.id === id)
  if (row === undefined) return null
  Object.assign(row, patch)
  return row
}

/**
 * One rule for every step: failures and problem skips decide the action;
 * expected skips and verified re-use do not.
 */
export function stepAction({ restored = 0, failed = 0, problem = 0, blocked = 0 } = {}) {
  if (blocked > 0) return 'blocked'
  if (failed > 0 || problem > 0) return restored > 0 ? 'partial' : 'failed'
  return 'done'
}

const substantive = (step) => {
  const value = Number(step?.counts?.restored ?? 0)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

const reusedCount = (step) => {
  const value = Number(step?.counts?.reused ?? 0)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * `done` / `partial` / `failed` from the steps themselves.
 *
 * - no problem step → done
 * - any problem together with a substantive success → partial
 * - nothing restored and only authorization/dependency blocks → failed
 * - nothing restored after an attempted, reported failure → partial with an
 *   explicit "没有恢复任何内容" reason (the task did run; its items failed)
 */
export function restoreOutcome(steps) {
  const requested = (Array.isArray(steps) ? steps : []).filter((step) => step.requested === true)
  const problems = requested.filter((step) => ['failed', 'partial', 'blocked'].includes(step.action))
  const restored = requested.reduce((sum, step) => sum + substantive(step), 0)
  const reused = requested.reduce((sum, step) => sum + reusedCount(step), 0)
  const pending = requested.filter((step) => step.action === 'pending')
  if (problems.length === 0) {
    return {
      state: 'done', reason: null, restored, reused,
      nothingRestored: false, failedSteps: [], blockedSteps: [], pendingSteps: pending.map((step) => step.id), steps: requested,
    }
  }
  const blockedOnly = problems.every((step) => step.action === 'blocked')
  const firstReason = problems.find((step) => typeof step.reason === 'string' && step.reason !== '')?.reason
    ?? `${problems[0].label}未完成`
  const state = blockedOnly && restored === 0 ? 'failed' : 'partial'
  const reason = restored === 0 ? `没有恢复任何内容：${firstReason}` : firstReason
  return {
    state,
    reason,
    restored,
    reused,
    nothingRestored: restored === 0,
    failedSteps: problems.map((step) => ({ id: step.id, label: step.label, action: step.action, reason: step.reason ?? null })),
    blockedSteps: requested.filter((step) => step.action === 'blocked').map((step) => step.id),
    pendingSteps: pending.map((step) => step.id),
    steps: requested,
  }
}
