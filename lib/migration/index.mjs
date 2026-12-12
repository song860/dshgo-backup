import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { alreadyWritten, writeConversations } from './writer.mjs'

function check(ok) {
  if (!ok) throw new Error('ConversationV1 数据无效')
}

function text(value) {
  check(typeof value === 'string' && value.trim() !== '')
  return value
}

// Only copy data fields, never adapter-owned event objects.
export function conversationV1(value) {
  check(value?.version === 1 && Array.isArray(value.messages) && value.messages.length > 0)
  const messages = Array.from(value.messages, message => {
    check(['user', 'assistant'].includes(message?.role) && typeof message.text === 'string')
    const { role, time, attachments = [] } = message
    check(time === undefined || (Number.isSafeInteger(time) && time >= 0 && time <= 8640000000000000))
    check(Array.isArray(attachments) && (message.text.trim() || attachments.length))
    return { role, text: message.text, time, attachments: Array.from(attachments, text) }
  })
  check(Array.isArray(value.unmapped))
  const unmapped = Array.from(value.unmapped, row => ({ content: text(row?.content), reason: text(row.reason) }))
  return { version: 1, title: text(value.title), messages, unmapped }
}

// Trusted readers receive only the selected export text, never a storage path.
export async function previewMigration({ adapters, input, source, directory }) {
  if (typeof input !== 'string') throw new Error('需要导出文本')
  const ids = adapters.map(a => text(a.id))
  if (new Set(ids).size !== ids.length) throw new Error('来源 ID 重复')
  const matches = adapters.filter(a => source === undefined ? a.detect(input.slice(0, 4096)) === true : a.id === source)
  if (matches.length !== 1) return { status: 'choose', sources: ids }
  const parsed = await matches[0].parse(input)
  check(Array.isArray(parsed) && parsed.length > 0)
  const conversations = Array.from(structuredClone(parsed), conversationV1)
  const digest = createHash('sha256').update(JSON.stringify(conversations)).digest('hex')
  const parent = realpathSync(directory)
  const duplicate = alreadyWritten(parent, digest)
  let used = false
  return {
    status: 'preview', source: matches[0].id, count: conversations.length, duplicate, readOnly: true,
    conversations: structuredClone(conversations),
    missingAttachments: conversations.flatMap(c => c.messages.flatMap(m => m.attachments)),
    unmapped: structuredClone(conversations.flatMap(c => c.unmapped)),
    async confirm({ confirmed, allowDuplicate } = {}) {
      if (used) throw new Error('请重新预览')
      used = true
      if (confirmed !== true) return { status: 'cancelled' }
      if ((duplicate || alreadyWritten(parent, digest)) && !(duplicate && allowDuplicate === true)) {
        return { status: 'duplicate' }
      }
      return writeConversations(conversations, { directory: parent, digest, duplicate })
    },
  }
}
