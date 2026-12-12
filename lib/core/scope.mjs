// Shared scope vocabulary. Presets only expand values; exporters never branch on a preset.
export const SCOPE_KINDS = Object.freeze([
  'sessions', 'settings', 'preferences', 'engine',
  'workspace', 'plugins', 'plugin-data', 'attachments', 'environment',
])
export const DEFAULT_SCOPE = Object.freeze(['sessions', 'settings'])
export const PRESETS = Object.freeze({
  quick: DEFAULT_SCOPE,
  full: SCOPE_KINDS.filter((kind) => kind !== 'attachments'),
})
const LABELS = Object.freeze({
  sessions: '会话', settings: '基础设置', preferences: '个人偏好', engine: '引擎配置',
  workspace: '工作区', plugins: '插件', 'plugin-data': '插件数据', attachments: '附件', environment: '依赖清单',
})

// Staged development: selecting these values must not claim their payload exists.
// Extend this list only when that kind's actual export/restore implementation lands.
export const IMPLEMENTED_SCOPE_KINDS = SCOPE_KINDS
export function pendingScopeKinds(scope) {
  return scopeToKinds(scope).filter((kind) => !IMPLEMENTED_SCOPE_KINDS.includes(kind))
}

/** Arrays are legacy backupRange; objects accept kinds or the persisted backupRange. */
export function normalizeScope(raw = DEFAULT_SCOPE, { strict = true } = {}) {
  const object = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  const input = Array.isArray(raw) ? raw : object?.kinds ?? object?.backupRange
  if (!Array.isArray(input)) {
    if (strict) throw new Error('范围需要一个选项数组')
    return { kinds: [...DEFAULT_SCOPE], includeArchived: false }
  }
  const unknown = input.filter((kind) => !SCOPE_KINDS.includes(kind))
  if (strict && unknown.length > 0) throw new Error(`范围不支持：${unknown.map(String).join('、')}`)
  const kinds = SCOPE_KINDS.filter((kind) => input.includes(kind))
  const archived = object?.includeArchived
  if (strict && archived !== undefined && typeof archived !== 'boolean') throw new Error('含已归档需要布尔值')
  let includeArchived = archived === true
  if (!strict && !kinds.includes('sessions')) {
    const index = kinds.indexOf('attachments')
    if (index !== -1) kinds.splice(index, 1)
    includeArchived = false
  }
  if (!strict && !kinds.includes('plugins')) {
    const index = kinds.indexOf('plugin-data')
    if (index !== -1) kinds.splice(index, 1)
  }
  return { kinds, includeArchived }
}

/** Validate at submission time; an empty selection remains editable in the panel. */
export function validateScope(raw) {
  const scope = normalizeScope(raw)
  if (scope.kinds.length === 0) throw new Error('至少选择一项备份内容')
  if (scope.kinds.includes('attachments') && !scope.kinds.includes('sessions')) throw new Error('附件需要先勾选会话')
  if (scope.kinds.includes('plugin-data') && !scope.kinds.includes('plugins')) throw new Error('插件数据需要先勾选插件')
  if (scope.includeArchived && !scope.kinds.includes('sessions')) throw new Error('含已归档需要先勾选会话')
  return scope
}
export function scopeToKinds(raw) { return [...normalizeScope(raw).kinds] }
export function scopeLabel(raw) { return scopeToKinds(raw).map((kind) => LABELS[kind]).join(' + ') }
export function kindLabel(kind) { return LABELS[kind] ?? kind }
