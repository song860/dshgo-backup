import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sessionDir } from '../core/paths.mjs'
import { encodeLog, decodeLog, logName, newSessionId } from '../core/session.mjs'
import { loadSessionEngine, validateRestoredSession } from '../core/session-rewrite.mjs'

export function alreadyWritten(directory, digest) {
  return existsSync(join(directory, digest))
}

function makeLog({ title, messages }) {
  const id = newSessionId()
  const createdAt = messages[0].time ?? Date.now()
  const header = { type: 'session', version: 4, id, createdAt, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
  const events = [JSON.stringify({ type: 'session/title', seq: 0, time: createdAt,
    data: { title: `【仅供阅读】${title}`, source: { kind: 'user' }, messageSeqs: [] } })]
  let turn = 0
  for (const { role, text, time, attachments } of messages) {
    const body = [text, ...attachments.map(ref => `【附件未迁移：${ref}】`)].join('\n')
    const source = role === 'user' ? { kind: 'user' } : { kind: 'model', provider: 'external-import', model: 'unknown' }
    const message = { id: randomUUID(), role, source, content: [{ type: 'text', text: body }] }
    const append = (type, data, surfaceOp) => events.push(JSON.stringify({ type, seq: events.length, time: time ?? createdAt, data, surfaceOp }))
    if (role === 'user') {
      append('user/message', message, 'append')
      continue
    }
    turn++
    const step = { turn, step: 1 }
    append('turn/start', { turn })
    append('step/start', step)
    append('assistant/message', { ...step, message, stream: [] }, 'append')
    append('step/end', step)
    append('turn/end', { turn })
  }
  return { header, events }
}

// A fresh isolated session root per batch. Never merge into a live DSH_HOME.
export async function writeConversations(conversations, { directory, digest, duplicate }) {
  const engine = await loadSessionEngine()
  if (!engine?.catalog) throw new Error('无法加载 DSH 会话校验器')
  if (!/^[a-f0-9]{64}$/.test(digest) || realpathSync(directory) !== directory) throw new Error('迁移目标无效')
  const root = join(directory, duplicate ? `${digest}-${randomUUID()}` : digest)
  mkdirSync(root, { mode: 0o700 }) // exclusive, outside cleanup scope
  try {
    const ids = []
    for (const conversation of conversations) {
      const log = makeLog(conversation)
      const id = log.header.id
      const dir = sessionDir(join(root, 'sessions'), undefined, id)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = join(dir, logName('zstd'))
      writeFileSync(file, encodeLog(log), { flag: 'wx', mode: 0o600 })
      validateRestoredSession(decodeLog(readFileSync(file), 'zstd'), { id, cut: 0, events: log.events.length }, engine)
      ids.push(id)
    }
    const receipt = { status: 'written', readOnly: true, ids, digest }
    writeFileSync(join(root, 'migration.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
    return { ...receipt, root }
  } catch (error) {
    if (dirname(root) === directory && realpathSync(root) === root) rmSync(root, { recursive: true })
    throw error
  }
}
