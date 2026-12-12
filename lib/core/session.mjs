// Session log reading/writing: zstd multi-frame JSONL (first frame = header only).
// Frame scanning follows the engine's own structural rules so a torn tail is
// detected without relying on private engine APIs.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { PLAIN_LOG_NAME, SESSION_HEADER_VERSION, ZSTD_LOG_NAME, encodeSegment } from './paths.mjs'

const ZSTD_MAGIC = 4247762216
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const MAX_EVENT_FRAME_BYTES = 8 * 1024 * 1024

export function supported() {
  return typeof zstdCompressSync === 'function' && typeof zstdDecompressSync === 'function'
}

/** Locate structurally complete zstd frames; return the torn-tail offset too. */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`reserved zstd frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`reserved zstd block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length >= maxFrames) return { frames }
  }
  return { frames }
}

function isHeaderShape(value) {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) &&
    value.type === 'session' &&
    typeof value.version === 'number' &&
    typeof value.id === 'string' && value.id !== '' &&
    typeof value.createdAt === 'number' &&
    typeof value.isSeeded === 'boolean' &&
    typeof value.delegationDepth === 'number' &&
    (value.cwd === undefined || (typeof value.cwd === 'string' && value.cwd.startsWith('/'))) &&
    (value.parentSession === undefined || typeof value.parentSession === 'string')
  )
}

/** Parse a header line; throw with a stable message on any deviation. */
export function parseHeaderLine(text) {
  if (typeof text !== 'string') throw new Error('header line is not text')
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  if (trimmed.includes('\n')) throw new Error('first frame must contain exactly one header line')
  let value
  try {
    value = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`header line is not valid JSON: ${error.message}`)
  }
  if (!isHeaderShape(value)) throw new Error('header line is not a v4 session header')
  if (value.version !== SESSION_HEADER_VERSION) {
    throw new Error(`unsupported session format v${value.version} (expected v${SESSION_HEADER_VERSION})`)
  }
  return value
}

/**
 * Decode one log buffer.
 * @returns {{header: object, headerText: string, events: string[], frames: Buffer[], tornTail: boolean, compression: 'zstd'|'none'}}
 */
export function decodeLog(buffer, compression) {
  if (compression === 'none') {
    const text = buffer.toString('utf8')
    const lines = text.split('\n')
    const tornTail = lines.pop() !== ''
    const headerLine = lines.shift()
    const header = parseHeaderLine(headerLine)
    return {
      header,
      headerText: headerLine,
      events: lines,
      frames: [],
      tornTail,
      compression: 'none',
    }
  }
  const { frames, tornStart } = scanZstdFrames(buffer)
  if (frames.length === 0) throw new Error('empty or header-less zstd session log')
  const headerPlain = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end))
  const headerText = headerPlain.toString('utf8')
  const header = parseHeaderLine(headerText)
  const events = []
  const eventFrames = []
  let fragment = Buffer.alloc(0)
  const consume = (plain) => {
    const bytes = fragment.length === 0 ? plain : Buffer.concat([fragment, plain])
    let start = 0
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      events.push(bytes.toString('utf8', start, end))
      start = end + 1
    }
    fragment = bytes.subarray(start)
  }
  for (let i = 1; i < frames.length; i++) {
    const frame = buffer.subarray(frames[i].start, frames[i].end)
    consume(zstdDecompressSync(frame))
    eventFrames.push(frame)
  }
  if (fragment.length !== 0) throw new Error('complete zstd frames contain a torn JSONL record')
  if (tornStart !== undefined) {
    let plain
    try {
      plain = zstdDecompressSync(buffer.subarray(tornStart), { finishFlush: constants.ZSTD_e_flush })
    } catch { /* engine also falls back to the complete frames */ }
    if (plain !== undefined) {
      const previousCount = events.length
      consume(plain)
      if (events.length !== previousCount) eventFrames.length = 0
    }
  }
  return {
    header,
    headerText,
    events,
    frames: eventFrames,
    tornTail: tornStart !== undefined,
    compression: 'zstd',
  }
}

/** Read only the header frame of a session log (cheap list operation). */
export function readHeader(file, compression) {
  const buffer = readFileSync(file)
  if (compression === 'none') {
    const nl = buffer.indexOf(10)
    if (nl === -1) throw new Error('session log has no header line')
    return parseHeaderLine(buffer.subarray(0, nl + 1).toString('utf8'))
  }
  const { frames } = scanZstdFrames(buffer, 1)
  if (frames.length === 0) throw new Error('empty or header-less zstd session log')
  const plain = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)).toString('utf8')
  return parseHeaderLine(plain)
}

function compressFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

/**
 * Encode a session log for writing.
 * Pass `eventFrames` to copy the source's own event bytes verbatim (zstd → zstd);
 * otherwise `events` are re-framed in ≤8MB chunks that end on a line boundary.
 */
export function encodeLog({ header, events = [], eventFrames, compression = 'zstd' }) {
  const headerLine = JSON.stringify(header) + '\n'
  if (compression === 'none') {
    const body = events.map((line) => line + '\n').join('')
    return Buffer.from(headerLine + body, 'utf8')
  }
  const parts = [compressFrame(headerLine)]
  if (eventFrames && eventFrames.length > 0) {
    for (const frame of eventFrames) parts.push(frame)
    return Buffer.concat(parts)
  }
  if (events.length > 0) {
    let chunk = ''
    for (const line of events) {
      const next = line + '\n'
      if (chunk.length > 0 && chunk.length + next.length > MAX_EVENT_FRAME_BYTES) {
        parts.push(compressFrame(chunk))
        chunk = ''
      }
      chunk += next
    }
    if (chunk.length > 0) parts.push(compressFrame(chunk))
  }
  return Buffer.concat(parts)
}

/** All persisted sessions under $DSH_HOME/sessions (lifecycle dir excluded). */
export function listSessionFiles(dshHome) {
  const root = join(dshHome, 'sessions')
  const out = []
  let projectNames
  try {
    projectNames = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return out
    throw error
  }
  for (const project of projectNames) {
    if (!project.isDirectory() || project.name.startsWith('.')) continue
    const projectPath = join(root, project.name)
    let sessionNames
    try {
      sessionNames = readdirSync(projectPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessionNames) {
      if (!session.isDirectory() || session.name.startsWith('.')) continue
      const dir = join(projectPath, session.name)
      let compression = null
      let file = null
      for (const [name, kind] of [[ZSTD_LOG_NAME, 'zstd'], [PLAIN_LOG_NAME, 'none']]) {
        const candidate = join(dir, name)
        try {
          if (statSync(candidate).isFile()) {
            file = candidate
            compression = kind
            break
          }
        } catch { /* not this encoding */ }
      }
      if (file === null) continue
      out.push({
        dir,
        file,
        compression,
        projectKey: project.name,
        encodedId: session.name,
        bytes: statSync(file).size,
      })
    }
  }
  return out
}

/** Compression the engine uses for this sessions root (probe existing logs). */
export function detectRootCompression(dshHome) {
  const files = listSessionFiles(dshHome)
  const kinds = new Set(files.map((entry) => entry.compression))
  if (kinds.size === 1) return [...kinds][0]
  if (kinds.size === 0) return 'zstd'
  return null
}

export function newSessionId() {
  return `session-${randomUUID()}`
}

export function encodedId(id) {
  return encodeSegment(id)
}

export function logName(compression) {
  return compression === 'none' ? PLAIN_LOG_NAME : ZSTD_LOG_NAME
}