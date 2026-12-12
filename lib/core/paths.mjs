// DSH paths and the session-directory naming rules.
// The projectKey/encodeSegment algorithms are copied verbatim from
// @deepseek-ai/dsh-session-persistence-jsonl so restoring a session never lands
// in a directory the engine would not look at.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'

export const SESSION_HEADER_VERSION = 4
export const ZSTD_LOG_NAME = 'session.v4.jsonl.zstd'
export const PLAIN_LOG_NAME = 'session.v4.jsonl'
export const LIFECYCLE_DIR = '.dsh-go-lifecycle'
export const NO_CWD_DIR = '_no-cwd'

export const FORMAT = 'dsh-go-backup'
// 2 adds workspace/ + plugins/ payloads, workspaces/plugins metadata and the
// compact [path, bytes, sha256, x?] file tuples. 3 adds the attachments/
// payload, manifest.attachments metadata and the optional environment.json root
// file. v1 / v2 archives stay readable; 0.1.40 rejects v3 with its existing
// "不支持的归档版本" message.
export const FORMAT_VERSION = 3

/** Resolve DSH_HOME: explicit flag → $DSH_HOME → ~/.dsh. */
export function resolveDshHome(explicit) {
  const raw = typeof explicit === 'string' && explicit !== ''
    ? explicit
    : (process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh'))
  return resolve(raw)
}

/** The plugin's own private directory; never $DSH_HOME/dsh-go/. */
export function backupLayout(dshHome) {
  const root = join(dshHome, 'dsh-go-backup')
  return {
    root,
    archives: join(root, 'archives'),
    jobs: join(root, 'jobs'),
    runtime: join(root, 'runtime'),
    logs: join(root, 'logs'),
    rollback: join(root, 'rollback'),
    tmp: join(root, 'tmp'),
    // last resort for a workspace whose original path cannot be written (§3.5)
    restored: join(root, 'restored'),
    // verified copy of the plugin package itself (shared storage is only a mirror)
    plugin: join(root, 'plugin'),
    pluginMeta: join(root, 'plugin.json'),
    index: join(root, 'archives', 'index.json'),
    ledger: join(root, 'restores.json'),
    // panel preferences (last backup scope); local UI state, never archived
    panel: join(root, 'panel.json'),
  }
}

/** Exact copy of the engine's encodeSegment (session id → path segment). */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** Exact copy of the engine's projectKey (cwd → sessions subdirectory name). */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

export function projectDir(sessionsRoot, cwd) {
  return cwd === undefined ? join(sessionsRoot, NO_CWD_DIR) : join(sessionsRoot, projectKey(cwd))
}

export function sessionDir(sessionsRoot, cwd, id) {
  return join(projectDir(sessionsRoot, cwd), encodeSegment(id))
}

/** True when `child` resolves to a path strictly inside `parent`. */
export function isInside(parent, child) {
  const p = resolve(parent)
  const c = resolve(child)
  return c.startsWith(p.endsWith(sep) ? p : p + sep)
}

/** Reject archive entries that could escape the extraction directory. */
export function isSafeArchivePath(name) {
  if (typeof name !== 'string' || name === '') return false
  if (name.includes('\u0000') || name.includes('\\') || name.includes('\n')) return false
  if (name.startsWith('/') || isAbsolute(name)) return false
  const parts = name.split('/')
  return parts.every((part) => part !== '..' && part !== '')
}

export function timestamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export function isoNow() {
  return new Date().toISOString()
}

/**
 * Default shared-storage root per platform. Pure so it can be tested: Android
 * exposes /sdcard/Download, desktop builds get the user's Downloads folder.
 */
export function defaultPersistentRoot({
  platform = process.platform,
  hasSdcard = existsSync('/sdcard/Download'),
  home = homedir(),
} = {}) {
  if (hasSdcard) return '/sdcard/Download/DSH-Go'
  if (platform === 'darwin') return join(home, 'Downloads', 'DSH-Go')
  const downloads = join(home, 'Downloads')
  if (existsSync(downloads) && downloads !== home) return join(downloads, 'DSH-Go')
  return join(home, 'DSH-Go')
}

/**
 * Shared storage (survives reinstall). The app's private dir does not: uninstalling
 * dsh-go wipes $DSH_HOME, so a backup that only lives there is worthless.
 * Override with $DSHGO_PERSISTENT_DIR (used by tests).
 */
export function persistentRoot() {
  return process.env.DSHGO_PERSISTENT_DIR || defaultPersistentRoot()
}

/** Human-readable form of a path: the home directory becomes "~". */
export function displayPath(target, home = homedir()) {
  const resolved = resolve(target)
  const base = resolve(home)
  return resolved === base || resolved.startsWith(base + sep) ? `~${resolved.slice(base.length)}` : resolved
}

export function persistentArchivesDir() {
  return join(persistentRoot(), 'backups')
}

export function persistentCliDir() {
  return join(persistentRoot(), 'cli')
}

/**
 * Published copy of the plugin itself (package.json + lib/ + bin/ + manifest +
 * README). Without it a reinstall can restore sessions but not the panel, since
 * the installed plugin only lives in $DSH_HOME/dsh-go/plugins/.
 */
export function persistentPluginDir() {
  return join(persistentRoot(), 'plugin')
}