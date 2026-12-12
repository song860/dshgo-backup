import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createAttachmentChecker, emptyAttachmentCounts, repairSessionAttachments } from './attachments.mjs'
import { sha256Buffer } from './manifest.mjs'
import { isInside, isoNow, sessionDir } from './paths.mjs'
import { loadLedger, upsertLedgerEntry } from './report.mjs'
import { decodeLog, encodeLog, logName, newSessionId, readHeader } from './session.mjs'
import { loadSessionEngine, readSessionEvents, rewriteSession, validateRestoredSession } from './session-rewrite.mjs'

function liveSession(dshHome, row) {
  if (typeof row?.originalId !== 'string' || typeof row.newId !== 'string' || typeof row.file !== 'string') return null
  const root = join(dshHome, 'sessions')
  const path = resolve(dshHome, row.file)
  const compression = basename(path) === logName('zstd') ? 'zstd' : 'none'
  try {
    if (!isInside(root, path) || basename(path) !== logName(compression) || !lstatSync(path).isFile()
      || !isInside(realpathSync(root), realpathSync(path))) return null
    const header = readHeader(path, compression)
    if (header.id !== row.newId || path !== join(sessionDir(root, header.cwd, header.id), logName(compression))
      || (row.parentId !== undefined && row.parentId !== (header.parentSession ?? null))) return null
    return { row, header, path, compression }
  } catch { return null }
}

function discardInterruptedStage(dshHome, intent, restoreId) {
  if (!/^[A-Za-z0-9._-]{1,80}$/u.test(restoreId) || !/^session-[0-9a-f-]{36}$/u.test(intent.newId)
    || typeof intent.file !== 'string') return
  const dir = dirname(resolve(dshHome, intent.file))
  const stage = join(dir, `.${restoreId}.tmp`)
  const compression = intent.file.endsWith('.zstd') ? 'zstd' : 'none'
  try {
    if (basename(dir) !== intent.newId || !isInside(realpathSync(join(dshHome, 'sessions')), realpathSync(dir))
      || !lstatSync(stage).isFile() || readHeader(stage, compression).id !== intent.newId) return
    unlinkSync(stage)
  } catch { /* keep unverifiable files */ }
}

function matchesReceipt(path, receipt) {
  try {
    const bytes = readFileSync(path)
    return receipt.bytes > 0 && receipt.bytes <= bytes.length
      && sha256Buffer(bytes.subarray(0, receipt.bytes)) === receipt.sha256
  } catch { return false }
}

// An intent is persisted before publication. A crash after link() can therefore
// recover the receipt even if the last ledger write did not record the success.
function restoreHistory(layout, dshHome, archiveSha256) {
  const existing = new Map()
  const liveById = new Map()
  const pendingById = new Map()
  const previousEntries = loadLedger(layout).entries.filter((entry) => entry.archiveSha256 === archiveSha256)
  for (const previous of previousEntries) for (const row of previous.sessions ?? []) {
    discardInterruptedStage(dshHome, row, previous.restoreId)
    const live = liveSession(dshHome, row)
    if (!live) continue
    existing.set(row.originalId, live)
    liveById.set(row.newId, live)
  }
  for (const previous of previousEntries) {
    const written = previous.sessions ?? []
    const pending = []
    const repaired = [...written]
    for (const item of previous.pendingSessions ?? []) {
      discardInterruptedStage(dshHome, item, previous.restoreId)
      if (liveById.has(item.newId)) continue
      const live = liveSession(dshHome, item.receipt)
      if (live && matchesReceipt(live.path, item.receipt)) {
        repaired.push(item.receipt)
        if (!existing.has(item.originalId)) existing.set(item.originalId, live)
        liveById.set(item.newId, live)
        pendingById.delete(item.newId)
      } else {
        pending.push(item)
        pendingById.set(item.newId, item)
      }
    }
    if (pending.length !== (previous.pendingSessions ?? []).length) {
      upsertLedgerEntry(layout, { ...previous, sessions: repaired, pendingSessions: pending })
    }
  }
  // Reuse unfinished IDs only when a published descendant depends on them.
  const reservations = new Map()
  for (const { header } of liveById.values()) {
    let parent = pendingById.get(header.parentSession)
    while (parent && !reservations.has(parent.originalId)) {
      reservations.set(parent.originalId, parent)
      parent = pendingById.get(parent.parentId)
    }
  }
  return { existing, liveById, reservations }
}

function hasPendingAncestor(live, liveById, reservedIds) {
  const seen = new Set()
  let parentId = live?.header.parentSession
  while (parentId !== undefined && !seen.has(parentId)) {
    if (reservedIds.has(parentId)) return true
    seen.add(parentId)
    parentId = liveById.get(parentId)?.header.parentSession
  }
  return false
}

export function sessionReceipt({ originalId, newId, parentId, projectKey, file, events, bytes, sha256 }) {
  return { originalId, newId, parentId, projectKey, file, events, bytes, sha256 }
}

function stageSession(item, children, compression, engine, allowReplace = false) {
  const rewritten = rewriteSession({ ...item, children })
  const buffer = encodeLog({
    ...rewritten,
    eventFrames: compression === 'zstd' && item.log.compression === compression && !rewritten.eventsChanged ? item.log.frames : undefined,
    compression,
  })
  const fd = openSync(item.stage, allowReplace ? 'w' : 'wx', 0o600)
  item.hasStage = true
  try {
    writeFileSync(fd, buffer)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  const staged = readFileSync(item.stage)
  validateRestoredSession(decodeLog(staged, compression), {
    id: item.newId, parentSession: item.parentId, cut: item.parsed.cut, events: rewritten.events.length,
  }, engine)
  const { references, ...attachmentCounts } = item.parsed.attachments
  return {
    originalId: item.entry.originalId,
    newId: item.newId,
    parentId: item.parentId ?? null,
    projectKey: basename(dirname(dirname(item.file))),
    file: item.relativeFile,
    events: rewritten.events.length,
    bytes: staged.length,
    sha256: sha256Buffer(staged),
    tornTail: item.log.tornTail,
    deliveryRewritten: rewritten.deliveryRewritten,
    catalogRewritten: rewritten.catalogRewritten,
    unmappedChildren: rewritten.unmappedChildren,
    attachments: { ...attachmentCounts, references: references.filter(({ locations }) => locations.some(({ status }) => status !== 'readable')) },
  }
}

function cleanupStage(item) {
  if (item.hasStage) {
    try { unlinkSync(item.stage) } catch { /* private temp file can be ignored */ }
  }
  if (item.createdDir && !item.published) {
    try { rmdirSync(dirname(item.file)) } catch { /* keep any concurrent contents */ }
  }
}

export async function restoreSessionSelection({
  dshHome, layout, manifest, verified, sessionFilter, compression, options, readStable, ledgerEntry, onApply,
}) {
  const engine = await loadSessionEngine()
  const checkAttachment = createAttachmentChecker(dshHome, engine?.readImage)
  const { existing, liveById, reservations } = restoreHistory(layout, dshHome, verified.sha256)
  const reservedIds = new Set([...reservations.values()].map((item) => item.newId))
  const validatedPrior = new Map()
  const priorEvents = (live) => {
    if (!live) return null
    const { row, path, compression, header } = live
    if (!validatedPrior.has(row.newId)) {
      let parsed = null
      try {
        const log = decodeLog(readStable(path), compression)
        const candidate = readSessionEvents(log, engine?.knownTypes)
        validateRestoredSession({ ...log, tornTail: false }, {
          id: row.newId, parentSession: header.parentSession, cut: candidate.cut, events: candidate.rows.length,
        }, engine)
        parsed = candidate
      } catch { /* a stale or unreadable prior restore cannot supply a mapping */ }
      validatedPrior.set(row.newId, parsed)
    }
    return validatedPrior.get(row.newId)
  }
  const root = join(dshHome, 'sessions')
  const candidates = new Map()
  const failed = []
  const skipped = []
  const unselected = []
  const written = []
  const relationshipIssues = []
  let pendingSessions = []
  const persist = () => upsertLedgerEntry(layout, { ...ledgerEntry, sessions: written.map(sessionReceipt), pendingSessions })

  for (const entry of manifest.sessions) {
    const originalId = entry.originalId
    if (sessionFilter && !sessionFilter.has(originalId)) {
      unselected.push(originalId)
      continue
    }
    const prior = existing.get(originalId)
    if (prior && !reservations.has(originalId)) {
      const pending = hasPendingAncestor(prior, liveById, reservedIds)
      if ((!options.force || pending) && priorEvents(prior)) {
        // a verified prior restore is re-use, not a failure: keep it reported
        // separately so it does not turn an otherwise clean restore partial
        skipped.push({
          id: originalId,
          reason: pending ? '此前已写入，等待补齐父会话' : '此前已恢复过（可加 --force 再恢复一份）',
          ...(pending ? {} : { reused: true }),
        })
        continue
      }
    }
    try {
      const log = decodeLog(readStable(join(verified.extractionDir, entry.file)), entry.file.endsWith('.zstd') ? 'zstd' : 'none')
      if (log.header.id !== originalId) throw new Error('日志会话 ID 与归档清单不一致')
      const { cwd, parentSession } = log.header
      if (cwd !== undefined && !existsSync(cwd)) {
        skipped.push({ id: originalId, reason: `工作区不存在：${cwd}` })
        continue
      }
      const reserved = reservations.get(originalId)
      const newId = reserved?.newId ?? newSessionId()
      if (!/^session-[0-9a-f-]{36}$/u.test(newId)) throw new Error('恢复台账中的会话 ID 无效')
      const file = join(sessionDir(root, cwd, newId), logName(compression))
      if (reserved && resolve(dshHome, reserved.file) !== file) throw new Error('未完成恢复的目标路径发生变化')
      const parsed = await repairSessionAttachments(readSessionEvents(log, engine?.knownTypes), checkAttachment, {
        repair: !options['no-repair-attachments'],
      })
      candidates.set(originalId, {
        entry, log, parsed, newId, parentOriginal: parentSession, reserved, file,
        relativeFile: relative(dshHome, file), stage: join(dirname(file), `.${ledgerEntry.restoreId}.tmp`),
      })
    } catch (error) {
      failed.push({ id: originalId, reason: `无法准备会话：${error.message}` })
    }
  }

  // Prepare parents before children. Only candidates with a verified stage can
  // be used by descendants. Anything not reached has a cyclic parent chain.
  const queue = []
  const dependents = new Map()
  for (const item of candidates.values()) {
    if (!candidates.has(item.parentOriginal)) queue.push(item)
    else {
      if (!dependents.has(item.parentOriginal)) dependents.set(item.parentOriginal, [])
      dependents.get(item.parentOriginal).push(item)
    }
  }
  const ready = new Map()
  try {
    for (const item of queue) {
      const id = item.entry.originalId
      queue.push(...(dependents.get(id) ?? []))
      const priorParent = existing.get(item.parentOriginal)
      const parent = ready.get(item.parentOriginal) ?? (priorEvents(priorParent) ? priorParent.row : null)
      if (item.parentOriginal !== undefined && !parent && !options['allow-orphan']) {
        skipped.push({ id, reason: '父会话未恢复或不可用', parentId: item.parentOriginal })
        continue
      }
      item.parentId = parent?.newId ?? item.parentOriginal
      item.orphan = item.parentOriginal !== undefined && !parent
      try {
        const dir = dirname(item.file)
        mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
        if (!isInside(realpathSync(root), realpathSync(dirname(dir)))) throw new Error('目标会话目录不在会话库内')
        try {
          mkdirSync(dir, { mode: 0o700 })
          item.createdDir = true
        } catch (error) {
          if (error.code !== 'EEXIST' || !item.reserved || !lstatSync(dir).isDirectory()
            || [logName('zstd'), logName('none')].some((name) => existsSync(join(dir, name)))) throw error
        }
        item.receipt = stageSession(item, new Map(), compression, engine)
        ready.set(id, item)
      } catch (error) {
        failed.push({ id, reason: `无法暂存会话：${error.message}` })
      }
    }
    if (queue.length !== candidates.size) {
      const reached = new Set(queue)
      for (const [id, item] of candidates) if (!reached.has(item)) failed.push({ id, reason: '父会话关系存在循环' })
    }

    const pendingById = new Map([...ready.values()].map((item) => [item.newId, {
      originalId: item.entry.originalId, newId: item.newId, file: item.relativeFile, parentId: item.parentId ?? null,
    }]))
    pendingSessions = [...pendingById.values()]
    if (pendingSessions.length > 0) persist()
    onApply()

    const committedChildren = new Map()
    const recordChild = (row, parentId) => {
      if (parentId === undefined || parentId === null) return
      if (!committedChildren.has(parentId)) committedChildren.set(parentId, new Map())
      committedChildren.get(parentId).set(row.originalId, row.newId)
    }
    const readyIds = new Set([...ready.values()].map((item) => item.newId))
    for (const live of liveById.values()) {
      if (readyIds.has(live.header.parentSession) && priorEvents(live)) recordChild(live.row, live.header.parentSession)
    }

    // Publish children first, then finalize the parent's catalog using only
    // published children. The journal keeps a reserved parent ID if interrupted.
    for (const item of [...ready.values()].reverse()) {
      const id = item.entry.originalId
      try {
        const children = committedChildren.get(item.newId)
        if (item.receipt.unmappedChildren.some((child) => children?.has(child))) {
          item.receipt = stageSession(item, children, compression, engine, true)
        }
      } catch (error) {
        failed.push({ id, reason: `无法校验最终会话：${error.message}` })
        continue
      }
      pendingById.get(item.newId).receipt = sessionReceipt(item.receipt)
      pendingSessions = [...pendingById.values()]
      persist()
      try {
        linkSync(item.stage, item.file)
      } catch (error) {
        failed.push({ id, reason: `无法发布会话：${error.message}` })
        continue
      }
      item.published = true
      pendingById.delete(item.newId)
      written.push(item.receipt)
      recordChild(item.receipt, item.parentId)
    }

    const published = new Set([...liveById.keys(), ...written.map((item) => item.newId)])
    const existingParentCatalog = new Map()
    for (const row of written) {
      const item = ready.get(row.originalId)
      if (item.orphan) relationshipIssues.push({ id: row.originalId, parentId: row.parentId, type: 'orphan' })
      else if (row.parentId !== null && !published.has(row.parentId)) {
        relationshipIssues.push({ id: row.originalId, parentId: row.parentId, type: 'pending-parent' })
      } else if (liveById.has(row.parentId)) {
        if (!existingParentCatalog.has(row.parentId)) {
          const prior = priorEvents(liveById.get(row.parentId))
          const childIds = prior ? new Set(prior.rows.filter((event) => event.seq >= prior.cut && event.type === 'subagent/catalog')
            .map((event) => event.data?.childId)) : null
          existingParentCatalog.set(row.parentId, childIds)
        }
        const childIds = existingParentCatalog.get(row.parentId)
        if (childIds === null || childIds.has(row.originalId)) {
          relationshipIssues.push({ id: row.originalId, parentId: row.parentId, type: 'existing-parent-catalog' })
        }
      }
      for (const childId of row.unmappedChildren) relationshipIssues.push({ id: row.originalId, childId, type: 'catalog-child-unmapped' })
    }
    // Keep only unpublished reservations needed by a committed descendant.
    const needed = new Set()
    for (const parentId of [...written.map((row) => row.parentId), ...[...liveById.values()].map(({ header }) => header.parentSession)]) {
      let parent = pendingById.get(parentId)
      while (parent && !needed.has(parent.newId)) {
        needed.add(parent.newId)
        parent = pendingById.get(parent.parentId)
      }
    }
    pendingSessions = [...pendingById.values()].filter((item) => needed.has(item.newId))
    if (ready.size > 0) persist()
  } finally {
    for (const item of candidates.values()) cleanupStage(item)
  }

  const attachments = emptyAttachmentCounts()
  const attachmentKeys = new Set()
  for (const row of written) {
    const full = ready.get(row.originalId).parsed.attachments
    for (const key of Object.keys(attachments)) if (key !== 'unique') attachments[key] += full[key]
    for (const { kind, id, name } of full.references) attachmentKeys.add(JSON.stringify([kind, id, name]))
  }
  attachments.unique = attachmentKeys.size
  return { written, skipped, failed, unselected, pendingSessions, relationshipIssues, attachments, validation: engine ? 'dsh-v4' : 'v4-structure' }
}
