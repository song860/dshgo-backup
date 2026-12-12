import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SCOPE, PRESETS, SCOPE_KINDS, normalizeScope, scopeLabel, scopeToKinds, validateScope } from '../../lib/core/scope.mjs'
import { normalizeBackupKinds, readPanelPrefs, writePanelPrefs } from '../../lib/core/prefs.mjs'

test('defaults are sessions/settings', () => {
  assert.deepEqual(DEFAULT_SCOPE, ['sessions', 'settings'])
  assert.deepEqual(normalizeScope(), { kinds: [...DEFAULT_SCOPE], includeArchived: false })
})
test('normalizeScope dedupes and keeps canonical order without mutating input', () => {
  const raw = ['plugins', 'sessions', 'plugins', 'settings']
  assert.deepEqual(scopeToKinds(normalizeScope(raw)), ['sessions', 'settings', 'plugins'])
  assert.equal(raw.length, 4)
  assert.equal(scopeLabel(['sessions', 'settings']), '会话 + 基础设置')
})
test('unknown kind and malformed input are rejected with Chinese errors', () => {
  for (const raw of [['bogus'], ['sessions', 'nope'], [null], {}, 'sessions']) {
    assert.throws(() => normalizeScope(raw), /不支持|范围/)
  }
})
test('prefs normalization drops unknown kinds and invalid dependent choices', () => {
  assert.deepEqual(normalizeScope({ backupRange: ['plugins', 'bogus', 'attachments'], includeArchived: true }, { strict: false }), {
    kinds: ['plugins'], includeArchived: false,
  })
  assert.equal(normalizeBackupKinds(null), null)
  assert.deepEqual(normalizeBackupKinds(['sessions', 'bogus']), ['sessions'])
})
test('attachments requires sessions', () => {
  assert.throws(() => validateScope(normalizeScope(['attachments'])), /附件需要.*会话/)
  assert.doesNotThrow(() => validateScope(normalizeScope(['sessions', 'attachments'])))
})
test('includeArchived requires sessions and at least one kind is required', () => {
  assert.throws(() => validateScope(normalizeScope({ kinds: ['settings'], includeArchived: true })), /已归档需要.*会话/)
  assert.throws(() => validateScope(normalizeScope([])), /至少/)
  assert.throws(() => normalizeScope({ kinds: ['sessions'], includeArchived: 'true' }), /布尔/)
})
test('quick is the two safe kinds and full excludes attachments', () => {
  assert.deepEqual(PRESETS.quick, DEFAULT_SCOPE)
  assert.deepEqual(PRESETS.full, SCOPE_KINDS.filter((kind) => kind !== 'attachments'))
  assert.equal(SCOPE_KINDS.length, 9)
  for (const kinds of Object.values(PRESETS)) {
    const scope = normalizeScope(kinds)
    assert.equal(scope.includeArchived, false)
    assert.doesNotThrow(() => validateScope(scope))
  }
})

function withPrefs(fn) {
  const dir = mkdtempSync(join(tmpdir(), `dshgo-scope-${process.pid}-`))
  try { fn(join(dir, 'panel.json')) } finally { rmSync(dir, { recursive: true, force: true }) }
}
test('legacy backupRange migrates once without adding new kinds', () => withPrefs((file) => {
  writeFileSync(file, JSON.stringify({ backupRange: ['plugins', 'workspace', 'sessions', 'settings'], extra: 'keep' }))
  const first = readPanelPrefs(file)
  assert.deepEqual(first.backupRange, ['sessions', 'settings', 'workspace', 'plugins'])
  assert.equal(first.version, 2)
  assert.equal(first.includeArchived, false)
  const saved = readFileSync(file, 'utf8')
  assert.equal(JSON.parse(saved).version, 2)
  assert.equal(JSON.parse(saved).extra, 'keep')
  assert.deepEqual(readPanelPrefs(file), first)
  assert.equal(readFileSync(file, 'utf8'), saved)
}))
test('custom selection survives a prefs roundtrip and unrelated writes', () => withPrefs((file) => {
  assert.equal(writePanelPrefs(file, { backupRange: ['attachments', 'sessions'], includeArchived: true }), true)
  assert.equal(writePanelPrefs(file, { autoRegisterWorkspaces: false, restoreRegistrations: { restore1: 'added' } }), true)
  assert.deepEqual(readPanelPrefs(file), {
    version: 2, backupRange: ['sessions', 'attachments'], includeArchived: true,
    autoRegisterWorkspaces: false, restoreRegistrations: { restore1: 'added' },
  })
  assert.equal(writePanelPrefs(file, { backupRange: ['settings'] }), true)
  assert.equal(readPanelPrefs(file).includeArchived, false)
  assert.equal(writePanelPrefs(file, { backupRange: ['bogus'] }), false)
  assert.deepEqual(readPanelPrefs(file).backupRange, ['settings'])
}))
test('missing, corrupt and non-object prefs do not break the panel', () => withPrefs((file) => {
  assert.deepEqual(readPanelPrefs(file), {})
  for (const value of ['{', 'null', '[]', '42']) {
    writeFileSync(file, value)
    assert.deepEqual(readPanelPrefs(file), {})
  }
  assert.equal(writePanelPrefs(file, { autoRegisterWorkspaces: true }), true)
  assert.equal(readPanelPrefs(file).autoRegisterWorkspaces, true)
}))
