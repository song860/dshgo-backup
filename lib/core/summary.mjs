import { errorSummary } from './job.mjs'

const count = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : 0
const compact = (value) => value < 10000 ? String(value) : `${Math.floor(value / 10000)}万`
/** Pure presentation data: input may be a job status or a result with state. */
export function summarizeRestore(input = {}, registration = null) {
  const result = input.result ?? input
  const failed = count(result.environment?.installation?.failed) + count(result.failed) + count(result.workspaces?.failed) + count(result.settings?.failed) + count(result.plugins?.failed)
  const restored = count(result.environment?.installation?.installed) + (result.environment?.plan ? 1 : 0) + count(result.restored) + count(result.workspaces?.restored) + count(result.settings?.restored) + count(result.plugins?.installed)
  const bad = input.state === 'failed' || input.state === 'partial' || failed > 0
  const title = bad ? (restored > 0 ? '部分完成' : '恢复失败') : '恢复完成'
  const parts = [
    ['工作区', count(result.workspaces?.restored)], ['会话', count(result.restored)],
    ['设置', count(result.settings?.restored)], ['插件', count(result.plugins?.installed)],
    ['依赖安装', count(result.environment?.installation?.installed)],
  ].filter(([, n]) => n > 0).slice(0, 3)
  const registrations = { added: '已加入工作区列表', pending: '正在加入工作区', gone: '目录已不在',
    failed: '未加入工作区', partial: '部分已加入工作区', off: '未加入工作区', unavailable: '未加入工作区' }
  const state = typeof registration === 'string' ? registration : registration?.state
  const reason = errorSummary(input.error ?? result.error ?? '') || null
  return { title, subtitle: parts.map(([label, n]) => `${label} ${compact(n)}`).join(' · ') || (result.environment?.plan ? `依赖缺失 ${count(result.environment.plan.missing?.length)} 项` : ''),
    tone: title === '恢复完成' ? 'good' : title === '部分完成' ? 'warn' : 'bad',
    registration: registrations[state] ?? null, reason }
}
