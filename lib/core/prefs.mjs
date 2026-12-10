// Panel preferences: the last backup scope and whether a restore may add the
// landing directory to the host's workspace registry. Local UI state only —
// never part of an archive, never shared, and a corrupt file must never break
// the panel.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** The four things an export can carry, in the order the panel lists them. */
export const BACKUP_KINDS = ['sessions', 'settings', 'workspace', 'plugins']

/** First-run scope: what the old one-tap backup produced, never everything. */
export const DEFAULT_BACKUP_KINDS = ['sessions', 'settings']

/**
 * Keep only known kinds, dedupe, and return them in canonical order. `null`
 * means "not an array at all" — the caller keeps its previous choice instead of
 * silently resetting to nothing.
 */
export function normalizeBackupKinds(raw) {
  if (!Array.isArray(raw)) return null
  const wanted = new Set(raw.filter((item) => typeof item === 'string'))
  return BACKUP_KINDS.filter((kind) => wanted.has(kind))
}

/** How many finished restores the panel remembers, so it never re-adds one. */
export const RESTORE_MEMORY = 20

/** Only the outcomes the panel can render; anything else is dropped. */
const REGISTRATION_STATES = new Set(['added', 'partial', 'failed', 'gone', 'off', 'unavailable'])

function normalizeRestoreRegistrations(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = []
  for (const [id, state] of Object.entries(raw)) {
    if (typeof id === 'string' && id !== '' && REGISTRATION_STATES.has(state)) entries.push([id, state])
  }
  return Object.fromEntries(entries.slice(-RESTORE_MEMORY))
}

/** Read the saved preferences; a missing or broken file yields `{}`. */
export function readPanelPrefs(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const out = {}
    const backupRange = normalizeBackupKinds(parsed?.backupRange)
    if (backupRange !== null) out.backupRange = backupRange
    if (typeof parsed?.autoRegisterWorkspaces === 'boolean') {
      out.autoRegisterWorkspaces = parsed.autoRegisterWorkspaces
    }
    const registrations = normalizeRestoreRegistrations(parsed?.restoreRegistrations)
    if (registrations !== null) out.restoreRegistrations = registrations
    return out
  } catch {
    return {}
  }
}

/**
 * Write atomically (`.part` then rename), merging with what is already saved so
 * changing the scope cannot silently drop the other switch. A failure is
 * reported, never thrown.
 */
export function writePanelPrefs(file, prefs) {
  const current = readPanelPrefs(file)
  const backupRange = prefs?.backupRange === undefined
    ? current.backupRange
    : normalizeBackupKinds(prefs.backupRange)
  if (backupRange === null) return false
  const autoRegister = typeof prefs?.autoRegisterWorkspaces === 'boolean'
    ? prefs.autoRegisterWorkspaces
    : current.autoRegisterWorkspaces
  const registrations = prefs?.restoreRegistrations === undefined
    ? current.restoreRegistrations
    : normalizeRestoreRegistrations(prefs.restoreRegistrations)
  if (prefs?.restoreRegistrations !== undefined && registrations === null) return false
  const body = {}
  if (backupRange !== undefined) body.backupRange = backupRange
  if (autoRegister !== undefined) body.autoRegisterWorkspaces = autoRegister
  if (registrations !== undefined) body.restoreRegistrations = registrations
  const part = `${file}.part`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(part, JSON.stringify(body, null, 2), { mode: 0o600 })
    renameSync(part, file)
    return true
  } catch {
    try { rmSync(part, { force: true }) } catch { /* best effort */ }
    return false
  }
}