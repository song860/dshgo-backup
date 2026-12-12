// Read-only inventory and explicitly requested, fixed-version dependency restore.
import { spawnSync } from 'node:child_process'

const MANAGERS = ['apt', 'npm', 'pip']
const BASE = new Set(['pnpm', 'npm', 'corepack', 'node', 'nodejs', 'pip', 'setuptools', 'wheel', 'dsh', '@deepseek-ai/dsh'])
const NAME = /^[a-z0-9][a-z0-9+._-]*$/
const SCOPED = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/
const NPM_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const PIP_VERSION = /^v?(?:\d+!)?\d+(?:\.\d+)*(?:[-_.]?(?:a|b|c|rc|alpha|beta|pre|preview)[-_.]?\d*)?(?:(?:-(?:\d+))|(?:[-_.]?(?:post|rev|r)[-_.]?\d*))?(?:[-_.]?dev[-_.]?\d*)?(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$/i
const APT_VERSION = /^(?:\d+:)?\d[a-zA-Z0-9.+~:-]*$/
const DEFAULT_TIMEOUT = 15_000
const DEFAULT_LIMIT = 1024 * 1024
const invalid = () => new TypeError('Invalid environment data')
const normalize = (manager, name) => manager === 'pip' ? name.toLowerCase().replace(/[-_.]+/g, '-') : name

function entry(manager, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  let { name, version } = value
  if (typeof name !== 'string' || name.length > 214 || name.trim() !== name) throw invalid()
  if (manager === 'pip') name = normalize(manager, name)
  if (!(NAME.test(name) || (manager === 'npm' && SCOPED.test(name)))) throw invalid()
  if (manager === 'pip' && !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) throw invalid()
  if (name === '.' || name === '..' || name.endsWith('.')) throw invalid()
  if (version === undefined || version === null || version === '') version = null
  else {
    if (typeof version !== 'string' || version.length > 256 || version.trim() !== version) throw invalid()
    const pattern = manager === 'npm' ? NPM_VERSION : manager === 'pip' ? PIP_VERSION : APT_VERSION
    if (!pattern.test(version)) throw invalid()
  }
  // A source annotation must never turn a registry package into a local install.
  if (value.source !== undefined && value.source !== manager) throw invalid()
  for (const key of ['path', 'url', 'resolved', 'direct_url', 'link', 'editable']) {
    if (value[key] !== undefined) throw invalid()
  }
  return { name, version }
}

/** Return a safe, normalized copy. Legacy manifests may omit probe metadata. */
export function validateEnvironment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const out = {}
  for (const key of ['os', 'arch', 'node', 'dsh']) {
    const v = value[key] ?? null
    if (v !== null && (typeof v !== 'string' || v.length > 128 || !/^[a-zA-Z0-9._+-]+$/.test(v))) throw invalid()
    out[key] = v
  }
  out.probes = {}
  for (const manager of MANAGERS) {
    if (!Array.isArray(value[manager]) || value[manager].length > 50_000) throw invalid()
    const seen = new Set()
    out[manager] = value[manager].map((item) => {
      const clean = entry(manager, item)
      if (seen.has(clean.name)) throw invalid()
      seen.add(clean.name)
      return clean
    }).sort((a, b) => a.name.localeCompare(b.name))
    const probe = value.probes?.[manager]
    if (value.probes !== undefined && (!probe || typeof probe.ok !== 'boolean')) throw invalid()
    out.probes[manager] = { ok: probe?.ok ?? true }
    if (probe?.ok === false) out.probes[manager].error = 'probe-failed'
    if (probe?.skipped !== undefined) {
      if (!Number.isSafeInteger(probe.skipped) || probe.skipped < 0) throw invalid()
      out.probes[manager].skipped = probe.skipped
    }
  }
  return out
}

function positive(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

// All subprocess diagnostics stay private: only a small fixed error vocabulary leaves here.
function execute(run, command, args, timeout, maxBuffer) {
  try {
    const result = run(command, args, { shell: false, encoding: 'utf8', timeout, maxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    if (!result || typeof result.then === 'function' || result.error || result.status !== 0 || result.signal) return { ok: false, error: 'command-failed' }
    const stdout = result.stdout ?? ''
    const stderr = result.stderr ?? ''
    if ((typeof stdout !== 'string' && !Buffer.isBuffer(stdout)) || (typeof stderr !== 'string' && !Buffer.isBuffer(stderr))) return { ok: false, error: 'invalid-output' }
    if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxBuffer) return { ok: false, error: 'output-limit' }
    return { ok: true, stdout: String(stdout) }
  } catch { return { ok: false, error: 'command-failed' } }
}

/** Synchronous, bounded probes; run has the same calling convention as spawnSync. */
export function collectEnvironment(options = {}) {
  const run = options.run ?? spawnSync
  const timeout = positive(options.timeoutMs, DEFAULT_TIMEOUT)
  const limit = positive(options.maxOutputBytes, DEFAULT_LIMIT)
  const out = { os: options.os ?? process.platform, arch: options.arch ?? process.arch, node: options.node ?? process.versions.node, dsh: options.dsh ?? null, apt: [], npm: [], pip: [], probes: {} }
  const omitted = { apt: 0, npm: 0, pip: 0 }
  const skip = manager => { omitted[manager]++ }
  const probe = (manager, work) => {
    try {
      out[manager] = work()
      out.probes[manager] = { ok: true, skipped: omitted[manager] }
    } catch { out[manager] = []; out.probes[manager] = { ok: false, error: 'probe-failed' } }
  }
  const read = (command, args) => {
    const result = execute(run, command, args, timeout, limit)
    if (!result.ok) throw new Error('probe-failed')
    return result.stdout
  }
  probe('apt', () => {
    const manual = options.installed === true ? null : new Set(read('apt-mark', ['showmanual']).split(/\r?\n/).filter(Boolean))
    if (manual) for (const name of manual) entry('apt', { name })
    const installed = new Map()
    const text = read('dpkg-query', ['-W', '-f=${Package}\t${Version}\t${db:Status-Status}\n'])
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      const fields = line.split('\t')
      if (fields.length !== 3 || !fields[0] || !fields[1] || !['not-installed', 'config-files', 'half-installed', 'unpacked', 'half-configured', 'triggers-awaited', 'triggers-pending', 'installed'].includes(fields[2])) throw invalid()
      const [name, version, status] = fields
      if (status !== 'installed' || (manual && !manual.has(name))) continue
      installed.set(name, entry('apt', { name, version }))
    }
    return [...installed.values()]
  })
  probe('npm', () => {
    const data = JSON.parse(read('npm', ['ls', '-g', '--depth=0', '--json']))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid()
    const dependencies = data.dependencies ?? {}
    if (typeof dependencies !== 'object' || Array.isArray(dependencies)) throw invalid()
    const packages = []
    for (const [name, info] of Object.entries(dependencies)) {
      try {
        if (!info || info.missing || info.invalid) throw invalid()
        // Only name@version is used for restore. Registry metadata never becomes
        // an installation argument; private registries and mirrors are valid.
        const resolved = typeof info.resolved === 'string' ? info.resolved : ''
        const local = info.link || /^(?:file:|link:|git(?:\+|:)|ssh:|\/|\.\.?\/)/i.test(resolved)
        if (local) {
          skip('npm')
          if (options.installed) packages.push(entry('npm', { name, version: info.version }))
          continue
        }
        const pkg = entry('npm', { name, version: info.version })
        if (!pkg.version) throw invalid()
        packages.push(pkg)
      } catch { skip('npm') }
    }
    return packages
  })
  probe('pip', () => {
    const packages = []
    const text = read('python3', ['-m', 'pip', 'freeze', ...(options.installed === true ? ['--all'] : [])])
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || line.startsWith('#')) continue
      try {
        const match = /^([^=\s]+)==([^=\s]+)$/.exec(line)
        if (match) packages.push(entry('pip', { name: match[1], version: match[2] }))
        else {
          skip('pip')
          // A direct reference already installed on the target must not be
          // treated as missing and replaced by a registry version.
          const direct = /^([A-Za-z0-9._-]+)\s*@\s*\S+/.exec(line)
          if (options.installed && direct) packages.push(entry('pip', { name: direct[1], version: null }))
        }
      } catch { skip('pip') }
    }
    return packages
  })
  return validateEnvironment(out)
}

/** Probe failures are unknown, never evidence that a package is absent. */
export function planEnvironment(saved, current) {
  saved = validateEnvironment(saved)
  current = validateEnvironment(current)
  const probes = Object.fromEntries(MANAGERS.map(manager => [manager, {
    ok: saved.probes[manager].ok && current.probes[manager].ok,
    skipped: (saved.probes[manager].skipped ?? 0) + (current.probes[manager].skipped ?? 0),
    ...(!saved.probes[manager].ok || !current.probes[manager].ok ? { error: 'probe-failed' } : {}),
  }]))
  const plan = { missing: [], different: [], installed: [], skipped: [], unknown: [], probes }
  for (const manager of MANAGERS) {
    const present = new Map(current[manager].map((item) => [item.name, item.version]))
    for (const pkg of saved[manager]) {
      const item = { manager, ...pkg }
      if (BASE.has(pkg.name)) plan.skipped.push({ ...item, reason: 'base-package' })
      else if (!saved.probes[manager].ok || !current.probes[manager].ok) plan.unknown.push({ ...item, reason: 'probe-failed' })
      else if (present.has(pkg.name)) {
        const currentVersion = present.get(pkg.name)
        if (pkg.version !== currentVersion) plan.different.push({ ...item, currentVersion })
        else plan.installed.push(item)
      } else if (!pkg.version) plan.skipped.push({ ...item, reason: 'missing-version' })
      else plan.missing.push(item)
    }
  }
  return plan
}

function installCommand(item) {
  const { manager, name, version } = item
  if (manager === 'apt') return { command: 'apt-get', args: ['install', '-y', `${name}=${version}`] }
  if (manager === 'npm') return { command: 'npm', args: ['install', '-g', `${name}@${version}`] }
  return { command: 'python3', args: ['-m', 'pip', 'install', `${name}==${version}`] }
}

/** Only missing packages are candidates. Default to preview; never update package indexes. */
export function installEnvironment(plan, { dryRun = true, run = spawnSync } = {}) {
  if (!plan || !Array.isArray(plan.missing) || typeof dryRun !== 'boolean') throw invalid()
  const report = { dryRun, commands: [], results: [], installed: 0, failed: 0, skipped: 0 }
  const seen = new Set()
  for (const item of plan.missing) {
    let clean
    try {
      if (!MANAGERS.includes(item?.manager)) throw invalid()
      clean = { manager: item.manager, ...entry(item.manager, item) }
      if (!clean.version || BASE.has(clean.name) || !plan.probes?.[clean.manager]?.ok) { report.skipped++; continue }
    } catch {
      report.results.push({ status: 'failed', error: 'invalid-package' })
      report.failed++
      continue
    }
    const key = `${clean.manager}:${clean.name}`
    if (seen.has(key)) { report.skipped++; continue }
    seen.add(key)
    const command = { ...clean, ...installCommand(clean) }
    report.commands.push(command)
    if (dryRun) report.results.push({ ...clean, status: 'dry-run' })
    else {
      const result = execute(run, command.command, [...command.args], 300_000, DEFAULT_LIMIT)
      report.results.push({ ...clean, status: result.ok ? 'installed' : 'failed', ...(result.ok ? {} : { error: result.error }) })
      if (result.ok) report.installed++
      else report.failed++
    }
  }
  return report
}
