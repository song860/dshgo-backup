// Panel preferences: the last backup scope. Local UI state only — never part of
// an archive, never shared, and a corrupt file must never break the panel.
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

/** Read the saved scope; a missing or broken file yields `{}`. */
export function readPanelPrefs(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const backupRange = normalizeBackupKinds(parsed?.backupRange)
    return backupRange === null ? {} : { backupRange }
  } catch {
    return {}
  }
}

/** Write atomically (`.part` then rename); a failure is reported, never thrown. */
export function writePanelPrefs(file, prefs) {
  const backupRange = normalizeBackupKinds(prefs?.backupRange)
  if (backupRange === null) return false
  const part = `${file}.part`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(part, JSON.stringify({ backupRange }, null, 2), { mode: 0o600 })
    renameSync(part, file)
    return true
  } catch {
    try { rmSync(part, { force: true }) } catch { /* best effort */ }
    return false
  }
}