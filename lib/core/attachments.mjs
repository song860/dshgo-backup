// DSH v4 attachment references occur in typed content slots, never in arbitrary tool JSON.
import { chmodSync, copyFileSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { sha256File } from './manifest.mjs'
import { isInside, isSafeArchivePath } from './paths.mjs'

const DIGEST = /^sha256:([a-f0-9]{64})$/u
const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
const IMAGE_MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const count = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)

function validLeaf(name) {
  return typeof name === 'string' && name !== '' && name === name.trim() && !name.endsWith('.')
    && !/[\/\\\u0000-\u001f\u007f<>:"|?*]/u.test(name) && Buffer.byteLength(name) <= 255
    && Buffer.from(name).toString('utf8') === name && !DEVICE.test(name.split('.', 1)[0].replace(/[. ]+$/u, ''))
}

export function createAttachmentChecker(dshHome, readImage) {
  const root = join(dshHome, 'attachments', 'v1')
  const cache = new Map()
  return (kind, ref) => {
    const digest = typeof ref?.attachmentId === 'string' ? DIGEST.exec(ref.attachmentId)?.[1] : undefined
    if (!digest || !count(ref.bytes) || (kind === 'file' && !validLeaf(ref.name))
      || (kind === 'image' && (!IMAGE_MEDIA.has(ref.mediaType) || !count(ref.width) || !count(ref.height)
        || ref.width === 0 || ref.height === 0))) return 'invalid'
    const path = kind === 'image' ? join(root, 'objects', digest.slice(0, 2), digest)
      : join(root, 'files', digest.slice(0, 2), digest, ref.name)
    const key = JSON.stringify([path, ref.bytes, ref.mediaType, ref.width, ref.height])
    if (!cache.has(key)) cache.set(key, (async () => {
      try {
        const canonical = realpathSync(path)
        if (!isInside(realpathSync(root), canonical)) return 'invalid'
        const stat = statSync(canonical)
        if (!stat.isFile() || stat.size !== ref.bytes) return 'corrupt'
        if (kind === 'image' && readImage) await readImage(root, ref)
        else if (await sha256File(canonical) !== digest) return 'corrupt'
        return 'readable'
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ATTACHMENT_NOT_FOUND') return 'missing'
        if (error.code === 'ATTACHMENT_CORRUPT' || error.code === 'INVALID_IMAGE') return 'corrupt'
        if (error.code === 'INVALID_ATTACHMENT_REF') return 'invalid'
        return 'unreadable'
      }
    })())
    return cache.get(key)
  }
}

function messageSlots(row) {
  const { data, type } = row
  switch (type) {
    case 'user/message': return [[data, 'content', 'data.content']]
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result':
    case 'team/message/queued': return [[data?.message, 'content', 'data.message.content']]
    case 'agent/inbox/spliced':
    case 'session/title-llm-request': {
      const key = type === 'agent/inbox/spliced' ? 'inserted' : 'messages'
      return Array.isArray(data?.[key]) ? data[key].map((message, index) => [message, 'content', `data.${key}[${index}].content`]) : []
    }
    case 'compaction/summary': return [[data, 'summary', 'data.summary'], [data, 'rawOutput', 'data.rawOutput']]
    case 'tool/ptc-dispatch': return [[data, 'content', 'data.content']]
    default: return []
  }
}

function shortName(ref) {
  const clean = typeof ref?.name === 'string' ? ref.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : ''
  const leaf = clean.split(/[\/\\]/u).at(-1)
  const id = typeof ref?.attachmentId === 'string' ? DIGEST.exec(ref.attachmentId)?.[1] : undefined
  return leaf ? Array.from(leaf).slice(0, 100).join('') : (id?.slice(0, 8) ?? '未知')
}

export function emptyAttachmentCounts() {
  return { readable: 0, missing: 0, corrupt: 0, invalid: 0, unreadable: 0, replaced: 0, unique: 0, offloadRewritten: 0 }
}

/** Rewrite only recognized content parts and keep track of removed image ordinals. */
export async function repairSessionAttachments(parsed, check, { repair = true } = {}) {
  const counts = emptyAttachmentCounts()
  const refs = new Map()
  const changed = new Set()
  const removedImages = new Map()
  async function replacement(block, seq, path) {
    if (block?.type !== 'image' && block?.type !== 'file') return block
    const { type: kind, attachment: ref } = block
    const id = typeof ref?.attachmentId === 'string' ? ref.attachmentId : null
    const name = typeof ref?.name === 'string' ? ref.name : null
    const key = JSON.stringify([kind, id, name])
    if (!refs.has(key)) refs.set(key, { kind, id, name, locations: [] })
    const status = await check(kind, ref)
    counts[status]++
    refs.get(key).locations.push({ seq, path, status })
    if (status === 'readable' || !repair) return block
    counts.replaced++
    changed.add(seq)
    return { type: 'text', text: `[附件缺失：${shortName(ref)}]` }
  }

  for (const row of parsed.rows) {
    for (const [owner, key, path] of messageSlots(row)) {
      const blocks = owner?.[key]
      if (!Array.isArray(blocks)) continue
      let imageIndex = 0
      for (const [index, block] of blocks.entries()) {
        const next = await replacement(block, row.seq, `${path}[${index}]`)
        if (block?.type === 'image') {
          if (next !== block && (row.type === 'user/message' || row.type === 'tool/result')) {
            if (!removedImages.has(row.seq)) removedImages.set(row.seq, [])
            removedImages.get(row.seq).push(imageIndex)
          }
          imageIndex++
        }
        if (next !== block) blocks[index] = next
      }
    }
    const stream = row.data?.stream
    if ((row.type === 'assistant/message' || row.type === 'assistant/attempt') && Array.isArray(stream)) {
      const starts = new Map()
      for (const [index, item] of stream.entries()) {
        if (item?.type !== 'chunk') continue
        const chunk = item.chunk
        if (chunk?.type === 'block-start') starts.set(chunk.index, chunk)
        if (chunk?.type !== 'block-end') continue
        const next = await replacement(chunk.block, row.seq, `data.stream[${index}].chunk.block`)
        if (next !== chunk.block) {
          chunk.block = next
          const start = starts.get(chunk.index)
          if (start) start.blockType = 'text'
        }
        starts.delete(chunk.index)
      }
    }
    if (row.type !== 'image/offload' || !Array.isArray(row.data?.targets)) continue
    const targets = row.data.targets
    if (!targets.some((target) => removedImages.has(target?.seq) && Array.isArray(target.imageIndexes))) continue
    const updated = targets.map((target) => {
      const removed = removedImages.get(target?.seq)
      if (!removed || !Array.isArray(target.imageIndexes)) return target
      const imageIndexes = target.imageIndexes
        .filter((index) => !removed.includes(index))
        .map((index) => index - removed.filter((missing) => missing < index).length)
      return imageIndexes.length === 0 ? null : { ...target, imageIndexes }
    }).filter((target) => target !== null)
    if (JSON.stringify(targets) === JSON.stringify(updated)) continue
    if (updated.length > 0) row.data = { ...row.data, targets: updated }
    else {
      row.type = 'plugin:dshgo-backup/image-offload'
      row.ignorable = true
    }
    counts.offloadRewritten++
    changed.add(row.seq)
  }
  counts.unique = refs.size
  return { ...parsed, changed, attachments: { ...counts, references: [...refs.values()] } }
}

// --- backup / restore of the attachment store ------------------------------

export const ATTACHMENT_MAX_BYTES = 500 * 1024 * 1024

/** Bytes in the units the CLI prints; exported so tests use the same text. */
export function attachmentBytesText(bytes) {
  const units = [['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]]
  for (const [unit, size] of units) {
    if (bytes >= size) {
      const value = bytes / size
      return `${value >= 10 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${unit}`
    }
  }
  return `${bytes} B`
}

/** Parse v4 event lines without failing the whole session on one odd record. */
export function attachmentRows(eventLines) {
  const rows = []
  for (const [index, line] of eventLines.entries()) {
    try {
      const row = JSON.parse(line)
      if (row !== null && typeof row === 'object' && !Array.isArray(row)) rows.push({ ...row, seq: index })
    } catch { /* a torn or unknown line carries no attachment reference we can trust */ }
  }
  return rows
}

/** Typed image/file parts of one row, with their coordinates (export is read-only). */
function* attachmentParts(row) {
  for (const [owner, key, path] of messageSlots(row)) {
    const blocks = owner?.[key]
    if (!Array.isArray(blocks)) continue
    for (const [index, block] of blocks.entries()) yield { block, path: `${path}[${index}]` }
  }
  const stream = row.data?.stream
  if ((row.type === 'assistant/message' || row.type === 'assistant/attempt') && Array.isArray(stream)) {
    for (const [index, item] of stream.entries()) {
      if (item?.type === 'chunk' && item.chunk?.type === 'block-end') {
        yield { block: item.chunk.block, path: `data.stream[${index}].chunk.block` }
      }
    }
  }
}

export function attachmentRefsOf(rows) {
  const refs = []
  for (const row of rows) {
    for (const { block, path } of attachmentParts(row)) {
      if (block?.type !== 'image' && block?.type !== 'file') continue
      refs.push({ kind: block.type, ref: block.attachment, seq: row.seq, path })
    }
  }
  return refs
}

/** Seq of the last inherited `session/end-seed`: the count of inherited events. */
export function inheritedEventCountOf(rows) {
  let cut = 0
  for (const row of rows) {
    const seq = Number.isSafeInteger(row.seq) ? row.seq : 0
    if (row.type === 'session/end-seed' && row.data?.inherited === true) cut = seq
  }
  return cut
}

function refDigest(kind, ref) {
  if (typeof ref?.attachmentId !== 'string') return null
  const digest = DIGEST.exec(ref.attachmentId)?.[1]
  if (!digest || !count(ref.bytes)) return null
  if (kind === 'file' && !validLeaf(ref.name)) return null
  if (kind === 'image' && (!IMAGE_MEDIA.has(ref.mediaType) || !count(ref.width) || !count(ref.height)
    || ref.width === 0 || ref.height === 0)) return null
  return digest
}

async function inspectSource(root, path, kind, ref, digest) {
  try {
    const canonical = realpathSync(path)
    if (!isInside(realpathSync(root), canonical)) return { status: 'invalid' }
    const stat = statSync(canonical)
    if (!stat.isFile() || stat.size !== ref.bytes) return { status: 'corrupt' }
    if (await sha256File(canonical) !== digest) return { status: 'corrupt' }
    return { status: 'readable', path: canonical }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ATTACHMENT_NOT_FOUND') return { status: 'missing' }
    if (error.code === 'EACCES' || error.code === 'EPERM') return { status: 'unreadable' }
    return { status: 'unreadable' }
  }
}

/**
 * Where the bytes for a reference live on this host. Files prefer their alias;
 * an alias-less file falls back to the content-addressed `file-objects/` copy so
 * the archive can still carry it and restore rebuilds the alias from the name.
 */
async function resolveAttachmentSource(dshHome, kind, ref) {
  const digest = refDigest(kind, ref)
  if (digest === null) return { status: 'invalid' }
  const root = join(dshHome, 'attachments', 'v1')
  if (kind === 'image') {
    const found = await inspectSource(root, join(root, 'objects', digest.slice(0, 2), digest), kind, ref, digest)
    return { ...found, digest, via: 'object' }
  }
  const alias = await inspectSource(root, join(root, 'files', digest.slice(0, 2), digest, ref.name), kind, ref, digest)
  if (alias.status === 'readable') return { ...alias, digest, via: 'alias' }
  if (alias.status !== 'missing') return { ...alias, digest, via: 'alias' }
  const object = await inspectSource(root, join(root, 'file-objects', digest.slice(0, 2), digest), kind, ref, digest)
  return { ...object, digest, via: object.status === 'readable' ? 'object' : 'alias' }
}

function attachmentArchivePath(kind, digest, name, via) {
  const prefix = digest.slice(0, 2)
  if (kind === 'image') return `attachments/objects/${prefix}/${digest}`
  if (via === 'object') return `attachments/file-objects/${prefix}/${digest}`
  return `attachments/files/${prefix}/${digest}/${name}`
}

/**
 * Resolve the references of the selected sessions once per distinct attachment.
 * Returns the manifest entries, the archive files to copy, and per-session
 * `{ attachmentIds, missingAttachments, inheritedEventCount }`.
 */
export async function collectAttachments({ dshHome, sessions, maxBytes = ATTACHMENT_MAX_BYTES }) {
  const unique = new Map()
  const sessionKeys = new Map()
  const inherited = new Map()
  for (const session of sessions) {
    const keys = new Set()
    const rows = Array.isArray(session.rows) ? session.rows : []
    for (const { kind, ref } of attachmentRefsOf(rows)) {
      const key = JSON.stringify([kind, ref?.attachmentId ?? null, ref?.name ?? null])
      if (!unique.has(key)) unique.set(key, { kind, ref })
      keys.add(key)
    }
    sessionKeys.set(session.originalId, keys)
    inherited.set(session.originalId, inheritedEventCountOf(rows))
  }

  const files = new Map()
  const entries = []
  const statusByKey = new Map()
  let missing = 0
  for (const [key, item] of unique) {
    const found = await resolveAttachmentSource(dshHome, item.kind, item.ref)
    statusByKey.set(key, found.status)
    if (found.status !== 'readable') {
      missing++
      continue
    }
    const digest = found.digest
    const archivePath = attachmentArchivePath(item.kind, digest, item.ref.name, found.via)
    const name = item.kind === 'file' ? item.ref.name : undefined
    entries.push({
      id: item.ref.attachmentId,
      kind: item.kind,
      ...(name === undefined ? {} : { name }),
      bytes: item.ref.bytes,
      sha256: digest,
      files: [archivePath],
    })
    if (!files.has(archivePath)) {
      files.set(archivePath, { archivePath, source: found.path, bytes: item.ref.bytes, sha256: digest })
    }
  }
  const totalBytes = [...files.values()].reduce((sum, file) => sum + file.bytes, 0)
  if (totalBytes > maxBytes) {
    const error = new Error(`附件 ${attachmentBytesText(totalBytes)}，超过上限 ${attachmentBytesText(maxBytes)}；调大 --attachments-max-bytes 或取消附件`)
    error.exitCode = 3
    throw error
  }

  entries.sort((left, right) => (left.kind === right.kind
    ? (left.id === right.id ? String(left.name ?? '').localeCompare(String(right.name ?? '')) : left.id.localeCompare(right.id))
    : left.kind.localeCompare(right.kind)))

  const bySession = new Map()
  for (const [originalId, keys] of sessionKeys) {
    const ids = new Set()
    let gone = 0
    for (const key of keys) {
      const status = statusByKey.get(key)
      if (status === 'readable') {
        const [, id] = JSON.parse(key)
        ids.add(id)
      } else {
        gone++
      }
    }
    bySession.set(originalId, {
      attachmentIds: [...ids].sort(),
      missingAttachments: gone,
      inheritedEventCount: inherited.get(originalId) ?? 0,
    })
  }
  return { entries, files: [...files.values()], bySession, missing, unique: unique.size, bytes: totalBytes }
}

/** Copy the resolved attachment files into staging and verify every copy. */
export async function writeAttachments(stagingDir, files) {
  let bytes = 0
  for (const file of files) {
    if (!isSafeArchivePath(file.archivePath) || !file.archivePath.startsWith('attachments/')) {
      throw new Error(`附件归档路径非法：${file.archivePath}`)
    }
    const target = join(stagingDir, file.archivePath)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    copyFileSync(file.source, target)
    chmodSync(target, 0o600)
    const stat = statSync(target)
    if (stat.size !== file.bytes) throw new Error(`附件复制后大小不符：${file.archivePath}`)
    if (await sha256File(target) !== file.sha256) throw new Error(`附件复制后校验失败：${file.archivePath}`)
    bytes += file.bytes
  }
  return { files: files.length, bytes }
}

function ensureAttachmentRoot(dshHome) {
  let current = dshHome
  for (const part of ['attachments', 'v1']) {
    current = join(current, part)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink()) throw new Error('附件库目录是符号链接，已拒绝恢复')
      if (!stat.isDirectory()) throw new Error(`附件库路径不是文件夹：${current}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      mkdirSync(current, { mode: 0o700 })
    }
  }
  return current
}

function ensureSafeParents(root, dir) {
  const rel = relative(root, dir)
  if (rel === '') return
  if (rel.startsWith('..') || rel.split(sep).includes('..')) throw new Error(`附件目标越界：${dir}`)
  let current = root
  for (const part of rel.split(sep)) {
    current = join(current, part)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`附件目录不安全：${current}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      mkdirSync(current, { mode: 0o700 })
    }
  }
}

let attachmentTemp = 0

async function writeAttachmentFile(root, source, dest, bytes, sha256) {
  ensureSafeParents(root, dirname(dest))
  const temp = join(dirname(dest), `.dshgo-att-${process.pid}-${++attachmentTemp}.tmp`)
  try {
    copyFileSync(source, temp)
    chmodSync(temp, 0o600)
    if (statSync(temp).size !== bytes) throw new Error('大小不符')
    if (await sha256File(temp) !== sha256) throw new Error('摘要不符')
    renameSync(temp, dest)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* the temp file may not exist */ }
    throw error
  }
}

/**
 * Restore the attachments referenced by the selected sessions into the target
 * store. Existing files are reused when byte-identical and never overwritten
 * when they differ; every refusal is reported per attachment.
 */
export async function restoreAttachments({ dshHome, manifest, extractionDir, sessionIds = null }) {
  const entries = Array.isArray(manifest.attachments) ? manifest.attachments : []
  const result = { entries: entries.length, restored: 0, existing: 0, conflicts: 0, failed: 0, bytes: 0, rows: [] }
  if (entries.length === 0) return result

  let selected = null
  if (sessionIds !== null) {
    const known = manifest.sessions.filter((entry) => Array.isArray(entry.attachmentIds))
    if (known.length > 0) {
      selected = new Set()
      for (const session of known) {
        if (!sessionIds.has(session.originalId)) continue
        for (const id of session.attachmentIds) selected.add(id)
      }
    }
  }
  const root = ensureAttachmentRoot(dshHome)
  for (const entry of entries) {
    if (selected !== null && !selected.has(entry.id)) continue
    const row = { id: entry.id, kind: entry.kind, name: entry.name ?? null }
    const refuse = (reason) => {
      result.failed++
      result.rows.push({ ...row, action: 'failed', reason })
    }
    const digest = typeof entry.id === 'string' ? DIGEST.exec(entry.id)?.[1] : undefined
    if (!digest || entry.sha256 !== digest || !count(entry.bytes) || (entry.kind !== 'image' && entry.kind !== 'file')) {
      refuse('附件元数据不完整')
      continue
    }
    let archivePath
    let dest
    let alsoObject = false
    if (entry.kind === 'image') {
      archivePath = `attachments/objects/${digest.slice(0, 2)}/${digest}`
      dest = join(root, 'objects', digest.slice(0, 2), digest)
    } else {
      if (!validLeaf(entry.name)) {
        refuse('附件名称不合规')
        continue
      }
      const prefix = digest.slice(0, 2)
      const aliasRel = `attachments/files/${prefix}/${digest}/${entry.name}`
      const objectRel = `attachments/file-objects/${prefix}/${digest}`
      archivePath = entry.files?.[0]
      if (entry.files?.length !== 1 || (archivePath !== aliasRel && archivePath !== objectRel)) {
        refuse('附件路径不合规')
        continue
      }
      alsoObject = archivePath === objectRel
      dest = join(root, 'files', prefix, digest, entry.name)
    }
    if (entry.kind === 'image' && entry.files?.length !== 1) {
      refuse('附件路径不合规')
      continue
    }
    if (entry.kind === 'image' && entry.files[0] !== archivePath) {
      refuse('附件路径不合规')
      continue
    }
    const source = join(extractionDir, archivePath)
    if (!isInside(extractionDir, source)) {
      refuse('附件路径越界')
      continue
    }
    try {
      const stat = lstatSync(source)
      if (!stat.isFile() || stat.size !== entry.bytes || await sha256File(source) !== digest) {
        refuse('归档中的附件大小或摘要不符')
        continue
      }
    } catch {
      refuse('归档缺少附件文件')
      continue
    }

    let current = null
    try {
      const stat = lstatSync(dest)
      current = stat.isSymbolicLink() || !stat.isFile() ? 'conflict' : (stat.size === entry.bytes && await sha256File(dest) === digest ? 'existing' : 'conflict')
    } catch (error) {
      if (error.code !== 'ENOENT') {
        refuse('无法检查已有附件')
        continue
      }
    }
    if (current === 'existing') {
      result.existing++
      continue
    }
    if (current === 'conflict') {
      result.conflicts++
      result.rows.push({ ...row, action: 'conflict', reason: '本机已有不同内容的附件，保留本机文件' })
      continue
    }
    try {
      await writeAttachmentFile(root, source, dest, entry.bytes, digest)
      if (alsoObject) {
        const objectDest = join(root, 'file-objects', digest.slice(0, 2), digest)
        try {
          const stat = lstatSync(objectDest)
          if (!stat.isFile() || stat.size !== entry.bytes || await sha256File(objectDest) !== digest) {
            // a conflicting object copy does not invalidate the alias we just wrote
          }
        } catch {
          await writeAttachmentFile(root, source, objectDest, entry.bytes, digest)
        }
      }
      result.restored++
      result.bytes += entry.bytes
    } catch (error) {
      refuse(`无法写入附件：${error.message}`)
    }
  }
  return result
}
