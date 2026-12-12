// Archived sessions live in the engine's workspace registry
// ($DSH_HOME/storages/workspace.json → global.archivedSessionIds). The registry
// is not ours: a missing or damaged file must never block an export, it only
// turns the default filter into a no-op with one warning.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const WARNING = '已归档会话列表无法读取，本次按“没有已归档会话”处理'

/**
 * Read the archived session ids. Returns a Set of non-empty strings (deduped)
 * and an optional warning. A missing file is normal (no sessions were ever
 * archived); a corrupt or unexpected file gets one warning.
 */
export function archivedSessionIds(dshHome) {
  let text
  try {
    text = readFileSync(join(dshHome, 'storages', 'workspace.json'), 'utf8')
  } catch (error) {
    return { ids: new Set(), warning: error.code === 'ENOENT' ? null : WARNING }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ids: new Set(), warning: WARNING }
  }
  const raw = parsed !== null && typeof parsed === 'object' ? parsed.global?.archivedSessionIds : undefined
  if (raw === undefined || raw === null) return { ids: new Set(), warning: null }
  if (!Array.isArray(raw)) return { ids: new Set(), warning: WARNING }
  const ids = new Set(raw.filter((id) => typeof id === 'string' && id !== ''))
  return { ids, warning: null }
}
