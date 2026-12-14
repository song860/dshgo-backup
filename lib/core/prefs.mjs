// Local panel preferences. Never archived; corrupt state must never break a panel.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DEFAULT_SCOPE, SCOPE_KINDS, normalizeScope } from './scope.mjs'

// Compatibility exports for older panel imports.
export const BACKUP_KINDS = SCOPE_KINDS
export const DEFAULT_BACKUP_KINDS = DEFAULT_SCOPE
export function normalizeBackupKinds(raw) {
  if (!Array.isArray(raw)) return null
  return normalizeScope(raw, { strict: false }).kinds
}
export const RESTORE_MEMORY = 20
const REGISTRATION_STATES = new Set(['added', 'partial', 'failed', 'gone', 'off', 'unavailable'])
function normalizeRestoreRegistrations(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw).filter(([id, state]) => id !== '' && REGISTRATION_STATES.has(state))
  return Object.fromEntries(entries.slice(-RESTORE_MEMORY))
}
function rawPrefs(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}
function normalizedPrefs(parsed) {
  const out = { version: 2, includeArchived: false }
  if (typeof parsed.dismissedNotice === 'string') out.dismissedNotice = parsed.dismissedNotice
  if (Array.isArray(parsed.backupRange)) {
    const scope = normalizeScope({ backupRange: parsed.backupRange, includeArchived: parsed.includeArchived }, { strict: false })
    out.backupRange = scope.kinds
    out.includeArchived = scope.includeArchived
  }
  if (typeof parsed.autoRegisterWorkspaces === 'boolean') out.autoRegisterWorkspaces = parsed.autoRegisterWorkspaces
  const registrations = normalizeRestoreRegistrations(parsed.restoreRegistrations)
  if (registrations !== null) out.restoreRegistrations = registrations
  return out
}
function savePrefs(file, body) {
  const part = `${file}.part`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(part, JSON.stringify(body, null, 2), { mode: 0o600 })
    renameSync(part, file)
    return true
  } catch {
    // This exact temporary path belongs to this prefs write.
    try { rmSync(part, { force: true }) } catch { /* best effort */ }
    return false
  }
}
/** Migrate a legacy file once, preserving the four original choices and extra fields. */
export function readPanelPrefs(file) {
  const parsed = rawPrefs(file)
  if (parsed === null) return {}
  const prefs = normalizedPrefs(parsed)
  if (parsed.version === undefined || parsed.version === 1) savePrefs(file, { ...parsed, ...prefs })
  return prefs
}
/** Merge unrelated switches and history, then write atomically. Invalid updates do not write. */
export function writePanelPrefs(file, prefs) {
  const parsed = rawPrefs(file) ?? {}
  const body = { ...parsed, ...normalizedPrefs(parsed) }
  if (typeof prefs?.dismissedNotice === 'string') body.dismissedNotice = prefs.dismissedNotice
  if (prefs?.backupRange !== undefined && !Array.isArray(prefs.backupRange)) return false
  if (prefs?.includeArchived !== undefined && typeof prefs.includeArchived !== 'boolean') return false
  try {
    const range = prefs?.backupRange ?? body.backupRange
    if (range !== undefined) {
      const scope = normalizeScope({ backupRange: range, includeArchived: prefs?.includeArchived ?? body.includeArchived })
      // Removing sessions also clears its dependent selections when reading old state.
      if (!scope.kinds.includes('sessions')) {
        if (scope.kinds.includes('attachments') || prefs?.includeArchived === true) return false
        scope.includeArchived = false
      }
      body.backupRange = scope.kinds
      body.includeArchived = scope.includeArchived
    } else if (prefs?.includeArchived === true) return false
  } catch { return false }
  if (typeof prefs?.autoRegisterWorkspaces === 'boolean') body.autoRegisterWorkspaces = prefs.autoRegisterWorkspaces
  if (prefs?.restoreRegistrations !== undefined) {
    const registrations = normalizeRestoreRegistrations(prefs.restoreRegistrations)
    if (registrations === null) return false
    body.restoreRegistrations = registrations
  }
  return savePrefs(file, body)
}
