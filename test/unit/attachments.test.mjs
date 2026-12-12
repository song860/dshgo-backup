import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createAttachmentChecker, collectAttachments, repairSessionAttachments, restoreAttachments, writeAttachments } from '../../lib/core/attachments.mjs'
import { assertManifest, createManifest, finalizeManifest, serializeManifest } from '../../lib/core/manifest.mjs'
import { verifyArchiveShape } from '../../lib/core/archive.mjs'
import { loadSessionEngine } from '../../lib/core/session-rewrite.mjs'

const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fileBlock = (bytes, name) => ({ type: 'file', attachment: { attachmentId: `sha256:${digestOf(bytes)}`, bytes: bytes.length, name } })
const imageBlock = (bytes) => ({ type: 'image', attachment: { attachmentId: `sha256:${digestOf(bytes)}`, bytes: bytes.length, mediaType: 'image/png', width: 1, height: 1 } })

function put(root, kind, data, name, digest = digestOf(data)) {
  const path = join(root, kind, digest.slice(0, 2), digest, ...(name ? [name] : []))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
  return path
}

test('attachment check uses the file alias and validates bytes, digests and leaf names', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dshgo-attachment-unit-'))
  try {
    const root = join(home, 'attachments', 'v1')
    const bytes = Buffer.from('a file')
    const alias = fileBlock(bytes, '仅别名.txt')
    const onlyObject = fileBlock(Buffer.from('object only'), 'missing.txt')
    const corrupt = fileBlock(bytes, 'corrupt.txt')
    const image = imageBlock(Buffer.from('image bytes'))
    put(root, 'files', bytes, alias.attachment.name)
    put(root, 'file-objects', Buffer.from('object only'))
    put(root, 'files', Buffer.from('b byte'), corrupt.attachment.name, digestOf(bytes))
    put(root, 'objects', Buffer.from('image bytes'))
    const check = createAttachmentChecker(home)
    assert.equal(await check('file', alias.attachment), 'readable')
    assert.equal(await check('file', onlyObject.attachment), 'missing')
    assert.equal(await check('file', corrupt.attachment), 'corrupt')
    assert.equal(await check('image', image.attachment), 'readable')
    assert.equal(await check('image', { ...image.attachment, bytes: 0 }), 'corrupt')
    for (const name of ['../坏路径', 'path\\bad', 'x.', 'x\n', 'CON.txt', 'COM1 .txt', 'a*', 'a'.repeat(256), '\ud800']) {
      assert.equal(await check('file', { ...alias.attachment, name }), 'invalid', JSON.stringify(name))
    }
    const outside = join(home, 'outside')
    writeFileSync(outside, bytes)
    symlinkSync(outside, join(root, 'files', digestOf(bytes).slice(0, 2), digestOf(bytes), 'escape'))
    assert.equal(await check('file', { ...alias.attachment, name: 'escape' }), 'invalid')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('the installed image reader checks the real picture metadata', async (t) => {
  const engine = await loadSessionEngine()
  if (!engine?.readImage) return t.skip('DSH image reader unavailable')
  const home = mkdtempSync(join(tmpdir(), 'dshgo-image-unit-'))
  try {
    const root = join(home, 'attachments', 'v1')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Mc0AAAAASUVORK5CYII=', 'base64')
    const { attachment } = imageBlock(png)
    put(root, 'objects', png)
    const check = createAttachmentChecker(home, engine.readImage)
    assert.equal(await check('image', attachment), 'readable')
    assert.equal(await check('image', { ...attachment, width: 2 }), 'corrupt')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('repairs typed nested content, tracks repeated references, and preserves offload coordinates', async () => {
  const lost = imageBlock(Buffer.from('gone'))
  const available = imageBlock(Buffer.from('there'))
  const lostFile = fileBlock(Buffer.from('gone file'), '文件.txt')
  const source = { cut: 2, rows: [
    { seq: 0, type: 'user/message', data: { content: [lost, available, lostFile] } },
    { seq: 1, type: 'image/offload', data: { targets: [{ seq: 0, imageIndexes: [0, 1] }] } },
    { seq: 2, type: 'session/end-seed', data: { inherited: true } },
    { seq: 3, type: 'agent/inbox/spliced', data: { inserted: [{ content: [lostFile] }] } },
    { seq: 4, type: 'tool/call', data: { arguments: { content: [lostFile] } } },
    { seq: 5, type: 'assistant/message', data: { message: { content: [lostFile, { type: 'plugin:file', attachment: {} }] }, stream: [
      { type: 'chunk', chunk: { type: 'block-start', index: 0, blockType: 'file' } },
      { type: 'chunk', chunk: { type: 'block-end', index: 0, block: lostFile } },
    ] } },
    { seq: 6, type: 'user/message', data: { content: [lost] } },
    { seq: 7, type: 'image/offload', data: { targets: [{ seq: 6, imageIndexes: [0] }] } },
  ] }
  const check = (_, ref) => ref.attachmentId === available.attachment.attachmentId ? 'readable' : 'missing'
  const repaired = await repairSessionAttachments(structuredClone(source), check)
  assert.equal(repaired.attachments.replaced, 6)
  assert.equal(repaired.attachments.missing, 6)
  assert.equal(repaired.attachments.readable, 1)
  assert.equal(repaired.attachments.unique, 3)
  assert.equal(repaired.attachments.offloadRewritten, 2)
  assert.deepEqual(repaired.rows[0].data.content, [
    { type: 'text', text: `[附件缺失：${lost.attachment.attachmentId.slice(7, 15)}]` }, available,
    { type: 'text', text: '[附件缺失：文件.txt]' },
  ])
  assert.deepEqual(repaired.rows[1].data.targets, [{ seq: 0, imageIndexes: [0] }])
  assert.deepEqual(repaired.rows[4], source.rows[4])
  assert.equal(repaired.rows[5].data.stream[0].chunk.blockType, 'text')
  assert.equal(repaired.rows[5].data.message.content[1].type, 'plugin:file')
  assert.deepEqual(repaired.rows[7], { ...source.rows[7], type: 'plugin:dshgo-backup/image-offload', ignorable: true })
  assert.deepEqual(repaired, await repairSessionAttachments(structuredClone(source), check))
  const checkAgain = await repairSessionAttachments(repaired, check)
  assert.equal(checkAgain.attachments.replaced, 0)
  const reportOnly = await repairSessionAttachments(structuredClone(source), check, { repair: false })
  assert.deepEqual(reportOnly.rows, source.rows)
  assert.equal(reportOnly.attachments.replaced, 0)
  assert.equal(reportOnly.attachments.missing, 6)
})

// --- 7.9 attachment backup/restore -----------------------------------------

function row(seq, content) {
  return { seq, type: 'user/message', time: 1796000000000 + seq, data: { content } }
}

function v3Manifest(attachments, files = []) {
  const manifest = createManifest({ dshVersion: 'x', nodeVersion: 'y', compression: 'zstd', createdBy: { plugin: 'p', version: '1' } })
  manifest.attachments = attachments
  manifest.files = files.map((path) => ({ path, bytes: 1, sha256: '0'.repeat(64) }))
  return finalizeManifest(manifest)
}

test('image object and file alias roundtrip into a fresh attachment store', async () => {
  const source = mkdtempSync(join(tmpdir(), 'dshgo-att-export-'))
  const target = mkdtempSync(join(tmpdir(), 'dshgo-att-restore-'))
  try {
    const root = join(source, 'attachments', 'v1')
    const image = Buffer.from('image bytes')
    const document = Buffer.from('file body')
    const imageRef = imageBlock(image)
    const fileRef = fileBlock(document, '说明.txt')
    put(root, 'objects', image)
    put(root, 'files', document, fileRef.attachment.name)
    const collected = await collectAttachments({
      dshHome: source,
      sessions: [{ originalId: 's1', rows: [row(0, [imageRef, fileRef])] }],
    })
    assert.equal(collected.entries.length, 2)
    assert.equal(collected.files.length, 2)
    assert.equal(collected.missing, 0)
    assert.equal(collected.bytes, image.length + document.length)
    assert.deepEqual(collected.bySession.get('s1').attachmentIds.sort(), [imageRef.attachment.attachmentId, fileRef.attachment.attachmentId].sort())
    assert.equal(collected.bySession.get('s1').missingAttachments, 0)
    assert.doesNotThrow(() => assertManifest(v3Manifest(collected.entries, collected.files.map((file) => file.archivePath))))

    const staging = join(source, 'staging')
    await writeAttachments(staging, collected.files)
    const manifest = v3Manifest(collected.entries, collected.files.map((file) => file.archivePath))
    const restored = await restoreAttachments({ dshHome: target, manifest, extractionDir: staging })
    assert.equal(restored.restored, 2)
    assert.equal(restored.existing, 0)
    assert.equal(restored.bytes, image.length + document.length)
    const imageSha = digestOf(image)
    assert.deepEqual(readFileSync(join(target, 'attachments', 'v1', 'objects', imageSha.slice(0, 2), imageSha)), image)
    const fileSha = digestOf(document)
    assert.equal(readFileSync(join(target, 'attachments', 'v1', 'files', fileSha.slice(0, 2), fileSha, '说明.txt'), 'utf8'), 'file body')
    // a second restore reuses the identical files instead of overwriting them
    const again = await restoreAttachments({ dshHome: target, manifest, extractionDir: staging })
    assert.equal(again.existing, 2)
    assert.equal(again.restored, 0)
  } finally {
    rmSync(source, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  }
})

test('a file object without alias is repaired from the manifest name', async () => {
  const source = mkdtempSync(join(tmpdir(), 'dshgo-att-object-'))
  const target = mkdtempSync(join(tmpdir(), 'dshgo-att-object-target-'))
  try {
    const root = join(source, 'attachments', 'v1')
    const document = Buffer.from('object only')
    const fileRef = fileBlock(document, '旧文件.txt')
    put(root, 'file-objects', document)
    const collected = await collectAttachments({ dshHome: source, sessions: [{ originalId: 's1', rows: [row(0, [fileRef])] }] })
    assert.equal(collected.entries.length, 1)
    const sha = digestOf(document)
    assert.deepEqual(collected.entries[0].files, [`attachments/file-objects/${sha.slice(0, 2)}/${sha}`])
    const staging = join(source, 'staging')
    await writeAttachments(staging, collected.files)
    const manifest = v3Manifest(collected.entries, collected.files.map((file) => file.archivePath))
    const restored = await restoreAttachments({ dshHome: target, manifest, extractionDir: staging })
    assert.equal(restored.restored, 1)
    assert.equal(readFileSync(join(target, 'attachments', 'v1', 'files', sha.slice(0, 2), sha, '旧文件.txt'), 'utf8'), 'object only')
    assert.equal(readFileSync(join(target, 'attachments', 'v1', 'file-objects', sha.slice(0, 2), sha), 'utf8'), 'object only')
  } finally {
    rmSync(source, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  }
})

test('duplicate ids are stored once and missing refs are counted without failing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dshgo-att-dedupe-'))
  try {
    const root = join(home, 'attachments', 'v1')
    const image = Buffer.from('same image')
    const imageRef = imageBlock(image)
    put(root, 'objects', image)
    const lost = fileBlock(Buffer.from('gone'), 'gone.txt')
    const collected = await collectAttachments({
      dshHome: home,
      sessions: [{ originalId: 's1', rows: [row(0, [imageRef, lost]), row(1, [imageRef, lost])] }],
    })
    assert.equal(collected.unique, 2)
    assert.equal(collected.entries.length, 1)
    assert.equal(collected.files.length, 1)
    assert.equal(collected.missing, 1)
    assert.deepEqual(collected.bySession.get('s1'), {
      attachmentIds: [imageRef.attachment.attachmentId], missingAttachments: 1, inheritedEventCount: 0,
    })
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('over the byte limit fails before anything is written', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dshgo-att-limit-'))
  try {
    const root = join(home, 'attachments', 'v1')
    const image = Buffer.from('some image bytes')
    const imageRef = imageBlock(image)
    put(root, 'objects', image)
    const staging = join(home, 'staging')
    await assert.rejects(
      collectAttachments({ dshHome: home, sessions: [{ originalId: 's1', rows: [row(0, [imageRef])] }], maxBytes: image.length - 1 }),
      /超过上限/,
    )
    assert.equal(existsSync(staging), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('attachments are only collected from the sessions passed in', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dshgo-att-selected-'))
  try {
    const root = join(home, 'attachments', 'v1')
    const selected = Buffer.from('selected')
    const other = Buffer.from('other')
    const selectedRef = fileBlock(selected, 'a.txt')
    const otherRef = fileBlock(other, 'b.txt')
    put(root, 'files', selected, 'a.txt')
    put(root, 'files', other, 'b.txt')
    const collected = await collectAttachments({ dshHome: home, sessions: [{ originalId: 'keep', rows: [row(0, [selectedRef])] }] })
    assert.deepEqual(collected.entries.map((entry) => entry.name), ['a.txt'])
    assert.equal(collected.bySession.has('skip'), false)
    assert.equal(collected.unique, 1)
    assert.notEqual(selectedRef.attachment.attachmentId, otherRef.attachment.attachmentId)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('v3 manifests accept attachments and the exact environment.json root file', () => {
  const sha = 'a'.repeat(64)
  const objectPath = `attachments/objects/${sha.slice(0, 2)}/${sha}`
  const manifest = v3Manifest([{ id: `sha256:${sha}`, kind: 'image', bytes: 3, sha256: sha, files: [objectPath] }], [objectPath])
  assert.equal(manifest.formatVersion, 3)
  assert.doesNotThrow(() => assertManifest(manifest))
  const encoded = JSON.parse(serializeManifest(manifest))
  assert.doesNotThrow(() => assertManifest(encoded))

  const withEnvironment = v3Manifest([], ['environment.json'])
  assert.doesNotThrow(() => assertManifest(withEnvironment))

  // an unknown root prefix is rejected, and an attachment member no entry claims too
  const unknown = v3Manifest([], ['attachments2/x'])
  assert.throws(() => assertManifest(unknown), /白名单外/)
  const unclaimed = v3Manifest([], [objectPath])
  assert.throws(() => assertManifest(unclaimed), /不属于任何附件条目/)

  const entries = [
    { name: 'manifest.json', type: '-', directory: false },
    { name: 'attachments', type: 'd', directory: true },
    { name: objectPath, type: '-', directory: false },
    { name: 'environment.json', type: '-', directory: false },
  ]
  const shapeManifest = { formatVersion: 3, files: [{ path: objectPath }, { path: 'environment.json' }] }
  const accepted = verifyArchiveShape(entries, shapeManifest)
  assert.ok(accepted.roots.includes('attachments'))
  assert.ok(accepted.roots.includes('environment.json'))
  // exact-match only: the same name as a prefix, a sub-path or a directory is not it
  for (const bad of [
    { name: 'environment.json', type: 'd', directory: true },
    { name: 'environment.json/x', type: '-', directory: false },
    { name: 'environment.json.bak', type: '-', directory: false },
    { name: 'attachments-extra/x', type: '-', directory: false },
  ]) {
    assert.throws(() => verifyArchiveShape([...entries, bad], shapeManifest), /白名单|目录/, JSON.stringify(bad))
  }

  // v1/v2 must not gain the v3 roots
  const v2 = v3Manifest([], [objectPath])
  v2.formatVersion = 2
  delete v2.attachments
  assert.throws(() => assertManifest(v2), /白名单外/)
})

test('restore reports each non-compliant attachment and never overwrites a local file', async () => {
  const target = mkdtempSync(join(tmpdir(), 'dshgo-att-bad-'))
  const extraction = mkdtempSync(join(tmpdir(), 'dshgo-att-extract-'))
  try {
    const image = Buffer.from('valid image bytes')
    const imageSha = digestOf(image)
    const imagePath = `attachments/objects/${imageSha.slice(0, 2)}/${imageSha}`
    mkdirSync(dirname(join(extraction, imagePath)), { recursive: true })
    writeFileSync(join(extraction, imagePath), image)
    const fileBytes = Buffer.from('bad size')
    const fileSha = digestOf(fileBytes)
    const filePath = `attachments/files/${fileSha.slice(0, 2)}/${fileSha}/wrong.bin`
    mkdirSync(dirname(join(extraction, filePath)), { recursive: true })
    writeFileSync(join(extraction, filePath), fileBytes)
    const blocked = Buffer.from('reserved name')
    const blockedSha = digestOf(blocked)
    const blockedPath = `attachments/files/${blockedSha.slice(0, 2)}/${blockedSha}/CON.txt`
    mkdirSync(dirname(join(extraction, blockedPath)), { recursive: true })
    writeFileSync(join(extraction, blockedPath), blocked)

    const entries = [
      { id: `sha256:${imageSha}`, kind: 'image', bytes: image.length, sha256: imageSha, files: [imagePath] },
      { id: `sha256:${fileSha}`, kind: 'file', name: 'wrong.bin', bytes: fileBytes.length + 1, sha256: fileSha, files: [filePath] },
      { id: `sha256:${blockedSha}`, kind: 'file', name: 'CON.txt', bytes: blocked.length, sha256: blockedSha, files: [blockedPath] },
      { id: `sha256:${imageSha}`, kind: 'file', name: 'meta.txt', bytes: image.length, sha256: 'a'.repeat(64), files: [`attachments/file-objects/${imageSha.slice(0, 2)}/${imageSha}`] },
    ]
    // an existing local image with different bytes stays untouched
    const local = join(target, 'attachments', 'v1', 'objects', imageSha.slice(0, 2), imageSha)
    mkdirSync(dirname(local), { recursive: true })
    writeFileSync(local, Buffer.from('local bytes differ'))
    const manifest = { sessions: [], attachments: entries }
    const restored = await restoreAttachments({ dshHome: target, manifest, extractionDir: extraction })
    assert.equal(restored.restored, 0)
    assert.equal(restored.conflicts, 1)
    assert.equal(restored.failed, 3)
    assert.equal(readFileSync(local, 'utf8'), 'local bytes differ')
    const reasons = restored.rows.map((row) => row.reason).join('\n')
    assert.match(reasons, /大小或摘要/)
    assert.match(reasons, /名称不合规/)
    assert.match(reasons, /元数据不完整/)
    assert.match(reasons, /保留本机文件/)
  } finally {
    rmSync(target, { recursive: true, force: true })
    rmSync(extraction, { recursive: true, force: true })
  }
})
