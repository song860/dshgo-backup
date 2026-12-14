// V4 records are kept at their original coordinates, including ignorable events.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DELIVERY = 'session-log-deepseek/delivery-accepted'
export const HISTORICAL_DELIVERY = 'plugin:dshgo-backup/delivery-accepted'
const CATALOG = 'subagent/catalog'
const EVENT_FIELDS = new Set(['type', 'seq', 'time', 'data', 'ignorable', 'sourceEventSeqs', 'surfaceOp'])
const V4_TYPES = new Set(`
  action-cards/decision team/mode workspace-root/change
  agent-preset/selected agent/inbox/spliced approval/asked approval/decided approval/policy
  assistant/attempt assistant/message command/done command/run compaction/end compaction/prune
  compaction/start compaction/summary deliverables/presented developer/message feedback/message-delete
  feedback/message-put feedback/record goal/change hook/invoked hook/result image/offload job/registered
  job/settled llm/retry llm/retry-started model/selection permission/preset plan/mode request/context
  request/header sandbox/mode schedule/change ${DELIVERY} session/end-seed session/title
  session/title-llm-request step/end step/start ${CATALOG} subagent/descriptor subagent/model-selection-policy
  system/message team/member team/message/delivered team/message/queued team/task todo/write
  tool-workflow/agent-end tool-workflow/agent-start tool-workflow/run-end tool-workflow/run-start tool/call
  tool/ptc-dispatch tool/ptc-dispatch-start tool/result turn/end turn/start user/message
  web/deepseek-search-llm-request working-directory/change workspace/changes
`.trim().split(/\s+/))

const isCount = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const SURFACE_ROLES = new Map([
  ['user/message', 'user'], ['assistant/message', 'assistant'], ['developer/message', 'developer'],
  ['system/message', 'system'], ['tool/result', 'tool'],
])

function assertSurfaceMessage(row) {
  const role = SURFACE_ROLES.get(row.type)
  if (!role) return
  const message = role === 'user' ? row.data : row.data?.message
  if (!isRecord(message) || message.role !== role || typeof message.id !== 'string' || message.id === ''
    || !Array.isArray(message.content) || !isRecord(message.source) || typeof message.source.kind !== 'string'
    || message.source.kind === '') throw new Error(`事件 ${row.seq} 的消息结构无效`)
  const op = row.surfaceOp
  if (op !== 'append' && (!isRecord(op) || op.op !== 'replace' || Object.keys(op).length !== 3
    || !isCount(op.startSeq) || !isCount(op.endSeq))) throw new Error(`事件 ${row.seq} 的消息操作无效`)
}

// A standalone CLI still checks the v4 envelope. Use the installed catalog for
// full admission on hosts that provide it, without adding a package dependency.
export async function loadSessionEngine(root = process.env.DSH_ROOT ?? '/opt/dsh') {
  const engineRequire = createRequire(resolve(root, 'package.json'))
  const load = async (name) => {
    let file
    try { file = engineRequire.resolve(`@deepseek-ai/${name}`) } catch (error) {
      if (error.code === 'MODULE_NOT_FOUND') return null
      throw error
    }
    return import(pathToFileURL(file).href)
  }
  const format = await load('dsh-session-format-catalog')
  if (!format) return null
  const [session, attachments] = await Promise.all([load('dsh-session'), load('dsh-attachment-local')])
  return { catalog: format.sessionFormatCatalog, knownTypes: session?.KNOWN_SESSION_EVENT_TYPES, readImage: attachments?.readImageFile }
}

export function readSessionEvents(log, knownTypes = V4_TYPES) {
  let cut
  const rows = log.events.map((line, seq) => {
    let row
    try { row = JSON.parse(line) } catch { throw new Error(`事件 ${seq} 的 JSON 损坏`) }
    if (!isRecord(row) || typeof row.type !== 'string' || !Number.isSafeInteger(row.time) || !Object.hasOwn(row, 'data')
      || Object.keys(row).some((key) => !EVENT_FIELDS.has(key)) || (row.ignorable !== undefined && row.ignorable !== true)) {
      throw new Error(`事件 ${seq} 的 v4 格式无效`)
    }
    if (!isCount(row.seq) || row.seq !== seq) throw new Error(`事件序号不连续：位置 ${seq}`)
    if (!knownTypes.has(row.type) && row.ignorable !== true) throw new Error(`事件 ${seq} 使用未知的必需类型：${row.type}`)
    assertSurfaceMessage(row)
    if (row.type === 'session/end-seed') {
      if (!isRecord(row.data) || (row.data.inherited !== undefined && typeof row.data.inherited !== 'boolean')) {
        throw new Error(`事件 ${seq} 的继承结束标记无效`)
      }
      if (row.data.inherited === true) cut = seq
    }
    if (row.type === DELIVERY) {
      const version = row.data?.sessionFormatVersion ?? 0
      if (!isRecord(row.data) || !isCount(version) || (version === 4 && (
        typeof row.data.sessionId !== 'string' || row.data.sessionId === '' || !isCount(row.data.throughSeq) || row.data.throughSeq >= seq
      ))) throw new Error(`事件 ${seq} 的投递确认无效`)
    }
    return row
  })
  if (log.header.isSeeded !== (cut !== undefined)) throw new Error('会话头部与继承结束标记不一致')
  return { rows, cut: cut ?? 0 }
}

export function rewriteSession({ log, parsed, newId, parentId = log.header.parentSession, children = new Map() }) {
  const header = { ...log.header, id: newId }
  if (parentId !== undefined) header.parentSession = parentId
  let deliveryRewritten = 0
  let catalogRewritten = 0
  const unmappedChildren = new Set()
  const events = parsed.rows.map((row, seq) => {
    if (seq >= parsed.cut && row.type === DELIVERY && row.data.sessionFormatVersion === 4) {
      deliveryRewritten++
      return JSON.stringify({ ...row, type: HISTORICAL_DELIVERY, ignorable: true })
    }
    if (seq >= parsed.cut && row.type === CATALOG) {
      const oldChild = row.data?.childId
      if (children.has(oldChild)) {
        catalogRewritten++
        return JSON.stringify({ ...row, data: { ...row.data, childId: children.get(oldChild) } })
      }
      if (typeof oldChild === 'string') unmappedChildren.add(oldChild)
    }
    return parsed.changed?.has(seq) ? JSON.stringify(row) : log.events[seq]
  })
  return {
    header, events, deliveryRewritten, catalogRewritten, unmappedChildren: [...unmappedChildren],
    eventsChanged: deliveryRewritten + catalogRewritten + (parsed.changed?.size ?? 0) > 0,
  }
}

export function validateRestoredSession(log, expected, engine) {
  const { rows, cut } = readSessionEvents(log, engine?.knownTypes)
  if (log.header.id !== expected.id || log.header.parentSession !== expected.parentSession
    || cut !== expected.cut || rows.length !== expected.events || log.tornTail) {
    throw new Error('暂存会话回读结果与恢复计划不一致')
  }
  if (rows.some((row) => row.seq >= cut && row.type === DELIVERY && row.data.sessionFormatVersion === 4
    && row.data.sessionId !== log.header.id)) throw new Error('当前代投递确认属于其他会话')
  if (engine) {
    const reader = engine.catalog.createRestore(log.header, { recovery: 'strict', validation: 'current' })
    for (const row of rows) reader.decodeRow(row)
    const artifact = reader.finish()
    if (artifact.inheritedEventCount !== cut || artifact.events.length !== rows.length) {
      throw new Error('DSH 引擎解码结果与恢复计划不一致')
    }
  }
}
