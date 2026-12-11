#!/usr/bin/env node
// Synthetic end-to-end checks for the backup CLI. Never touches the real DSH_HOME.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { encodeLog, decodeLog } from '../lib/core/session.mjs'
import { latestStatus } from '../lib/core/job.mjs'
import { FORMAT_VERSION, backupLayout, projectKey, encodeSegment, defaultPersistentRoot, displayPath } from '../lib/core/paths.mjs'
import { MAX_BUFFER, MAX_ENTRIES, archiveRootsFor, verifyArchiveShape } from '../lib/core/archive.mjs'
import { ALLOWED_PREFIXES, ARCHIVE_ROOTS, MAX_MANIFEST_BYTES, assertManifest, createManifest, finalizeManifest, isAllowedPath, prefixesForVersion, rootsForVersion, serializeManifest } from '../lib/core/manifest.mjs'
import { pruneStores, rebuildIndex, scanArchiveDir, sidecarSummary } from '../lib/core/report.mjs'
import { WORKSPACE_MAX_BYTES, WORKSPACE_MAX_FILES, checkEntryBudget, checkWorkspaceLimits, collectWorkspaceFiles, discoverWorkspaces, matchesSensitiveName, placeWorkspace, planWorkspaceTarget, restorableWorkspaceTarget, restoreWorkspaceFiles, selectWorkspacesForRestore, spaceNeeds } from '../lib/core/workspace.mjs'
import { allocateSafeName, collectPluginFiles, pluginBundleProblem, safePluginName } from '../lib/core/plugins.mjs'
import { PLUGIN_INSTALL_TIMEOUT_MS, compareDshVersions, parseDshVersion, satisfiesDshRange } from '../lib/core/plugin-restore.mjs'

const CLI = new URL('../bin/dshgo-backup.mjs', import.meta.url).pathname
const SOURCE_PLUGIN = fileURLToPath(new URL('..', import.meta.url))
// never touch the real /sdcard during tests
process.env.DSHGO_PERSISTENT_DIR = join(tmpdir(), `dshgo-persistent-${process.pid}`)
const ROOT = join(tmpdir(), `dshgo-backup-test-${process.pid}`)
const SRC = join(ROOT, 'src')
const DST = join(ROOT, 'dst')
const CWD = '/tmp'

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

async function testAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

function cli(args, dshHome, extraEnv = {}) {
  const out = execFileSync(process.execPath, [CLI, ...args, '--dsh-home', dshHome, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR, ...extraEnv },
  })
  return JSON.parse(out)
}

function cliFail(args, dshHome, extraEnv = {}) {
  try {
    execFileSync(process.execPath, [CLI, ...args, '--dsh-home', dshHome, '--json'], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR, ...extraEnv },
    })
    return null
  } catch (error) {
    return JSON.parse(String(error.stdout))
  }
}

/**
 * A fake `dsh` on PATH: records its argv, optionally corrupts a file the way a
 * half-finished `dsh plugin add` would, then exits with the scripted code.
 * Never touches a real profile — DSH_HOME is the temp home of the test.
 */
function stubDsh({ exit = 0, corrupt = null, marker = '{"broken":true}\n', mkdir: makeDir = null } = {}) {
  const dir = join(ROOT, `stub-bin-${stubDsh.count++}`)
  mkdirSync(dir, { recursive: true })
  const log = join(dir, 'calls.log')
  const envLog = join(dir, 'env.log')
  const lines = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${log}"`,
    // the child must inherit the same DSH_HOME as the restore, otherwise a
    // --dsh-home run would install into somebody else's profile
    `printf 'DSH_HOME=%s\\n' "\${DSH_HOME-}" >> "${envLog}"`,
  ]
  if (corrupt !== null) lines.push(`printf '%s' '${marker.replace(/'/g, "'\\''")}' > "${corrupt}"`)
  if (makeDir !== null) lines.push(`mkdir -p "${makeDir}"`)
  lines.push(`exit ${exit}`)
  writeFileSync(join(dir, 'dsh'), `${lines.join('\n')}\n`)
  chmodSync(join(dir, 'dsh'), 0o755)
  return {
    dir,
    log,
    // /usr/bin:/bin stay on PATH: the CLI itself still needs `tar`
    env: { PATH: `${dir}:/usr/local/bin:/usr/bin:/bin` },
    calls() {
      if (!existsSync(log)) return []
      return readFileSync(log, 'utf8').split('\n').filter(Boolean)
    },
    envCalls() {
      if (!existsSync(envLog)) return []
      return readFileSync(envLog, 'utf8').split('\n').filter(Boolean)
    },
  }
}
stubDsh.count = 0

/** Put an exported archive (and its sidecar) where restore will look for it. */
function placeArchive(home, exp) {
  mkdirSync(privateArchives(home), { recursive: true })
  const dest = join(privateArchives(home), exp.result.name)
  copyFileSync(exp.result.archive, dest)
  copyFileSync(exp.result.archive.replace(/\.tar$/, '.json'), dest.replace(/\.tar$/, '.json'))
  return exp.result.name
}

function writeSession(home, { id, cwd, events, isSeeded = false, parentSession, origin, agentPreset = 'standard' }) {
  const dir = join(home, 'sessions', projectKey(cwd), encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: 1796000000000 + Math.floor(Math.random() * 1000),
    cwd,
    isSeeded,
    delegationDepth: parentSession ? 1 : 0,
    agentPreset,
  }
  if (parentSession !== undefined) header.parentSession = parentSession
  if (origin !== undefined) header.origin = origin
  const buffer = encodeLog({ header, events, compression: 'zstd' })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), buffer)
  return { dir, header, buffer }
}

/** Build the reduced copy the panel actually runs (bin/ + lib/core/ + package.json). */
function runtimeCopy() {
  const runtime = join(ROOT, 'runtime-copy')
  mkdirSync(join(runtime, 'lib'), { recursive: true })
  cpSync(join(SOURCE_PLUGIN, 'bin'), join(runtime, 'bin'), { recursive: true })
  cpSync(join(SOURCE_PLUGIN, 'lib', 'core'), join(runtime, 'lib', 'core'), { recursive: true })
  copyFileSync(join(SOURCE_PLUGIN, 'package.json'), join(runtime, 'package.json'))
  return runtime
}

const PLUGIN_NAME = JSON.parse(readFileSync(join(SOURCE_PLUGIN, 'package.json'), 'utf8')).name

/** A minimal native plugin package: enough for looksLikePlugin() and a publish. */
function fakePluginSource(dir, version) {
  const pkg = JSON.parse(readFileSync(join(SOURCE_PLUGIN, 'package.json'), 'utf8'))
  const { dependencies, devDependencies, ...rest } = pkg
  mkdirSync(join(dir, 'lib'), { recursive: true })
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...rest, version }, null, 2))
  writeFileSync(join(dir, 'lib', 'index.js'), `export const name = ${JSON.stringify(PLUGIN_NAME)}\nexport function apply() {}\n`)
  writeFileSync(join(dir, 'cordis.patch.yml'), 'patch: "1.0.0"\n')
  writeFileSync(join(dir, 'README.md'), '# fake plugin\n')
  writeFileSync(join(dir, 'bin', 'fake.mjs'), '')
  return dir
}

/**
 * Register a link: install the way `dsh plugin add <dir>` does: a dependency in
 * profiles/<profile>/package.json plus (usually) a node_modules symlink.
 */
function writeProfile(home, name, { source, symlink = true }) {
  const profile = join(home, 'profiles', 'web')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dsh: { profile: { bundles: [name] } },
    dependencies: { [name]: `link:${source}` },
  }, null, 2))
  if (symlink) {
    const link = join(profile, 'node_modules', ...name.split('/'))
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(source, link, 'dir')
  }
  return profile
}

/**
 * A native dsh-go plugin package: a `dshGo` contribution block plus a bundle
 * patch, which is what `dsh plugin add` needs to actually load it (S2).
 */
function makeNativePlugin(dir, {
  name,
  version = '0.1.0',
  panels = [],
  sessionActions = [],
  patch = './cordis.patch.yml',
  writePatch = true,
  dependencies,
  enginesDsh = '>=0.2.1-rc.2 <0.3.0-0',
} = {}) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'lib'), { recursive: true })
  const pkg = {
    name,
    version,
    private: true,
    type: 'module',
    main: 'lib/index.js',
    dsh: { bundle: { patch } },
    engines: { dsh: enginesDsh, node: '>=22.15.0' },
    dshGo: {
      v: 1,
      title: { zh: name, en: name },
      icon: 'archive',
      contributes: {
        panels: panels.map((id) => ({ id, title: id, icon: 'archive', placement: ['features'] })),
        'session.actions': sessionActions.map((id) => ({ id, label: id, icon: 'download' })),
      },
    },
  }
  if (dependencies !== undefined) pkg.dependencies = dependencies
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
  writeFileSync(join(dir, 'lib', 'index.js'), `export const name = ${JSON.stringify(name)}\n`)
  if (writePatch) writeFileSync(join(dir, 'cordis.patch.yml'), 'patch: "1.0.0"\n')
  return dir
}

/** A profile package.json with several registrations (no node_modules needed). */
function writePluginProfile(home, profile, { dependencies = {}, bundles = [] }) {
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${profile}`,
    private: true,
    dsh: { profile: { bundles } },
    dependencies,
  }, null, 2))
  return dir
}

function walkFiles(dir, prefix = '') {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...walkFiles(join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out
}

function listRestored(home) {
  const out = []
  const sessionsRoot = join(home, 'sessions')
  if (!existsSync(sessionsRoot)) return out
  for (const project of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    for (const session of readdirSync(join(sessionsRoot, project.name), { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      const file = join(sessionsRoot, project.name, session.name, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      out.push({ project: project.name, dir: session.name, log: decodeLog(readFileSync(file), 'zstd') })
    }
  }
  return out
}

rmSync(ROOT, { recursive: true, force: true })
for (const home of [SRC, DST]) {
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
}

const events = (n, tag) => Array.from({ length: n }, (_, i) => JSON.stringify({ type: 'user/message', seq: i + 1, tag }))
writeSession(SRC, { id: 'session-alpha', cwd: CWD, events: events(5, 'a') })
writeSession(SRC, { id: 'session-beta', cwd: CWD, events: events(3, 'b'), isSeeded: true })
writeSession(SRC, { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', cwd: CWD, events: events(2, 'child'), parentSession: 'session-alpha', origin: 'subagent' })
writeSession(SRC, { id: 'session-orphan', cwd: '/nonexistent/workspace', events: events(2, 'orphan') })
writeFileSync(join(SRC, 'AGENTS.md'), '# test agents\n')
writeFileSync(join(SRC, 'dsh-go', 'ui.json'), '{"theme":"dark"}\n')

console.log('synthetic dsh-go backup tests')

test('info reports sessions and zstd', () => {
  const info = cli(['info'], SRC)
  assert.equal(info.ok, true)
  assert.equal(info.result.sessions, 4)
  assert.equal(info.result.zstd, true)
})

// restore only reads the private dir, so the archive these tests restore has to
// be exported without mirroring (mirroring drops the private copy)
let archiveName = null

test('export writes an archive and reports sessions', () => {
  const res = cli(['export', '--no-mirror'], SRC)
  assert.equal(res.ok, true)
  assert.equal(res.result.sessions, 4)
  assert.ok(existsSync(res.result.archive))
  assert.deepEqual(res.result.settings.sort(), ['AGENTS.md', 'dsh-go/ui.json'])
  archiveName = res.result.name
})

test('--settings none exports sessions only', () => {
  const res = cli(['export', '--settings', 'none'], SRC)
  assert.equal(res.ok, true)
  assert.deepEqual(res.result.settings, [])
  const verified = cli(['verify', res.result.name], SRC)
  assert.deepEqual(verified.result.settings, [])
  const members = execFileSync('tar', ['-tf', res.result.archive], { encoding: 'utf8' }).split('\n').filter(Boolean)
  assert.equal(members.some((name) => name.startsWith('settings/')), false, 'settings/ leaked into the archive')
})

test('export leaves no lifecycle dir, lock or staging', () => {
  assert.equal(existsSync(join(SRC, 'sessions', '.dsh-go-lifecycle')), false)
  assert.equal(existsSync(join(SRC, 'dsh-go-backup', 'jobs', 'lock')), false)
  assert.deepEqual(readdirSync(join(SRC, 'dsh-go-backup', 'tmp')), [])
})

test('verify passes for a healthy archive', () => {
  const res = cli(['verify', archiveName], SRC)
  assert.equal(res.ok, true)
  assert.equal(res.result.sessions, 4)
})

test('restore creates new ids and preserves events', () => {
  const res = cli(['restore', archiveName], SRC)
  assert.equal(res.ok, true)
  const restored = listRestored(SRC).filter((entry) => entry.log.header.id.startsWith('session-') || entry.log.header.origin === 'subagent')
  assert.ok(res.result.report.sessions.length >= 3)
  const alpha = res.result.report.sessions.find((item) => item.originalId === 'session-alpha')
  assert.ok(alpha)
  assert.notEqual(alpha.newId, 'session-alpha')
  const file = join(SRC, 'sessions', projectKey(CWD), alpha.newId, 'session.v4.jsonl.zstd')
  const log = decodeLog(readFileSync(file), 'zstd')
  assert.equal(log.header.id, alpha.newId)
  assert.equal(log.events.length, 5)
  assert.equal(log.header.createdAt > 0, true)
})

test('restored subagent points at the new parent id', () => {
  const ledger = JSON.parse(readFileSync(join(SRC, 'dsh-go-backup', 'restores.json'), 'utf8'))
  const entry = ledger.entries.at(-1)
  const parent = entry.sessions.find((item) => item.originalId === 'session-alpha')
  const child = entry.sessions.find((item) => item.originalId === 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
  const file = join(SRC, 'sessions', projectKey(CWD), child.newId, 'session.v4.jsonl.zstd')
  const log = decodeLog(readFileSync(file), 'zstd')
  assert.equal(log.header.parentSession, parent.newId)
  assert.equal(log.header.origin, 'subagent')
})

test('missing workspace is skipped and reported', () => {
  const res = cli(['restore', archiveName, '--force'], SRC)
  assert.ok(res.result.skipped.some((item) => item.id === 'session-orphan'))
})

test('restoring twice without --force is refused', () => {
  const res = cliFail(['restore', archiveName], SRC)
  assert.ok(res !== null)
  assert.equal(res.ok, false)
})

test('a mistyped flag is rejected instead of restoring everything', () => {
  // --sesion must not be read as "no --session given" (= restore all)
  const res = cliFail(['restore', archiveName, '--sesion', 'session-alpha'], SRC)
  assert.ok(res !== null, 'typo must exit non-zero')
  assert.equal(res.ok, false)
  assert.equal(res.exitCode, 3)
  assert.match(res.error, /未知参数/)
})

test('tampered archive is rejected by verify', () => {
  const path = join(SRC, 'dsh-go-backup', 'archives', archiveName)
  const buffer = readFileSync(path)
  // manifest.json is the first member: 512-byte tar header, then its payload starts
  // at 512. Breaking the leading "{" keeps this independent of the manifest length.
  buffer[512] ^= 0xff
  const evil = join(ROOT, 'tampered.tar')
  writeFileSync(evil, buffer)
  const res = cliFail(['verify', evil], SRC)
  assert.ok(res !== null, 'verify should fail')
  assert.equal(res.ok, false)
})

test('tar with ../ entries is rejected', () => {
  const staging = join(ROOT, 'evil-staging')
  mkdirSync(staging, { recursive: true })
  writeFileSync(join(staging, 'manifest.json'), '{}')
  const evilTar = join(ROOT, 'evil.tar')
  execFileSync('tar', ['-cf', evilTar, '--transform', 's|^|../|', '-C', staging, 'manifest.json'])
  // restore only reads the private dir, so a hostile file has to get in there first
  const home = freshHome('traversalhome')
  const name = placeInPrivate(home, evilTar, 'dshgo-backup-20261210-101010.tar')
  const res = cliFail(['restore', name], home)
  assert.ok(res !== null, 'traversal archive must fail')
  assert.match(res.error, /不安全路径|不允许的条目/)
  assert.equal(countSessions(home), 1, 'nothing may be written')
})

test('rollback removes restored sessions and restores settings', () => {
  writeFileSync(join(SRC, 'AGENTS.md'), '# changed later\n')
  const res = cli(['restore', archiveName, '--force', '--settings', 'default'], SRC)
  assert.equal(res.ok, true)
  const restoreId = res.result.report.restoreId
  const removed = cli(['rollback', restoreId], SRC)
  assert.equal(removed.ok, true)
  assert.ok(removed.result.removedSessions.length > 0)
  assert.equal(readFileSync(join(SRC, 'AGENTS.md'), 'utf8'), '# changed later\n')
})

test('single-session export produces a one-session archive', () => {
  const res = cli(['export-session', 'session-beta', '--no-mirror'], SRC)
  assert.equal(res.ok, true)
  const verify = cli(['verify', res.result.name], SRC)
  assert.equal(verify.result.sessions, 1)
})

test('a single-session archive restores on its own', () => {
  const exported = cli(['export-session', 'session-beta', '--no-mirror'], SRC).result
  const res = cli(['restore', exported.name], SRC)
  assert.equal(res.ok, true)
  assert.equal(res.result.report.sessions.length, 1, 'exactly one session must come back')
  const newId = res.result.report.sessions[0].newId
  assert.notEqual(newId, 'session-beta', 'restore must allocate a new id')
  const file = join(SRC, 'sessions', projectKey(CWD), newId, 'session.v4.jsonl.zstd')
  assert.equal(decodeLog(readFileSync(file), 'zstd').events.length, 3)
})

test('restore --session writes only the picked session', () => {
  const archive = cli(['export', '--no-mirror'], SRC).result.name
  const res = cli(['restore', archive, '--session', 'session-alpha'], SRC)
  assert.equal(res.ok, true)
  assert.equal(res.result.report.sessions.length, 1, 'only one session may be written')
  assert.equal(res.result.report.sessions[0].originalId, 'session-alpha')
  assert.notEqual(res.result.report.sessions[0].newId, 'session-alpha')
  const unselected = res.result.report.unselected
  assert.ok(unselected.includes('session-beta'), 'other sessions reported as unselected')
  assert.equal(unselected.includes('session-alpha'), false, 'the picked session must not be listed as unselected')
})

test('--session with an unknown id is rejected', () => {
  const archive = cli(['export', '--no-mirror'], SRC).result.name
  const res = cliFail(['restore', archive, '--session', 'session-does-not-exist'], SRC)
  assert.ok(res !== null, 'unknown id must fail')
  assert.match(res.error, /归档里没有这些会话/)
})

test('--session on a subagent without its parent is refused', () => {
  const archive = cli(['export', '--no-mirror'], SRC).result.name
  const child = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const res = cliFail(['restore', archive, '--session', child], SRC)
  assert.ok(res !== null, 'orphan pick must fail')
  assert.match(res.error, /没有可恢复/)
})

test('--session with parent and child keeps the parent link', () => {
  const archive = cli(['export', '--no-mirror'], SRC).result.name
  const child = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const res = cli(['restore', archive, '--session', `session-alpha,${child}`], SRC)
  assert.equal(res.ok, true)
  assert.equal(res.result.report.sessions.length, 2)
  const parent = res.result.report.sessions.find((item) => item.originalId === 'session-alpha')
  const kid = res.result.report.sessions.find((item) => item.originalId === child)
  const file = join(SRC, 'sessions', projectKey(CWD), kid.newId, 'session.v4.jsonl.zstd')
  assert.equal(decodeLog(readFileSync(file), 'zstd').header.parentSession, parent.newId)
})

test('export records the title and time used by the picker', () => {
  const home = join(ROOT, 'title-home')
  const titled = writeSession(home, { id: 'session-titled', cwd: CWD, events: events(1, 't') })
  writeSession(home, { id: 'session-untitled', cwd: CWD, events: events(1, 'u') })
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, 'session-titled.json'), JSON.stringify({ record: { rows: { title: { val: '  备份方案讨论  ' } } } }))

  const res = cli(['export', '--no-mirror'], home)
  const sidecar = JSON.parse(readFileSync(res.result.archive.replace(/\.tar$/, '.json'), 'utf8'))
  const byId = new Map(sidecar.sessions.map((item) => [item.originalId, item]))
  assert.equal(byId.get('session-titled').title, '备份方案讨论', 'title comes from the projection cache, trimmed')
  assert.equal(byId.get('session-untitled').title, null, 'no cache entry means no title')
  assert.equal(typeof byId.get('session-titled').createdAt, 'number', 'createdAt is recorded')
  assert.equal(byId.get('session-titled').createdAt, titled.header.createdAt)
  // the sidecar is a summary now; the per-file list only exists inside the tar
  assert.equal(sidecar.files, undefined)
  assert.equal(sidecar.manifest, undefined)
})

test('shared storage default follows the platform', () => {
  assert.equal(defaultPersistentRoot({ platform: 'linux', hasSdcard: true, home: '/root' }), '/sdcard/Download/DSH-Go', 'android')
  assert.equal(defaultPersistentRoot({ platform: 'darwin', hasSdcard: false, home: '/Users/me' }), '/Users/me/Downloads/DSH-Go', 'macOS')
  assert.equal(defaultPersistentRoot({ platform: 'linux', hasSdcard: false, home: '/nonexistent-home-dshgo' }), '/nonexistent-home-dshgo/DSH-Go', 'linux fallback')
  assert.equal(displayPath('/root/.dsh/x', '/root'), '~/.dsh/x')
  assert.equal(displayPath('/sdcard/Download/DSH-Go', '/root'), '/sdcard/Download/DSH-Go')
})

test('profile patch path follows $DSH_PROFILE', () => {
  const home = join(ROOT, 'profile-home')
  mkdirSync(join(home, 'profiles', 'tui'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'tui', 'cordis.patch.yml'), '[]\n')
  writeSession(home, { id: 'session-profile', cwd: CWD, events: events(1, 'p') })
  const out = execFileSync(process.execPath, [CLI, 'export', '--dsh-home', home, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_PROFILE: 'tui', DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  const res = JSON.parse(out)
  assert.deepEqual(res.result.settings, ['profiles/tui/cordis.patch.yml'], 'hard-coded web profile leaked in')
})

test('_no-cwd sessions are excluded unless requested', () => {
  const before = cli(['info'], SRC).result.sessions
  const dir = join(SRC, 'sessions', '_no-cwd', encodeSegment('session-nocwd'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), encodeLog({
    header: { type: 'session', version: 4, id: 'session-nocwd', createdAt: 1796000000001, isSeeded: false, delegationDepth: 0 },
    events: events(1, 'n'),
    compression: 'zstd',
  }))
  const plain = cli(['export'], SRC)
  assert.equal(plain.result.sessions, before)
  const withNoCwd = cli(['export', '--include-no-cwd'], SRC)
  assert.equal(withNoCwd.result.sessions, before + 1)
})

test('retention: 2 full backups, 5 session exports, one copy each', () => {
  // its own store: earlier tests leave their own (now foreign) archives behind
  const shared = join(ROOT, 'retention-shared')
  rmSync(shared, { recursive: true, force: true })
  mkdirSync(shared, { recursive: true })
  const env = { DSHGO_PERSISTENT_DIR: shared }
  for (let i = 0; i < 4; i++) cli(['export'], SRC, env)
  for (let i = 0; i < 6; i++) cli(['export-session', 'session-beta'], SRC, env)

  const privateTars = readdirSync(join(SRC, 'dsh-go-backup', 'archives')).filter((name) => name.endsWith('.tar'))
  const sharedTars = readdirSync(join(shared, 'backups')).filter((name) => name.endsWith('.tar'))

  // mirrored archives must not stay duplicated in the private dir
  assert.deepEqual(privateTars, [], 'private copies should be dropped after mirroring')
  assert.equal(sharedTars.filter((name) => !name.includes('-session.tar')).length, 2, 'full backups')
  assert.equal(sharedTars.filter((name) => name.includes('-session.tar')).length, 5, 'session exports')

  // every listed archive must actually resolve
  const listed = cli(['list'], SRC, env).result.archives
  assert.equal(listed.length, 7)
  for (const entry of listed) assert.ok(existsSync(entry.path), `missing ${entry.file}`)
})

test('retention never deletes an archive its own index does not list', () => {
  const home = join(ROOT, 'prune-home')
  const shared = join(ROOT, 'prune-shared')
  rmSync(home, { recursive: true, force: true })
  rmSync(shared, { recursive: true, force: true })
  mkdirSync(shared, { recursive: true })
  const layout = backupLayout(home)
  mkdirSync(layout.archives, { recursive: true })
  const owned = [
    'dshgo-backup-20261210-220001.tar',
    'dshgo-backup-20261210-220002.tar',
    'dshgo-backup-20261210-220003.tar',
  ]
  const index = { version: 1, archives: [] }
  owned.forEach((file, i) => {
    const path = join(shared, file)
    writeFileSync(path, Buffer.alloc(16))
    utimesSync(path, new Date(2026, 11, 10, 22, i), new Date(2026, 11, 10, 22, i))
    index.archives.push({
      file, bytes: 16, sha256: null, createdAt: `2026-12-10T14:00:0${i}Z`,
      sessions: 1, settings: [], workspaces: 0, plugins: 0, totalBytes: 0, location: 'persistent',
    })
  })
  writeFileSync(layout.index, JSON.stringify(index))
  // another DSH_HOME's archive (or one whose index was lost): never a candidate
  const foreign = join(shared, 'dshgo-backup-20261210-224023.tar')
  writeFileSync(foreign, Buffer.alloc(16))
  utimesSync(foreign, new Date(2026, 11, 10, 22, 40), new Date(2026, 11, 10, 22, 40))

  const res = pruneStores(layout, shared, { keepFull: 2, keepSession: 5 })
  assert.deepEqual(res.removed, [owned[0]], 'only the owned archive past the limit is removed')
  assert.ok(existsSync(foreign), 'an unlisted archive in the shared store must survive')
  assert.ok(existsSync(join(shared, owned[1])) && existsSync(join(shared, owned[2])), 'the newest two stay')
})

test('a --no-mirror export leaves the shared store untouched', () => {
  const dir = makeWorkspace('ws-nomirror')
  const home = workspaceHome('ws-nomirror-home', [dir])
  const shared = join(ROOT, 'nomirror-shared')
  rmSync(shared, { recursive: true, force: true })
  mkdirSync(shared, { recursive: true })
  const foreign = join(shared, 'dshgo-backup-20261210-224023.tar')
  writeFileSync(foreign, Buffer.alloc(16))

  const res = cli(['export', '--with', 'workspace', '--workspace', dir, '--settings', 'none', '--no-mirror'],
    home, { DSHGO_PERSISTENT_DIR: shared })
  assert.equal(res.ok, true)
  assert.ok(existsSync(foreign), 'a --no-mirror run must not prune the shared store')
  assert.deepEqual(readdirSync(shared).filter((name) => name.endsWith('.tar')), [basename(foreign)])
})

test('export mirrors the archive to shared storage', () => {
  const res = cli(['export'], SRC)
  assert.ok(res.result.persistentPath, 'mirror path missing')
  assert.ok(existsSync(res.result.persistentPath), 'mirrored archive missing')
  assert.ok(res.result.persistentPath.startsWith(process.env.DSHGO_PERSISTENT_DIR))
})

test('export publishes the plugin package itself', () => {
  const res = cli(['export'], SRC)
  const dir = join(process.env.DSHGO_PERSISTENT_DIR, 'plugin')
  assert.equal(res.result.pluginBundle.path, dir, 'pluginBundle path mismatch')
  assert.match(res.result.pluginBundle.sha256, /^[0-9a-f]{64}$/)
  for (const name of ['package.json', 'cordis.patch.yml', 'README.md', 'lib/index.js', 'lib/core/paths.mjs', 'bin/dshgo-backup.mjs']) {
    assert.ok(existsSync(join(dir, name)), `published copy is missing ${name}`)
  }
  assert.equal(existsSync(join(dir, 'test')), false, 'test/ must not be published')
  const published = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const source = JSON.parse(readFileSync(join(SOURCE_PLUGIN, 'package.json'), 'utf8'))
  assert.equal(published.version, source.version)
  assert.equal(published.name, '@song860/dshgo-backup')
  assert.ok(published.dshGo?.contributes?.panels?.length >= 1, 'manifest lost the panel declaration')

  // a .tgz next to the unpacked bundle: App "从本地导入" needs a file
  const tarball = res.result.pluginBundle.tarball
  assert.ok(tarball, 'tarball missing')
  assert.equal(tarball.name, `song860-dshgo-backup-${source.version}.tgz`)
  const tarPath = join(process.env.DSHGO_PERSISTENT_DIR, tarball.name)
  assert.ok(existsSync(tarPath), 'tarball not written to shared storage')
  assert.equal(tarball.bytes, statSync(tarPath).size)
  assert.match(tarball.sha256, /^[0-9a-f]{64}$/)
  const entries = execFileSync('tar', ['-tzf', tarPath], { encoding: 'utf8' }).trim().split('\n')
  assert.ok(entries.includes('package/package.json'), 'npm-style root missing')
  assert.ok(entries.includes('package/bin/dshgo-backup.mjs'), 'CLI missing from tarball')
  assert.ok(entries.every((name) => name.startsWith('package/')), 'entries must stay under package/')
})

test('recovery note documents the reinstall steps', () => {
  cli(['export'], SRC)
  const note = readFileSync(join(process.env.DSHGO_PERSISTENT_DIR, 'cli', '恢复说明.txt'), 'utf8')
  assert.match(note, /dsh plugin --profile web add/)
  assert.match(note, /cp -r "\/.*plugin" "\$DSH_HOME\/dsh-go\/plugins\/dshgo-backup"/)
  assert.match(note, /重启引擎/)
  // restore only reads the private dir, so the note must say how to get there
  assert.match(note, /import <归档名>/)
  assert.match(note, /恢复只读私有目录/)
  // the plugin is used on other people's machines: the note must name the real
  // DSH_HOME instead of the author's /root/.dsh
  assert.ok(note.includes(`$DSH_HOME 当前是 ${SRC}`), 'note names the actual DSH_HOME')
  assert.equal(note.includes('/root/.dsh'), false, 'no hardcoded home directory')
  // no-terminal route: the published tgz is named in the note
  assert.match(note, /从本地导入/)
  assert.match(note, /song860-dshgo-backup-\d+\.\d+\.\d+\.tgz/)
})

test('a new publish removes the previous tarball but never an unrecorded file', () => {
  const shared = process.env.DSHGO_PERSISTENT_DIR
  cli(['export'], SRC)
  const metaPath = join(shared, 'plugin.json')
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  const oldName = 'dshgo-backup-0.0.1.tgz'
  writeFileSync(join(shared, oldName), 'old')
  writeFileSync(join(shared, 'user-kept.tgz'), 'keep')
  writeFileSync(metaPath, JSON.stringify({ ...meta, tarball: { ...meta.tarball, name: oldName } }, null, 2))

  const res = cli(['export'], SRC)
  assert.equal(existsSync(join(shared, oldName)), false, 'recorded previous tarball removed')
  assert.ok(existsSync(join(shared, 'user-kept.tgz')), 'unrecorded file untouched')
  assert.ok(existsSync(join(shared, res.result.pluginBundle.tarball.name)), 'current tarball exists')
})

test('plugin package is published even when the CLI runs from a runtime copy', () => {
  // the panel launches runtime/<version>/bin/dshgo-backup.mjs, which carries only
  // bin/ + lib/core/ — the plugin source has to be found in the profile instead
  const runtime = runtimeCopy()

  const home = join(ROOT, 'panel-home')
  const installed = join(home, 'dsh-go', 'plugins', 'dshgo-backup')
  mkdirSync(installed, { recursive: true })
  cpSync(join(SOURCE_PLUGIN, 'lib'), join(installed, 'lib'), { recursive: true })
  cpSync(join(SOURCE_PLUGIN, 'bin'), join(installed, 'bin'), { recursive: true })
  copyFileSync(join(SOURCE_PLUGIN, 'package.json'), join(installed, 'package.json'))
  copyFileSync(join(SOURCE_PLUGIN, 'cordis.patch.yml'), join(installed, 'cordis.patch.yml'))
  copyFileSync(join(SOURCE_PLUGIN, 'README.md'), join(installed, 'README.md'))
  writeSession(home, { id: 'session-runtime', cwd: CWD, events: events(2, 'r') })

  const out = execFileSync(process.execPath, [join(runtime, 'bin', 'dshgo-backup.mjs'), 'export', '--dsh-home', home, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  const res = JSON.parse(out)
  assert.equal(res.result.pluginBundle.path, join(process.env.DSHGO_PERSISTENT_DIR, 'plugin'))
  // lib/index.js can only come from the installed plugin, not from the runtime copy
  assert.ok(existsSync(join(res.result.pluginBundle.path, 'lib', 'index.js')))
})

test('a missing plugin source leaves the published bundle untouched', () => {
  const dir = join(process.env.DSHGO_PERSISTENT_DIR, 'plugin')
  assert.ok(existsSync(join(dir, 'package.json')), 'publish did not run yet')
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  // runtime copy + a home without dsh-go/plugins: no plugin source to publish from
  const bare = join(ROOT, 'bare-home')
  mkdirSync(join(bare, 'sessions'), { recursive: true })
  writeSession(bare, { id: 'session-bare', cwd: CWD, events: events(1, 'z') })
  const out = execFileSync(process.execPath, [join(runtimeCopy(), 'bin', 'dshgo-backup.mjs'), 'export', '--dsh-home', bare, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  const res = JSON.parse(out)
  assert.equal(res.result.pluginBundle, null)
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), before, 'existing bundle must survive')
})

test('a link-installed plugin is found through the profile', () => {
  // the real install is a link: profiles/<profile>/package.json + a node_modules
  // symlink to the source dir, with nothing under dsh-go/plugins/<name>
  const home = join(ROOT, 'profile-home')
  const src = fakePluginSource(join(ROOT, 'profile-plugin-src'), '1.2.3')
  writeProfile(home, PLUGIN_NAME, { source: src })
  writeSession(home, { id: 'session-profile', cwd: CWD, events: events(2, 'p') })

  const out = execFileSync(process.execPath, [join(runtimeCopy(), 'bin', 'dshgo-backup.mjs'), 'export', '--dsh-home', home, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  const res = JSON.parse(out)
  assert.equal(res.result.warnings.some((warning) => warning.includes('插件包未能发布')), false, 'profile link install was not found')
  const dir = join(process.env.DSHGO_PERSISTENT_DIR, 'plugin')
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '1.2.3')
  assert.ok(existsSync(join(dir, 'lib', 'index.js')), 'published copy lost lib/index.js')
})

test('a link: dependency resolves even when node_modules is gone', () => {
  // pnpm can leave the symlink missing (or point at a deleted dir); the
  // dependency spec is still enough to find the source
  const home = join(ROOT, 'profile-deps-home')
  const src = fakePluginSource(join(ROOT, 'profile-deps-src'), '2.0.0')
  writeProfile(home, PLUGIN_NAME, { source: src, symlink: false })
  writeSession(home, { id: 'session-deps', cwd: CWD, events: events(2, 'd') })

  const out = execFileSync(process.execPath, [join(runtimeCopy(), 'bin', 'dshgo-backup.mjs'), 'export', '--dsh-home', home, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  const res = JSON.parse(out)
  assert.equal(res.result.warnings.some((warning) => warning.includes('插件包未能发布')), false, 'link: dependency was not followed')
  const dir = join(process.env.DSHGO_PERSISTENT_DIR, 'plugin')
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '2.0.0')
})

test('the published bundle sha256 comes from the private copy', () => {
  const res = cli(['export'], SRC)
  const bundle = res.result.pluginBundle
  assert.ok(bundle, 'pluginBundle missing')
  assert.match(bundle.sha256, /^[0-9a-f]{64}$/)
  const privateDir = join(SRC, 'dsh-go-backup', 'plugin')
  const meta = JSON.parse(readFileSync(join(SRC, 'dsh-go-backup', 'plugin.json'), 'utf8'))
  assert.equal(meta.sha256, bundle.sha256, 'report and private metadata disagree')
  assert.deepEqual(walkFiles(privateDir).sort(), meta.files.map((file) => file.path).sort(), 'metadata does not cover the private copy')
  for (const file of meta.files) {
    const sha = createHash('sha256').update(readFileSync(join(privateDir, file.path))).digest('hex')
    assert.equal(sha, file.sha256, `digest mismatch for ${file.path}`)
  }

  // the shared sidecar is advisory: tampering with it (and with the shared copy)
  // must not change what the next publish reports, because the private copy is
  // rebuilt from the profile source, never read back from shared storage
  writeFileSync(join(process.env.DSHGO_PERSISTENT_DIR, 'plugin.json'), JSON.stringify({ sha256: '0'.repeat(64) }))
  writeFileSync(join(bundle.path, 'package.json'), '{"name":"tampered","version":"0.0.0"}')
  const again = cli(['export'], SRC)
  assert.equal(again.result.pluginBundle.sha256, bundle.sha256)
  assert.equal(JSON.parse(readFileSync(join(bundle.path, 'package.json'), 'utf8')).name, PLUGIN_NAME)
})

test('archive survives losing the private dir (app reinstall)', () => {
  const exported = cli(['export'], SRC).result
  const name = exported.name
  const persistent = join(process.env.DSHGO_PERSISTENT_DIR, 'backups', name)
  assert.ok(existsSync(persistent))

  // simulate "uninstall": the whole private dir is gone
  rmSync(join(SRC, 'dsh-go-backup'), { recursive: true, force: true })

  const fresh = join(ROOT, 'fresh')
  mkdirSync(join(fresh, 'sessions'), { recursive: true })
  const listed = cli(['list'], fresh)
  assert.ok(listed.result.archives.some((entry) => entry.file === name), 'reinstall cannot see the archive')

  // shared storage is not a trusted restore source any more: it must be imported
  const refused = cliFail(['restore', name, '--force'], fresh)
  assert.ok(refused !== null, 'restore must not read the shared copy directly')
  assert.match(refused.error, /import/)
  const imported = cli(['import', name], fresh)
  assert.equal(imported.result.imported, true)

  const restored = cli(['restore', name, '--force'], fresh)
  assert.equal(restored.ok, true)
  assert.ok(restored.result.report.sessions.length > 0)
})

test('--no-mirror keeps the archive private only', () => {
  const pluginDir = join(process.env.DSHGO_PERSISTENT_DIR, 'plugin')
  rmSync(pluginDir, { recursive: true, force: true })
  const res = cli(['export', '--no-mirror'], SRC)
  assert.equal(res.result.persistentPath, null)
  assert.equal(res.result.pluginBundle, null, '--no-mirror must not publish the plugin')
  assert.equal(existsSync(pluginDir), false)
  assert.ok(existsSync(res.result.archive))
})

await testAsync('the published plugin copy is importable (reinstall-ready)', async () => {
  const res = cli(['export'], SRC)
  assert.ok(res.result.pluginBundle)
  const mod = await import(pathToFileURL(join(res.result.pluginBundle.path, 'lib', 'index.js')).href)
  assert.equal(mod.name, '@song860/dshgo-backup')
  assert.equal(typeof mod.apply, 'function')
})

test('sync from the published CLI copy does not copy onto itself', () => {
  cli(['export'], SRC)
  const cliPath = join(process.env.DSHGO_PERSISTENT_DIR, 'cli', 'bin', 'dshgo-backup.mjs')
  assert.ok(existsSync(cliPath), 'portable CLI missing')
  const out = execFileSync(process.execPath, [cliPath, 'sync', '--dsh-home', SRC, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  const res = JSON.parse(out)
  assert.equal(res.ok, true)
  assert.equal(res.result.cli, join(process.env.DSHGO_PERSISTENT_DIR, 'cli'))
  assert.match(readFileSync(join(process.env.DSHGO_PERSISTENT_DIR, 'cli', '恢复说明.txt'), 'utf8'), /dsh plugin --profile web add/)
})

// --- regressions from the independent review ---

function countSessions(home) {
  const root = join(home, 'sessions')
  if (!existsSync(root)) return 0
  let count = 0
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    for (const session of readdirSync(join(root, project.name), { withFileTypes: true })) {
      if (session.isDirectory()) count++
    }
  }
  return count
}

function freshHome(name) {
  const home = join(ROOT, name)
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'AGENTS.md'), '# agents\n')
  writeSession(home, { id: `session-${name}`, cwd: CWD, events: events(2, name) })
  return home
}

function privateArchives(home) {
  return join(home, 'dsh-go-backup', 'archives')
}

/** Put a (possibly hostile) archive where restore will look for it. */
function placeInPrivate(home, sourceTar, name) {
  mkdirSync(privateArchives(home), { recursive: true })
  copyFileSync(sourceTar, join(privateArchives(home), name))
  return name
}

let repackCount = 0

/**
 * Rebuild a healthy archive with extra members: only the member set differs, so
 * a rejection is about the shape check and not about a broken manifest.
 */
function repackArchive(sourceArchive, mutate) {
  const dir = join(ROOT, `repack-${++repackCount}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  execFileSync('tar', ['-xf', sourceArchive, '-C', dir])
  mutate(dir)
  const path = join(ROOT, `repacked-${repackCount}.tar`)
  execFileSync('tar', ['-cf', path, '-C', dir, ...readdirSync(dir)])
  return path
}

test('sync never overwrites a shared archive it cannot verify', () => {
  const home = freshHome('synchome')
  const exp = cli(['export', '--settings', 'none'], home)
  const shared = exp.result.persistentPath
  assert.ok(shared && existsSync(shared), 'archive mirrored')
  const name = exp.result.name
  const privatePath = join(home, 'dsh-go-backup', 'archives', name)
  cpSync(shared, privatePath)
  cpSync(shared.replace(/\.tar$/, '.json'), privatePath.replace(/\.tar$/, '.json'))
  writeFileSync(privatePath, Buffer.concat([readFileSync(privatePath), Buffer.from('junk')]))
  const indexFile = join(home, 'dsh-go-backup', 'archives', 'index.json')
  const index = JSON.parse(readFileSync(indexFile, 'utf8'))
  for (const entry of index.archives) entry.sha256 = null
  writeFileSync(indexFile, JSON.stringify(index, null, 2))
  const before = readFileSync(shared)
  const sync = cli(['sync'], home)
  assert.deepEqual(readFileSync(shared), before, 'shared copy untouched')
  assert.ok(sync.result.skipped.some((item) => item.file === name), 'reported as skipped')
})

test('single-session archives survive an index rebuild', () => {
  const home = freshHome('rebuildhome')
  const exp = cli(['export-session', 'session-rebuildhome', '--no-mirror'], home)
  assert.equal(exp.result.persistentPath, null)
  rmSync(join(home, 'dsh-go-backup', 'archives', 'index.json'))
  const list = cli(['list', '--rebuild'], home)
  assert.ok(list.result.archives.some((item) => item.file.includes('-session.tar')), 'session archive listed after rebuild')
})

test('single-session manifest counts its file in totals', () => {
  const home = freshHome('totalshome')
  const exp = cli(['export-session', 'session-totalshome', '--no-mirror'], home)
  const sidecar = JSON.parse(readFileSync(exp.result.archive.replace(/\.tar$/, '.json'), 'utf8'))
  assert.equal(sidecar.totals.files, 1)
  assert.ok(sidecar.totals.bytes > 0)
})

test('failed settings make the restore partial instead of done', () => {
  const home = freshHome('sethome')
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{ broken')
  const exp = cli(['export', '--settings', 'ui', '--no-mirror'], home)
  const rest = cli(['restore', exp.result.name, '--settings', 'ui'], home)
  assert.equal(rest.result.summary.failed, 1)
  assert.ok(rest.result.report.warnings.some((warning) => warning.includes('设置')))
  const status = cli(['status'], home)
  assert.equal(status.result.status.state, 'partial')
})

test('--settings-only restores settings and leaves sessions alone', () => {
  const home = freshHome('settingsonly')
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"old"}')
  const exp = cli(['export', '--settings', 'ui', '--no-mirror'], home)
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"new"}')
  const before = countSessions(home)
  const res = cli(['restore', exp.result.name, '--settings-only', '--settings', 'ui'], home)
  assert.equal(res.result.settingsOnly, true)
  assert.equal(res.result.report.sessions.length, 0)
  assert.equal(res.result.summary.restored, 1)
  assert.equal(JSON.parse(readFileSync(join(home, 'dsh-go', 'ui.json'), 'utf8')).theme, 'old')
  assert.equal(countSessions(home), before)
})

test('latestStatus picks by startedAt, not directory name', () => {
  const layout = backupLayout(join(ROOT, 'joborder'))
  const older = join(layout.jobs, '20261208-120000-restore-zzzz')
  const newer = join(layout.jobs, '20261208-120000-restore-aaaa')
  mkdirSync(older, { recursive: true })
  mkdirSync(newer, { recursive: true })
  writeFileSync(join(older, 'status.json'), JSON.stringify({ id: 'older', startedAt: '2026-12-08T04:00:00.000Z', state: 'done' }))
  writeFileSync(join(newer, 'status.json'), JSON.stringify({ id: 'newer', startedAt: '2026-12-08T04:00:01.000Z', state: 'running' }))
  assert.equal(latestStatus(layout).id, 'newer')
})

test('rollback lets the same archive be restored again', () => {
  const home = freshHome('rollhome')
  const exp = cli(['export', '--no-mirror'], home)
  const first = cli(['restore', exp.result.name], home)
  const rb = cli(['rollback', first.result.report.restoreId], home)
  assert.ok(rb.result.forgotten >= 1)
  const again = cli(['restore', exp.result.name], home)
  assert.equal(again.ok, true)
})

// --- phase B: archive hardening and import ---

test('an archive carrying a file the manifest never lists is rejected', () => {
  const home = freshHome('extramember')
  const exp = cli(['export', '--settings', 'none', '--no-mirror'], home)
  const evil = repackArchive(exp.result.archive, (dir) => {
    // inside a whitelisted prefix, so only the exact-set check can catch it
    mkdirSync(join(dir, 'settings'), { recursive: true })
    writeFileSync(join(dir, 'settings', 'smuggled.json'), '{"token":"x"}')
  })
  const name = placeInPrivate(home, evil, 'dshgo-backup-20261210-111111.tar')
  const before = countSessions(home)
  const res = cliFail(['restore', name, '--force'], home)
  assert.ok(res !== null, 'an unlisted member must be refused')
  assert.equal(res.exitCode, 3)
  assert.match(res.error, /清单未登记/)
  assert.equal(countSessions(home), before, 'nothing may be written')
})

test('an archive carrying a symlink member is rejected', () => {
  const home = freshHome('symlinkmember')
  const exp = cli(['export', '--settings', 'none', '--no-mirror'], home)
  const evil = repackArchive(exp.result.archive, (dir) => {
    mkdirSync(join(dir, 'settings'), { recursive: true })
    symlinkSync('/etc/passwd', join(dir, 'settings', 'passwd.json'))
  })
  const name = placeInPrivate(home, evil, 'dshgo-backup-20261210-121212.tar')
  const before = countSessions(home)
  const res = cliFail(['restore', name, '--force'], home)
  assert.ok(res !== null, 'a symlink member must be refused')
  assert.equal(res.exitCode, 3)
  assert.match(res.error, /条目类型/)
  assert.equal(countSessions(home), before, 'nothing may be written')
})

test('the entry limit is checked before anything is extracted', () => {
  const manifest = { formatVersion: 1, files: [{ path: 'settings/a.json' }, { path: 'settings/b.json' }] }
  const entries = [
    { name: 'manifest.json', type: '-', directory: false },
    { name: 'settings', type: 'd', directory: true },
    { name: 'settings/a.json', type: '-', directory: false },
    { name: 'settings/b.json', type: '-', directory: false },
  ]
  assert.throws(() => verifyArchiveShape(entries, manifest, { maxEntries: 2 }), /条目过多/)
  assert.doesNotThrow(() => verifyArchiveShape(entries, manifest, { maxEntries: MAX_ENTRIES }))
  // a member that is not in the manifest fails even when the count is fine
  assert.throws(
    () => verifyArchiveShape([...entries, { name: 'settings/c.json', type: '-', directory: false }], manifest),
    /清单未登记/,
  )
  // a manifest entry with no member must fail too, otherwise restore reads a gap
  assert.throws(
    () => verifyArchiveShape(entries.slice(0, 3), manifest),
    /缺少清单登记/,
  )
})

test('the archive whitelist is version aware and defined once', () => {
  assert.deepEqual(ALLOWED_PREFIXES, prefixesForVersion(FORMAT_VERSION), 'the writer list must be the current version\'s list')
  assert.deepEqual(ARCHIVE_ROOTS, ALLOWED_PREFIXES.map((prefix) => prefix.slice(0, -1)))
  assert.equal(FORMAT_VERSION, 2)
  // v1 archives predate workspace/; a v2 archive may carry it
  assert.deepEqual(rootsForVersion(1), ['sessions', 'settings', 'plugins'])
  assert.deepEqual(rootsForVersion(2), ['sessions', 'settings', 'workspace', 'plugins'])
  assert.throws(() => rootsForVersion(3), /不支持/)

  const v1Entries = [
    { name: 'manifest.json', type: '-', directory: false },
    ...rootsForVersion(1).map((root) => ({ name: root, type: 'd', directory: true })),
  ]
  const accepted = verifyArchiveShape(v1Entries, { formatVersion: 1, files: [] })
  assert.deepEqual([...accepted.roots].sort(), [...rootsForVersion(1)].sort())
  assert.throws(() => verifyArchiveShape([...v1Entries, { name: 'workspace', type: 'd', directory: true }], { formatVersion: 1, files: [] }), /白名单/)
  assert.equal(isAllowedPath('workspace/w1/file.txt', 1), false)
  assert.equal(isAllowedPath('workspace/w1/file.txt', 2), true)

  const v2Entries = [
    { name: 'manifest.json', type: '-', directory: false },
    ...rootsForVersion(2).map((root) => ({ name: root, type: 'd', directory: true })),
    { name: 'workspace/w1', type: 'd', directory: true },
    { name: 'workspace/w1/a.txt', type: '-', directory: false },
  ]
  const acceptedV2 = verifyArchiveShape(v2Entries, { formatVersion: 2, files: [{ path: 'workspace/w1/a.txt' }] })
  assert.ok(acceptedV2.roots.includes('workspace'))

  // the export list is derived from the same roots: only existing dirs are passed to tar
  const staging = join(ROOT, 'whitelist-staging')
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(join(staging, 'sessions'), { recursive: true })
  mkdirSync(join(staging, 'workspace'), { recursive: true })
  assert.deepEqual(archiveRootsFor(staging), ['manifest.json', 'sessions', 'workspace'])
})

test('the sidecar is a summary, not a second copy of the manifest', () => {
  const home = freshHome('sidecarhome')
  const exp = cli(['export', '--settings', 'none', '--no-mirror'], home)
  const sidecar = JSON.parse(readFileSync(exp.result.archive.replace(/\.tar$/, '.json'), 'utf8'))
  assert.equal(sidecar.manifest, undefined, 'the full manifest must not be duplicated')
  assert.match(sidecar.sha256, /^[0-9a-f]{64}$/)
  assert.equal(sidecar.sessions.length, exp.result.sessions)
  assert.equal(typeof sidecar.createdAt, 'string')
  assert.equal(sidecar.totals.files, exp.result.sessions)
  // the index is rebuilt from the summary as well
  rmSync(join(privateArchives(home), 'index.json'), { force: true })
  const rebuilt = rebuildIndex(backupLayout(home))
  assert.equal(rebuilt.archives.length, 1)
  assert.equal(rebuilt.archives[0].sessions, exp.result.sessions)
  assert.equal(rebuilt.archives[0].createdAt, sidecar.createdAt)
})

test('old full-manifest sidecars stay readable', () => {
  const old = {
    format: 'dsh-go-backup',
    formatVersion: 1,
    sha256: 'a'.repeat(64),
    manifest: { createdAt: '2026-12-01T00:00:00.000Z', sessions: [{ originalId: 's1' }], settings: [{ key: 'ui' }] },
  }
  const fresh = {
    format: 'dsh-go-backup',
    formatVersion: 1,
    sha256: 'b'.repeat(64),
    createdAt: '2026-12-02T00:00:00.000Z',
    sessions: [{ originalId: 's2' }],
    settings: [{ key: 'agents' }],
  }
  assert.equal(sidecarSummary(old).sessions[0].originalId, 's1')
  assert.equal(sidecarSummary(fresh).sessions[0].originalId, 's2')
  assert.equal(sidecarSummary(null), null)
  assert.equal(sidecarSummary({ sha256: 'c' }), null)
})

test('200 summary sidecars scan inside the 3 s view budget', () => {
  const dir = join(ROOT, 'many-sidecars')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const sessions = Array.from({ length: 50 }, (_, i) => ({
    originalId: `session-${i}`,
    projectKey: '--tmp--',
    cwd: '/tmp',
    createdAt: 1796000000000 + i,
    title: `对话 ${i}`,
    file: `sessions/--tmp--/~0073${i}/session.v4.jsonl.zstd`,
    bytes: 4096,
    sha256: 'd'.repeat(64),
  }))
  for (let i = 0; i < 200; i++) {
    const day = String(1 + (i % 28)).padStart(2, '0')
    const suffix = i < 28 ? '' : `-${i}`
    const name = `dshgo-backup-202612${day}-120000${suffix}.tar`
    writeFileSync(join(dir, name), Buffer.alloc(1024))
    writeFileSync(join(dir, name.replace(/\.tar$/, '.json')), JSON.stringify({
      format: 'dsh-go-backup',
      formatVersion: 1,
      sha256: 'e'.repeat(64),
      createdAt: `2026-12-${day}T04:00:00.000Z`,
      sessions,
      settings: [{ key: 'ui', target: 'dsh-go/ui.json' }],
      totals: { files: 51, bytes: 204800 },
    }))
  }
  const started = process.hrtime.bigint()
  const out = scanArchiveDir(dir)
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  assert.equal(out.length, 200)
  assert.equal(out[0].sessions, 50, 'sessions must come from the summary')
  assert.ok(ms < 3000, `scanning took ${ms.toFixed(0)} ms, over the 3 s view budget`)
})

test('import copies a shared archive into the private dir and reports its sha256', () => {
  const home = freshHome('importhome')
  const exp = cli(['export', '--settings', 'none'], home)
  const name = exp.result.name
  const shared = join(process.env.DSHGO_PERSISTENT_DIR, 'backups', name)
  assert.ok(existsSync(shared), 'archive must be mirrored first')
  assert.equal(existsSync(join(privateArchives(home), name)), false, 'mirroring drops the private copy')

  const res = cli(['import', name], home)
  assert.equal(res.ok, true)
  assert.equal(res.result.imported, true)
  assert.equal(res.result.name, name)
  assert.match(res.result.sha256, /^[0-9a-f]{64}$/)
  const priv = join(privateArchives(home), name)
  assert.ok(existsSync(priv))
  assert.equal(res.result.sha256, createHash('sha256').update(readFileSync(priv)).digest('hex'))
  // the sidecar is rewritten from the archive we just hashed, never copied
  const sidecar = JSON.parse(readFileSync(priv.replace(/\.tar$/, '.json'), 'utf8'))
  assert.equal(sidecar.sha256, res.result.sha256)
  assert.equal(sidecar.manifest, undefined)
  assert.equal(sidecar.sessions.length, exp.result.sessions)
})

test('an imported archive is listed even without a shared copy', () => {
  const home = freshHome('importlist')
  const exp = cli(['export', '--settings', 'none', '--no-mirror'], home)
  const name = exp.result.name
  const downloads = join(ROOT, 'downloads')
  rmSync(downloads, { recursive: true, force: true })
  mkdirSync(downloads, { recursive: true })
  copyFileSync(exp.result.archive, join(downloads, name))
  rmSync(join(privateArchives(home), name))
  rmSync(join(privateArchives(home), name.replace(/\.tar$/, '.json')))

  const res = cli(['import', join(downloads, name)], home)
  assert.equal(res.result.imported, true)
  const listed = cli(['list'], home).result.archives
  const entry = listed.find((item) => item.file === name)
  assert.ok(entry, 'the imported archive must be listed')
  assert.equal(entry.location, 'private')
  assert.equal(entry.sessions, exp.result.sessions)
})

test('import refuses to overwrite a private copy unless --force', () => {
  const home = freshHome('importforce')
  const exp = cli(['export', '--settings', 'none'], home)
  const name = exp.result.name
  cli(['import', name], home)
  const first = readFileSync(join(privateArchives(home), name))
  const refused = cliFail(['import', name], home)
  assert.ok(refused !== null, 'a second import must be refused')
  assert.match(refused.error, /已存在|同名/)
  assert.deepEqual(readFileSync(join(privateArchives(home), name)), first, 'existing copy untouched')
  const forced = cli(['import', name, '--force'], home)
  assert.equal(forced.result.imported, true)
})

test('a rejected import leaves no partial file behind', () => {
  const home = freshHome('importbroken')
  const exp = cli(['export', '--settings', 'none', '--no-mirror'], home)
  const evil = repackArchive(exp.result.archive, (dir) => {
    mkdirSync(join(dir, 'settings'), { recursive: true })
    writeFileSync(join(dir, 'settings', 'smuggled.json'), '{}')
  })
  const name = 'dshgo-backup-20261210-131313.tar'
  mkdirSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups'), { recursive: true })
  copyFileSync(evil, join(process.env.DSHGO_PERSISTENT_DIR, 'backups', name))
  const res = cliFail(['import', name], home)
  assert.ok(res !== null, 'a malformed archive must not be imported')
  assert.match(res.error, /清单未登记/)
  const leftovers = readdirSync(privateArchives(home)).filter((entry) => entry.includes('.part'))
  assert.deepEqual(leftovers, [], 'a failed import must clean up its .part files')
  assert.equal(existsSync(join(privateArchives(home), name)), false)
})

test('import rejects a file this plugin did not produce', () => {
  const home = freshHome('importname')
  const stray = join(ROOT, 'random.tar')
  writeFileSync(stray, 'not an archive')
  const res = cliFail(['import', stray], home)
  assert.ok(res !== null)
  assert.match(res.error, /备份名/)
})

test('restore refuses shared-storage archives until they are imported', () => {
  const home = freshHome('sharedrefuse')
  const exp = cli(['export', '--settings', 'none'], home)
  const name = exp.result.name
  const shared = join(process.env.DSHGO_PERSISTENT_DIR, 'backups', name)
  assert.ok(existsSync(shared))
  const byPath = cliFail(['restore', shared], home)
  assert.ok(byPath !== null, 'a shared path must be refused')
  assert.equal(byPath.exitCode, 3)
  assert.match(byPath.error, /import/)
  const byName = cliFail(['restore', name], home)
  assert.ok(byName !== null, 'a name that only exists on shared storage must be refused')
  assert.match(byName.error, /import/)
  assert.equal(existsSync(join(privateArchives(home), name)), false, 'a refused restore must not import')
})

test('restore --recover-shared imports first and then restores', () => {
  const home = freshHome('recovershared')
  const exp = cli(['export', '--settings', 'none'], home)
  const name = exp.result.name
  const res = cli(['restore', name, '--recover-shared'], home)
  assert.equal(res.ok, true)
  assert.ok(res.result.report.sessions.length > 0)
  assert.ok(existsSync(join(privateArchives(home), name)), 'the archive must now be private')
  assert.ok(res.result.report.warnings.some((warning) => warning.includes('共享存储')))
})

test('a private archive is preferred when both stores have the same name', () => {
  const home = freshHome('bothstores')
  const exp = cli(['export', '--settings', 'none'], home)
  const name = exp.result.name
  cli(['import', name], home)
  const res = cli(['restore', name, '--force'], home)
  assert.equal(res.ok, true)
  assert.equal(res.result.report.archive, join(privateArchives(home), name))
  assert.equal(res.result.report.warnings.some((warning) => warning.includes('共享存储')), false)
})

test('--recover-shared refuses a stale private copy of a different archive', () => {
  const home = freshHome('staleprivate')
  const exp = cli(['export', '--settings', 'none'], home)
  const name = exp.result.name
  cli(['import', name], home)
  // replace the private copy with a different (still valid) export of the same name
  writeFileSync(join(privateArchives(home), name), Buffer.from('junk'))
  const res = cliFail(['restore', name, '--recover-shared'], home)
  assert.ok(res !== null, 'a mismatched private copy must not be silently used')
  assert.match(res.error, /import --force|不一致/)
})

// --- phase C: archive format v2 ---

/**
 * A manifest with one workspace and one plugin, in the shape 0.1.19+ writes.
 * Objects in memory; serializeManifest turns `files` into compact tuples.
 */
function v2Manifest() {
  const manifest = createManifest({
    dshVersion: '0.2.2-rc.1',
    nodeVersion: '24.22.1',
    compression: 'zstd',
    createdBy: { plugin: 'test', version: '0.1.18' },
  })
  manifest.workspaces = [{
    key: 'w1',
    originalPath: '/root/workspace',
    title: 'workspace',
    files: 1,
    bytes: 5,
    skipped: [{ path: 'w1/.env', reason: 'excludedSensitive' }],
  }]
  manifest.plugins = [{
    name: '@song860/demo',
    safeName: 'song860-demo',
    version: '1.0.0',
    engines: { dsh: '>=0.2.1-rc.2 <0.3.0-0' },
    source: 'link:/root/workspace/demo',
  }]
  manifest.files = [
    { path: 'workspace/w1/run.sh', bytes: 5, sha256: 'a'.repeat(64), x: true },
    { path: 'plugins/song860-demo/package.json', bytes: 5, sha256: 'b'.repeat(64) },
  ]
  finalizeManifest(manifest)
  return manifest
}

test('v2 manifests accept workspaces, plugins and the exec marker', () => {
  const manifest = v2Manifest()
  assert.equal(manifest.formatVersion, 2)
  assert.doesNotThrow(() => assertManifest(manifest))
  // compact tuples on the wire, objects in memory
  const encoded = JSON.parse(serializeManifest(manifest))
  assert.ok(Array.isArray(encoded.files[0]), 'files are written as tuples')
  assert.deepEqual(encoded.files[0], ['workspace/w1/run.sh', 5, 'a'.repeat(64), true])
  assert.deepEqual(encoded.files[1], ['plugins/song860-demo/package.json', 5, 'b'.repeat(64)])
  const decoded = assertManifest(encoded)
  assert.deepEqual(decoded.files.map((entry) => entry.path), ['workspace/w1/run.sh', 'plugins/song860-demo/package.json'])
  assert.equal(decoded.files[0].x, true, 'exec marker survives the round trip')
  assert.equal(decoded.files[1].x, undefined, 'no marker means no exec bit')
  assert.equal(decoded.totals.files, 2)
  assert.equal(decoded.totals.bytes, 10)
  // runs twice: the second pass must not re-decode or choke on objects
  assert.doesNotThrow(() => assertManifest(decoded))
})

test('object-form files (v1) are still normalised, not rejected', () => {
  const manifest = v2Manifest()
  manifest.formatVersion = 1
  delete manifest.workspaces
  delete manifest.plugins
  manifest.contains = { sessions: 0, attachments: 0, settings: [], plugins: false, credentials: false }
  manifest.files = [{ path: 'settings/AGENTS.md', bytes: 2, sha256: 'c'.repeat(64) }]
  const normalized = assertManifest(manifest)
  assert.equal(normalized.files[0].path, 'settings/AGENTS.md')
  assert.equal(normalized.files[0].x, undefined)
})

test('v2 manifest rejects malformed workspace and plugin metadata', () => {
  const cases = [
    ['workspaces is not an array', (m) => { m.workspaces = {} }, /workspaces/],
    ['workspaces is missing', (m) => { delete m.workspaces }, /workspaces/],
    ['duplicate workspace key', (m) => { m.workspaces.push({ ...m.workspaces[0] }) }, /key 重复/],
    ['workspace key is not a safe segment', (m) => { m.workspaces[0].key = '../w1' }, /key 非法/],
    ['workspace without originalPath', (m) => { delete m.workspaces[0].originalPath }, /originalPath/],
    ['workspace file count is not an integer', (m) => { m.workspaces[0].files = '1' }, /文件数非法/],
    ['workspace bytes are negative', (m) => { m.workspaces[0].bytes = -1 }, /字节数非法/],
    ['workspace file outside a declared key', (m) => {
      m.files.push({ path: 'workspace/w2/a.txt', bytes: 1, sha256: 'c'.repeat(64) })
    }, /不属于/],
    ['workspace file directly under the root', (m) => {
      m.files.push({ path: 'workspace/w1', bytes: 1, sha256: 'c'.repeat(64) })
    }, /路径非法/],
    ['plugins is not an array', (m) => { m.plugins = {} }, /plugins/],
    ['plugins is missing', (m) => { delete m.plugins }, /plugins/],
    ['plugin without a name', (m) => { delete m.plugins[0].name }, /缺少 name|name/],
    ['duplicate plugin name', (m) => { m.plugins.push({ ...m.plugins[0], safeName: 'other' }) }, /插件重复/],
    ['plugin safeName escapes the package dir', (m) => { m.plugins[0].safeName = '../evil' }, /safeName/],
    ['duplicate plugin safeName', (m) => { m.plugins.push({ ...m.plugins[0], name: '@song860/other' }) }, /safeName 重复/],
    ['plugin file outside a declared package', (m) => {
      m.files.push({ path: 'plugins/unknown/package.json', bytes: 1, sha256: 'c'.repeat(64) })
    }, /不属于/],
    ['plugin file directly under the root', (m) => {
      m.files.push({ path: 'plugins/song860-demo', bytes: 1, sha256: 'c'.repeat(64) })
    }, /路径非法/],
    ['plugin kind is unknown', (m) => { m.plugins[0].kind = 'zip' }, /kind/],
    ['plugin restorable is not a boolean', (m) => { m.plugins[0].restorable = 'yes' }, /restorable/],
    ['plugin problem is not a string', (m) => { m.plugins[0].problem = 1 }, /problem/],
    ['plugin contributes is not an object', (m) => { m.plugins[0].contributes = [] }, /contributes/],
    ['plugin contributes id is not a string', (m) => { m.plugins[0].contributes = { panels: [1] } }, /contributes/],
    ['plugin dependencies is not a string map', (m) => { m.plugins[0].dependencies = { dep: 1 } }, /dependencies/],
    ['plugin registered profiles is not a list', (m) => { m.plugins[0].registered = { profiles: 'web' } }, /registered/],
    ['plugin sourcePath is not a string', (m) => { m.plugins[0].sourcePath = 1 }, /sourcePath/],
    ['exec marker is not a boolean', (m) => { m.files[0].x = 'yes' }, /执行位/],
    ['tuple exec marker is not a boolean', (m) => { m.files[0] = ['workspace/w1/run.sh', 5, 'a'.repeat(64), 'yes'] }, /执行位/],
    ['unknown archive version', (m) => { m.formatVersion = 3 }, /不支持的归档版本/],
  ]
  for (const [label, mutate, pattern] of cases) {
    const manifest = structuredClone(v2Manifest())
    mutate(manifest)
    assert.throws(() => assertManifest(manifest), pattern, label)
  }
})

test('v1 archives keep the narrower whitelist', () => {
  const manifest = v2Manifest()
  manifest.formatVersion = 1
  delete manifest.plugins
  manifest.files = [{ path: 'workspace/w1/run.sh', bytes: 5, sha256: 'a'.repeat(64) }]
  assert.throws(() => assertManifest(manifest), /白名单外/)
})

test('contains counts workspaces and plugins', () => {
  const manifest = v2Manifest()
  assert.equal(manifest.contains.workspaces, 1)
  assert.equal(manifest.contains.plugins, 1)
  assert.equal(typeof manifest.contains.plugins, 'number', 'plugins is a count, not a boolean')
  const empty = createManifest({ dshVersion: 'x', nodeVersion: 'y', compression: 'zstd', createdBy: { plugin: 'p', version: '1' } })
  finalizeManifest(empty)
  assert.equal(empty.contains.workspaces, 0)
  assert.equal(empty.contains.plugins, 0)
  assert.deepEqual(empty.workspaces, [])
  assert.deepEqual(empty.plugins, [])
})

test('exported manifests use compact tuples and no indentation', () => {
  const home = freshHome('tuplehome')
  const exp = cli(['export', '--settings', 'none', '--no-mirror'], home)
  const raw = execFileSync('tar', ['-xOf', exp.result.archive, 'manifest.json'], { encoding: 'utf8' })
  assert.equal(raw.includes('\n'), false, 'manifest must be written without indentation')
  const manifest = JSON.parse(raw)
  assert.equal(manifest.formatVersion, 2)
  assert.ok(manifest.files.length > 0)
  for (const entry of manifest.files) assert.equal(entry.length, 3, `expected a tuple, got ${JSON.stringify(entry)}`)
  assert.deepEqual(manifest.workspaces, [], 'no workspace exported yet')
  assert.deepEqual(manifest.plugins, [])
  assert.equal(manifest.contains.workspaces, 0)
  assert.equal(manifest.contains.plugins, 0)
  const verified = cli(['verify', exp.result.name], home)
  assert.equal(verified.result.formatVersion, 2)
})

/** Rewrite an archive manifest into the pre-0.1.18 shape (v1, object files). */
function repackAsV1(sourceArchive) {
  return repackArchive(sourceArchive, (dir) => {
    const file = join(dir, 'manifest.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.formatVersion = 1
    delete manifest.workspaces
    delete manifest.plugins
    manifest.contains = {
      sessions: manifest.sessions.length,
      attachments: 0,
      settings: manifest.settings.map((entry) => entry.target),
      plugins: false,
      credentials: false,
    }
    manifest.files = manifest.files.map((entry) => {
      const [path, bytes, sha256, x] = Array.isArray(entry) ? entry : [entry.path, entry.bytes, entry.sha256, entry.x]
      return x === true ? { path, bytes, sha256, x: true } : { path, bytes, sha256 }
    })
    writeFileSync(file, JSON.stringify(manifest, null, 2))
  })
}

test('a v1 archive from the previous format still verifies and restores', () => {
  const home = freshHome('v1compat')
  const exp = cli(['export', '--settings', 'none', '--no-mirror'], home)
  const v1 = repackAsV1(exp.result.archive)
  const verified = cli(['verify', v1], home)
  assert.equal(verified.ok, true)
  assert.equal(verified.result.formatVersion, 1)
  assert.equal(verified.result.sessions, 1)
  const name = placeInPrivate(home, v1, 'dshgo-backup-20261210-151515.tar')
  const restored = cli(['restore', name], home)
  assert.equal(restored.ok, true)
  assert.equal(restored.result.report.sessions.length, 1)
})

test('the v2 limits match the documented budget', () => {
  assert.equal(MAX_ENTRIES, 400000)
  assert.equal(MAX_MANIFEST_BYTES, 64 * 1024 * 1024)
  assert.equal(MAX_BUFFER, 128 * 1024 * 1024)
})

// --- phase D: workspace export ---

/** A workspace with every kind of entry the exporter has to classify. */
function makeWorkspace(name, extra = null) {
  const dir = join(ROOT, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, '.git'), { recursive: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'bin'), { recursive: true })
  mkdirSync(join(dir, 'empty-dir'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(dir, 'src', 'index.js'), 'export const answer = 42\n')
  writeFileSync(join(dir, '.hidden'), 'hidden file\n')
  writeFileSync(join(dir, 'notes.md'), 'docs: token=abcdef12345678\n')
  writeFileSync(join(dir, 'app.log'), 'noise\n')
  writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(dir, '.env'), 'SECRET=1\n')
  writeFileSync(join(dir, '.env.example'), 'SECRET=\n')
  writeFileSync(join(dir, 'bin', 'run.sh'), '#!/bin/sh\necho hi\n')
  // a leading dash and a space must survive the tar file list (--verbatim-files-from)
  writeFileSync(join(dir, '-dash name.txt'), 'dash\n')
  chmodSync(join(dir, 'bin', 'run.sh'), 0o755)
  linkSync(join(dir, 'bin', 'run.sh'), join(dir, 'bin', 'copy.sh'))
  symlinkSync('/etc/passwd', join(dir, 'passwd-link'))
  if (extra !== null) extra(dir)
  return dir
}

function workspaceHome(name, cwds) {
  const home = join(ROOT, name)
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'AGENTS.md'), '# agents\n')
  cwds.forEach((cwd, index) => writeSession(home, { id: `session-${name}-${index}`, cwd, events: events(1, name) }))
  return home
}

function tarMembers(archive) {
  return execFileSync('tar', ['-tf', archive], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .map((name) => name.replace(/\/$/, ''))
}

function tarVerbose(archive) {
  return execFileSync('tar', ['-tvf', archive], { encoding: 'utf8' }).split('\n').filter(Boolean)
}

function archiveManifest(archive) {
  return JSON.parse(execFileSync('tar', ['-xOf', archive, 'manifest.json'], { encoding: 'utf8' }))
}

test('workspace discovery merges the registry and the session cwd', () => {
  const home = join(ROOT, 'ws-discover')
  rmSync(home, { recursive: true, force: true })
  const a = makeWorkspace('ws-discover-a')
  const b = makeWorkspace('ws-discover-b')
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['id-a'], archivedSessionIds: [] },
    tables: {
      workspaces: {
        'id-a': { path: a, title: '项目 A', sessionIds: [] },
        'id-missing': { path: join(ROOT, 'ws-gone'), title: '已删除' },
      },
    },
  }))
  writeSession(home, { id: 'session-ws-a', cwd: a, events: events(1, 'a') })
  writeSession(home, { id: 'session-ws-b', cwd: b, events: events(1, 'b') })

  const found = discoverWorkspaces({ dshHome: home })
  assert.deepEqual(found.workspaces.map((item) => item.path), [a, b], 'registry first, cwd after, deduped')
  assert.equal(found.workspaces[0].title, '项目 A', 'registry title survives')
  assert.equal(found.workspaces[0].source, 'registry')
  assert.equal(found.workspaces[1].source, 'session')
  assert.ok(found.skipped.some((item) => item.path === join(ROOT, 'ws-gone')), 'a missing registry entry is reported')
})

test('workspace discovery refuses system dirs and the engine home', () => {
  const home = join(ROOT, 'ws-unsafe')
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  const safe = makeWorkspace('ws-unsafe-ok')
  const bad = ['/', '/proc', '/sys', '/dev', '/data', '/sdcard', join(home, 'sessions'), join(home, 'dsh-go')]
  const found = discoverWorkspaces({ dshHome: home, extraPaths: [...bad, safe] })
  assert.deepEqual(found.workspaces.map((item) => item.path), [safe])
  const reported = new Set(found.skipped.map((item) => item.path))
  for (const path of bad) assert.ok(reported.has(path), `${path} must be reported, not silently kept`)
})

test('an empty registry falls back to session cwd discovery', () => {
  const home = join(ROOT, 'ws-empty-registry')
  rmSync(home, { recursive: true, force: true })
  const dir = makeWorkspace('ws-empty-registry-dir')
  writeSession(home, { id: 'session-empty-reg', cwd: dir, events: events(1, 'e') })
  assert.deepEqual(discoverWorkspaces({ dshHome: home }).workspaces.map((item) => item.path), [dir])
  // a corrupt registry must not break discovery either
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), '{not json')
  assert.deepEqual(discoverWorkspaces({ dshHome: home }).workspaces.map((item) => item.path), [dir])
})

test('sensitive filename rules are narrow but keep the examples', () => {
  for (const name of ['.env', '.env.local', 'server.pem', 'tls.key', 'id_rsa', 'id_rsa.pub', 'store.p12', 'credentials.json', 'my-token.txt']) {
    assert.equal(matchesSensitiveName(name), true, `${name} must be treated as sensitive`)
  }
  for (const name of ['.env.example', '.env.sample', '.env.template', 'src/index.js', 'README.md', 'environment.md', 'keymap.json']) {
    assert.equal(matchesSensitiveName(name), false, `${name} must not be treated as sensitive`)
  }
})

test('workspace space and limit helpers stay conservative', () => {
  const need = spaceNeeds({ files: 100, bytes: 1024 * 1024 }, { mirror: true })
  assert.ok(need.staging >= 1024 * 1024, 'staging holds the payload')
  assert.ok(need.archive > 1024 * 1024, 'archive has tar and manifest overhead')
  assert.ok(need.shared >= need.archive, 'the mirror is a second copy')
  assert.equal(spaceNeeds({ files: 0, bytes: 0 }, { mirror: false }).shared, 0)
  assert.equal(spaceNeeds({ files: 0, bytes: 0 }, { mirror: true, out: true }).out, spaceNeeds({ files: 0, bytes: 0 }, { mirror: true }).archive)

  const limits = { maxFiles: 10, maxBytes: 100, allowOversize: false }
  assert.equal(checkWorkspaceLimits({ files: 10, bytes: 100, ...limits }), null)
  assert.match(checkWorkspaceLimits({ files: 11, bytes: 0, ...limits }), /--allow-oversize/)
  assert.match(checkWorkspaceLimits({ files: 0, bytes: 101, ...limits }), /--allow-oversize/)
  assert.equal(checkWorkspaceLimits({ files: 11, bytes: 101, maxFiles: 10, maxBytes: 100, allowOversize: true }), null)
  assert.equal(WORKSPACE_MAX_FILES, 200000)
  assert.equal(WORKSPACE_MAX_BYTES, 20 * 1024 * 1024 * 1024)

  // directories count as tar members too, so the entry budget is separate
  assert.equal(checkEntryBudget({ files: 5, dirs: 4, extra: 1, maxEntries: 10 }), null)
  assert.match(checkEntryBudget({ files: 5, dirs: 5, extra: 1, maxEntries: 10 }), /条目预估/)
})

test('export --with workspace packs files and records the exclusions', () => {
  const dir = makeWorkspace('ws-export')
  const home = workspaceHome('ws-export-home', [dir])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror', '--scan'], home)
  assert.equal(res.ok, true)
  assert.equal(res.result.workspaces.length, 1)
  const ws = res.result.workspaces[0]
  assert.equal(ws.key, 'w1')
  assert.equal(ws.path, dir)
  assert.equal(ws.files, 8, 'eight files survive the default rules')

  const members = tarMembers(res.result.archive)
  for (const name of [
    'workspace/w1/src/index.js',
    'workspace/w1/.git/HEAD',
    'workspace/w1/.hidden',
    'workspace/w1/empty-dir',
    'workspace/w1/bin/run.sh',
    'workspace/w1/bin/copy.sh',
    'workspace/w1/.env.example',
    'workspace/w1/notes.md',
    'workspace/w1/-dash name.txt',
  ]) assert.ok(members.includes(name), `${name} is missing`)
  assert.equal(members.some((name) => name.includes('/node_modules/')), false, 'node_modules excluded by default')
  assert.equal(members.includes('workspace/w1/.env'), false, 'sensitive file excluded by default')
  assert.equal(members.includes('workspace/w1/app.log'), false, 'logs excluded')
  assert.equal(members.includes('workspace/w1/passwd-link'), false, 'symlinks are never followed')
  assert.equal(members.some((name) => name.includes('/tmp/') && !name.startsWith('workspace/')), false, 'no absolute roots')
  assert.equal(tarVerbose(res.result.archive).some((line) => line.startsWith('h')), false, 'hardlinks are expanded')

  // with --scan a content hit warns but is still packed (filename hits alone are excluded)
  assert.ok(res.result.warnings.some((warning) => warning.includes('疑似含密钥')), 'content hit must warn')
  assert.equal(res.result.warnings.some((warning) => warning.includes('notes.md')), true, 'the warning names the file')

  const manifest = archiveManifest(res.result.archive)
  assert.equal(manifest.contains.workspaces, 1)
  assert.deepEqual(manifest.workspaces.map((entry) => entry.key), ['w1'])
  assert.equal(manifest.workspaces[0].originalPath, dir)
  assert.equal(manifest.workspaces[0].title, 'ws-export')
  assert.equal(manifest.workspaces[0].files, ws.files)
  assert.ok(manifest.workspaces[0].skipped.some((entry) => entry.path === 'node_modules' && entry.reason === 'node_modules'))
  assert.ok(manifest.workspaces[0].skipped.some((entry) => entry.path === '.env' && entry.reason === 'sensitive'))
  assert.ok(manifest.workspaces[0].skipped.some((entry) => entry.path === 'passwd-link' && entry.reason === 'symlink'))
  const script = manifest.files.find((entry) => entry[0] === 'workspace/w1/bin/run.sh')
  assert.equal(script.length, 4, 'the exec marker is recorded')
  assert.equal(script[3], true)
  const plain = manifest.files.find((entry) => entry[0] === 'workspace/w1/src/index.js')
  assert.equal(plain.length, 3)

  const verified = cli(['verify', res.result.name], home)
  assert.equal(verified.ok, true)
  assert.equal(verified.result.workspaces, 1)
  assert.deepEqual(readdirSync(join(home, 'dsh-go-backup', 'tmp')), [], 'staging must be cleaned')
})

function writeKeyFile(dir, name, bytes, offset, key = '\nkey: sk-abcdefgh12345678\n') {
  const body = Buffer.alloc(bytes, 'x')
  body.write(key, offset)
  writeFileSync(join(dir, name), body)
}

test('content audit reads small text files whole', () => {
  const dir = join(ROOT, 'ws-scan-cover')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  writeKeyFile(dir, 'tail.md', 40000, 40000 - 26)
  writeKeyFile(dir, 'mid.md', 60000, 30000)
  writeFileSync(join(dir, 'proj-key.md'), 'key: sk-proj-abcdefgh12345678\n')
  writeFileSync(join(dir, 'binary.md'), Buffer.alloc(64))

  const plan = collectWorkspaceFiles(dir, { scanSecrets: true })
  const flagged = new Set(plan.contentWarnings.map((item) => item.path))
  assert.ok(flagged.has('tail.md'), 'a key at the end of the file must warn')
  assert.ok(flagged.has('mid.md'), 'the whole file is read, so its middle must be seen')
  assert.ok(flagged.has('proj-key.md'), 'dashes inside an sk- key must not stop the match')
  assert.equal(plan.scanned, 3, 'the binary file is not counted as scanned')
  assert.equal(plan.scanSkipped.large, 0)
  assert.equal(plan.scanSkipped.files, 0)
  assert.equal(plan.scanSkipped.budget, 0)
  rmSync(dir, { recursive: true, force: true })
})

test('content audit skips text files above the configured size instead of sampling them', () => {
  const dir = join(ROOT, 'ws-scan-large')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  // a key at the very end: a sampling window would have seen this one, the cap
  // must not read any of it
  writeKeyFile(dir, 'tail-2m.md', 2 * 1024 * 1024, 2 * 1024 * 1024 - 26)

  const plan = collectWorkspaceFiles(dir, { scanSecrets: true, scanLimits: { fileBytes: 64 * 1024 } })
  assert.equal(plan.contentWarningTotal, 0, 'a file past the cap is not read at all')
  assert.equal(plan.scanned, 0)
  assert.equal(plan.scanBytes, 0)
  assert.equal(plan.scanSkipped.large, 1, 'the skipped file is counted')
  rmSync(dir, { recursive: true, force: true })
})

test('content audit stays linear on a file full of one repeated character', () => {
  const dir = join(ROOT, 'ws-scan-linear')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'long-run.md'), 'x'.repeat(2 * 1024 * 1024))
  const started = Date.now()
  const plan = collectWorkspaceFiles(dir, { scanSecrets: true, scanLimits: { fileBytes: 4 * 1024 * 1024 } })
  const ms = Date.now() - started
  assert.equal(plan.contentWarningTotal, 0, 'a long run of one letter is not a secret')
  assert.ok(ms < 5000, `scanning a 2 MiB run took ${ms} ms; the patterns must stay linear`)
  rmSync(dir, { recursive: true, force: true })
})

test('content audit is off by default and --scan turns it on', () => {
  const dir = makeWorkspace('ws-scan-default')
  const home = workspaceHome('ws-scan-default-home', [dir])
  const base = ['export', '--with', 'workspace', '--settings', 'none', '--no-mirror']
  const off = cli(base, home)
  assert.equal(off.ok, true)
  assert.equal(off.result.workspaces[0].contentScan, 'off')
  assert.equal(off.result.workspaces[0].contentScanned, 0)
  assert.equal(off.result.warnings.some((warning) => warning.includes('疑似含密钥')), false, 'no content work without --scan')
  const on = cli([...base, '--scan'], home)
  assert.equal(on.ok, true)
  assert.equal(on.result.workspaces[0].contentScan, 'on')
  assert.ok(on.result.workspaces[0].contentScanned > 0)
  assert.ok(on.result.warnings.some((warning) => warning.includes('疑似含密钥')), '--scan reports the token in notes.md')
  const both = cli([...base, '--scan', '--no-scan'], home)
  assert.equal(both.result.workspaces[0].contentScan, 'off', '--no-scan still wins for old command lines')
})

test('export reports files skipped as too large for the content audit', () => {
  const dir = makeWorkspace('ws-scan-cap', (ws) => writeKeyFile(ws, 'big.md', 200 * 1024, 100 * 1024))
  const home = workspaceHome('ws-scan-cap-home', [dir])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror', '--scan', '--scan-max-file-size', '64'], home)
  assert.equal(res.ok, true)
  assert.ok(res.result.warnings.some((warning) => warning.includes('超过 64 KiB')), 'the warning names the configured limit')
  const ws = res.result.workspaces[0]
  assert.equal(ws.contentSkippedLarge, 1)
  assert.equal(ws.contentUnscanned, 0)
})

test('--scan-max-files caps how many files are audited', () => {
  const dir = makeWorkspace('ws-scan-count')
  const home = workspaceHome('ws-scan-count-home', [dir])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror', '--scan', '--scan-max-files', '1'], home)
  assert.equal(res.ok, true)
  const ws = res.result.workspaces[0]
  assert.equal(ws.contentScanned, 1)
  assert.ok(ws.contentUnscanned > 0, 'the files beyond the cap are counted, not dropped silently')
  assert.ok(res.result.warnings.some((warning) => warning.includes('因扫描数量/读取总量上限未扫描')))
})

test('--include-node-modules and --include-sensitive opt back in', () => {
  const dir = makeWorkspace('ws-include')
  const home = workspaceHome('ws-include-home', [dir])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--include-node-modules', '--include-sensitive', '--no-mirror'], home)
  const members = tarMembers(res.result.archive)
  assert.ok(members.includes('workspace/w1/node_modules/dep/index.js'))
  assert.ok(members.includes('workspace/w1/.env'))
})

test('--workspace-exclude adds glob exclusions', () => {
  const dir = makeWorkspace('ws-exclude')
  const home = workspaceHome('ws-exclude-home', [dir])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--workspace-exclude', '.git,*.md,empty-*', '--no-mirror'], home)
  const members = tarMembers(res.result.archive)
  assert.equal(members.some((name) => name.includes('/.git/')), false)
  assert.equal(members.some((name) => name.endsWith('notes.md')), false)
  assert.equal(members.includes('workspace/w1/empty-dir'), false)
  assert.ok(members.includes('workspace/w1/src/index.js'))
})

test('several workspaces are keyed w1..wN in discovery order', () => {
  const a = makeWorkspace('ws-multi-a')
  const b = makeWorkspace('ws-multi-b')
  const home = workspaceHome('ws-multi-home', [a, b])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  assert.deepEqual(res.result.workspaces.map((entry) => entry.key), ['w1', 'w2'])
  assert.deepEqual(res.result.workspaces.map((entry) => entry.path), [a, b].sort())
  const manifest = archiveManifest(res.result.archive)
  assert.deepEqual(manifest.workspaces.map((entry) => entry.key), ['w1', 'w2'])
  assert.ok(manifest.files.some((entry) => entry[0] === 'workspace/w1/src/index.js'))
  assert.ok(manifest.files.some((entry) => entry[0] === 'workspace/w2/src/index.js'))
  assert.equal(cli(['verify', res.result.name], home).ok, true)
})

test('--workspace current picks the working directory', () => {
  const dir = makeWorkspace('ws-current')
  const home = join(ROOT, 'ws-current-home')
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  const out = execFileSync(process.execPath, [
    CLI, 'export', '--with', 'workspace', '--workspace', 'current', '--settings', 'none', '--no-mirror',
    '--dsh-home', home, '--json',
  ], {
    encoding: 'utf8',
    cwd: dir,
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  const res = JSON.parse(out)
  assert.deepEqual(res.result.workspaces.map((entry) => entry.path), [dir])
})

test('workspace file-count limits refuse to start unless --allow-oversize', () => {
  const dir = makeWorkspace('ws-limit')
  const home = workspaceHome('ws-limit-home', [dir])
  const refused = cliFail(['export', '--with', 'workspace', '--settings', 'none', '--workspace-max-files', '2', '--no-mirror'], home)
  assert.ok(refused !== null, 'an oversized workspace must not start')
  assert.match(refused.error, /--allow-oversize/)
  assert.deepEqual(readdirSync(join(home, 'dsh-go-backup', 'archives')).filter((name) => name.endsWith('.tar')), [], 'nothing was written')
  const allowed = cli(['export', '--with', 'workspace', '--settings', 'none', '--workspace-max-files', '2', '--allow-oversize', '--no-mirror'], home)
  assert.equal(allowed.ok, true)
  assert.ok(allowed.result.workspaces[0].files > 2)
})

test('a 1.5 GB sparse file is skipped by the default single-file limit', () => {
  const dir = makeWorkspace('ws-sparse', (root) => {
    writeFileSync(join(root, 'big.bin'), '')
    truncateSync(join(root, 'big.bin'), 1536 * 1024 * 1024)
  })
  const home = workspaceHome('ws-sparse-home', [dir])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  assert.equal(res.ok, true)
  assert.equal(res.result.workspaces[0].skipped['too-large'], 1)
  assert.equal(tarMembers(res.result.archive).includes('workspace/w1/big.bin'), false)
  const status = cli(['status'], home).result.status
  assert.equal(status.state, 'partial', 'a left-out file makes the job partial')
  // the limit is adjustable: 1 MB refuses a 2 MB file, --allow-oversize takes it
  const small = makeWorkspace('ws-small-limit', (root) => writeFileSync(join(root, '2mb.bin'), Buffer.alloc(2 * 1024 * 1024, 7)))
  const smallHome = workspaceHome('ws-small-limit-home', [small])
  const skipped = cli(['export', '--with', 'workspace', '--settings', 'none', '--workspace-max-file', '1', '--no-mirror'], smallHome)
  assert.equal(skipped.result.workspaces[0].skipped['too-large'], 1)
  const kept = cli(['export', '--with', 'workspace', '--settings', 'none', '--workspace-max-file', '1', '--allow-oversize', '--no-mirror'], smallHome)
  assert.equal(kept.result.workspaces[0].skipped['too-large'], undefined)
  assert.ok(tarMembers(kept.result.archive).includes('workspace/w1/2mb.bin'))
})

test('--with validates values and conflicts', () => {
  const home = freshHome('withhome')
  const bad = cliFail(['export', '--with', 'session', '--no-mirror'], home)
  assert.ok(bad !== null)
  assert.match(bad.error, /--with/)
  const conflict = cliFail(['export', '--with', 'sessions', '--workspace', '/tmp', '--no-mirror'], home)
  assert.ok(conflict !== null)
  assert.match(conflict.error, /workspace/)
  // a bare home has nothing to back up: asking for plugins is allowed, but says so
  const plugins = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.equal(plugins.ok, true)
  assert.equal(plugins.result.plugins.length, 0)
  assert.ok(plugins.result.warnings.some((line) => line.includes('没有可备份的原生插件')))
  // no workspace was discovered in a bare home: asking for one must say so
  const bare = join(ROOT, 'ws-none-home')
  rmSync(bare, { recursive: true, force: true })
  mkdirSync(join(bare, 'sessions'), { recursive: true })
  const empty = cliFail(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], bare)
  assert.ok(empty !== null)
  assert.match(empty.error, /工作区/)
})

test('info counts discoverable workspaces', () => {
  const dir = makeWorkspace('ws-info')
  const home = workspaceHome('ws-info-home', [dir])
  assert.equal(cli(['info'], home).result.workspaces, 1)
  assert.equal(cli(['info'], freshHome('info-nows')).result.workspaces, 1, 'the session cwd is still a workspace')
})

test('collect never descends into DSH_HOME or the shared backup dir', () => {
  const dir = makeWorkspace('ws-guard')
  const home = join(dir, '.dsh')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'sessions', 'secret.zstd'), 'x')
  writeFileSync(join(home, 'credentials.yaml'), 'key: 1\n')
  const shared = join(dir, 'shared-backups')
  mkdirSync(join(shared, 'backups'), { recursive: true })
  writeFileSync(join(shared, 'backups', 'old.tar'), 'x')
  const plan = collectWorkspaceFiles(dir, { dshHome: home, persistentRoot: shared })
  assert.equal(plan.files.some((file) => file.rel.startsWith('.dsh')), false, 'DSH_HOME must never be packed')
  assert.equal(plan.files.some((file) => file.rel.startsWith('shared-backups')), false, 'the mirror must never be packed')
  assert.equal(plan.skippedCounts['dsh-home'], 1, 'the whole engine home is one skip, not a walk')
  assert.equal(plan.skippedCounts.persistent, 1)
  assert.ok(plan.files.some((file) => file.rel === 'src/index.js'), 'ordinary files still pack')
})

test('--workspace adds an explicit path to the discovered list', () => {
  const a = makeWorkspace('ws-add-a')
  const b = makeWorkspace('ws-add-b')
  const home = workspaceHome('ws-add-home', [a])
  const res = cli(['export', '--with', 'workspace', '--workspace', b, '--settings', 'none', '--no-mirror'], home)
  assert.deepEqual(res.result.workspaces.map((entry) => entry.path), [a, b])
})

test('--with narrows the payload instead of always exporting everything', () => {
  const home = freshHome('withkinds')
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"x"}\n')
  const settingsOnly = cli(['export', '--with', 'settings', '--no-mirror'], home)
  assert.equal(settingsOnly.result.sessions, 0)
  const settingsMembers = tarMembers(settingsOnly.result.archive)
  assert.equal(settingsMembers.some((name) => name.startsWith('sessions/')), false, 'sessions must not sneak in')
  assert.ok(settingsMembers.includes('settings/dsh-go/ui.json'))

  const sessionsOnly = cli(['export', '--with', 'sessions', '--no-mirror'], home)
  assert.deepEqual(sessionsOnly.result.settings, [])
  assert.equal(tarMembers(sessionsOnly.result.archive).some((name) => name.startsWith('settings/')), false)
})

test('--workspace-max-bytes refuses to start and --allow-oversize overrides it', () => {
  const dir = makeWorkspace('ws-bytes', (root) => writeFileSync(join(root, 'blob.bin'), Buffer.alloc(1024 * 1024, 1)))
  const home = workspaceHome('ws-bytes-home', [dir])
  const refused = cliFail(['export', '--with', 'workspace', '--settings', 'none', '--workspace-max-bytes', '0.0005', '--no-mirror'], home)
  assert.ok(refused !== null)
  assert.match(refused.error, /--allow-oversize/)
  const allowed = cli(['export', '--with', 'workspace', '--settings', 'none', '--workspace-max-bytes', '0.0005', '--allow-oversize', '--no-mirror'], home)
  assert.equal(allowed.ok, true)
})

test('a malformed numeric limit is a usage error', () => {
  const dir = makeWorkspace('ws-badnum')
  const home = workspaceHome('ws-badnum-home', [dir])
  const res = cliFail(['export', '--with', 'workspace', '--settings', 'none', '--workspace-max-file', 'abc', '--no-mirror'], home)
  assert.ok(res !== null)
  assert.match(res.error, /正数/)
})

test('a restore without --workspace leaves the workspace payload alone', () => {
  const dir = makeWorkspace('ws-restore-warn')
  const home = workspaceHome('ws-restore-warn-home', [dir])
  const exp = cli(['export', '--with', 'sessions,settings,workspace', '--settings', 'none', '--no-mirror'], home)
  const res = cli(['restore', exp.result.name], home)
  assert.equal(res.ok, true)
  assert.deepEqual(res.result.report.workspaces, [])
  assert.ok(
    res.result.report.warnings.some((warning) => warning.includes('工作区') && warning.includes('本次未恢复')),
    'a restore that drops the workspace must say so',
  )
})

test('an archive with a workspace payload imports from shared storage', () => {
  const dir = makeWorkspace('ws-import')
  const home = workspaceHome('ws-import-home', [dir])
  const exp = cli(['export', '--with', 'sessions,workspace', '--settings', 'none'], home)
  const name = exp.result.name
  assert.equal(existsSync(join(home, 'dsh-go-backup', 'archives', name)), false, 'mirroring dropped the private copy')
  const imported = cli(['import', name], home)
  assert.equal(imported.result.imported, true)
  assert.equal(cli(['verify', name], home).result.workspaces, 1)
})

test('an empty workspace still gets a manifest entry and verifies', () => {
  const dir = join(ROOT, 'ws-empty')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'only-empty-dir'), { recursive: true })
  const home = workspaceHome('ws-empty-home', [dir])
  const res = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  assert.equal(res.ok, true)
  assert.equal(res.result.workspaces[0].files, 0)
  assert.equal(res.result.workspaces[0].bytes, 0)
  const manifest = archiveManifest(res.result.archive)
  assert.deepEqual(manifest.workspaces.map((entry) => entry.key), ['w1'])
  assert.equal(manifest.workspaces[0].files, 0)
  const members = tarMembers(res.result.archive)
  assert.ok(members.includes('workspace/w1/only-empty-dir'), 'empty directories survive')
  assert.equal(cli(['verify', res.result.name], home).ok, true)
})

// --- phase E: workspace restore ---

/** Every regular file and directory under a root, for an exact comparison. */
function treeOf(root) {
  const out = new Map()
  const walk = (rel) => {
    const dir = rel === '' ? root : join(root, rel)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        out.set(`${childRel}/`, null)
        walk(childRel)
        continue
      }
      out.set(childRel, readFileSync(full))
    }
  }
  walk('')
  return out
}

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex')

function restoreWorkspaceOnly(home, name, extra = []) {
  return cli(['restore', name, '--session', 'none', '--workspace', 'all', '--settings', 'none', ...extra], home)
}

/** Sibling entries the restore created next to a workspace path. */
function siblingNames(dir) {
  return readdirSync(dirname(dir)).filter((entry) => entry.startsWith(`${basename(dir)}.`))
}

test('a workspace whose original path is gone is restored in place', () => {
  const dir = makeWorkspace('ws-restore-missing')
  const home = workspaceHome('ws-restore-missing-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  rmSync(dir, { recursive: true, force: true })
  const res = restoreWorkspaceOnly(home, exp.result.name)
  assert.equal(res.ok, true)
  const row = res.result.report.workspaces[0]
  assert.equal(row.action, 'restored')
  assert.equal(row.placement, 'new', 'a missing path is not an overwrite, so it comes back in place')
  assert.equal(row.targetPath, dir)
  const tree = treeOf(dir)
  assert.equal(tree.get('src/index.js').toString(), 'export const answer = 42\n')
  assert.equal(tree.get('.git/HEAD').toString(), 'ref: refs/heads/main\n')
  assert.equal(tree.has('empty-dir/'), true, 'empty directories survive')
  assert.equal(tree.has('-dash name.txt'), true, 'leading dash and space survive')
  assert.equal(tree.has('.env'), false, 'sensitive files stay out')
  assert.equal(tree.has('app.log'), false, 'logs stay out')
  assert.equal(tree.has('node_modules/dep/index.js'), false, 'node_modules stays out')
  assert.equal(tree.has('passwd-link'), false, 'symlinks are never recreated')
  // the exec bit is re-applied from the manifest; everything else is private
  assert.equal(statSync(join(dir, 'bin', 'run.sh')).mode & 0o7777, 0o700)
  assert.equal(statSync(join(dir, 'src', 'index.js')).mode & 0o7777, 0o600)
  assert.deepEqual(readdirSync(join(home, 'dsh-go-backup', 'tmp')), [], 'no staging left behind')
})

test('an existing workspace is restored beside it, never into it', () => {
  const dir = makeWorkspace('ws-restore-present')
  const home = workspaceHome('ws-restore-present-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  const marker = join(dir, 'local-only.txt')
  writeFileSync(marker, 'still mine\n')
  // remove an archived file: if the restore touched the original it would come back
  rmSync(join(dir, 'src', 'index.js'))
  const res = restoreWorkspaceOnly(home, exp.result.name)
  const row = res.result.report.workspaces[0]
  assert.equal(row.placement, 'sibling')
  assert.match(row.targetPath, /-restored-\d{8}-\d{6}$/)
  assert.ok(row.note.includes('会话仍指向'), 'the report says sessions still point at the original')
  assert.equal(readFileSync(marker, 'utf8'), 'still mine\n', 'the original directory is untouched')
  assert.equal(existsSync(join(dir, 'src', 'index.js')), false, 'nothing was written into the original')
  assert.equal(readFileSync(join(row.targetPath, 'src', 'index.js'), 'utf8'), 'export const answer = 42\n')
  // a second restore must not collide with the first sibling (a different
  // second gets no suffix, two in the same second get -1, -2…)
  const again = restoreWorkspaceOnly(home, exp.result.name)
  const second = again.result.report.workspaces[0].targetPath
  assert.match(second, /-restored-\d{8}-\d{6}(-\d+)?$/)
  assert.notEqual(second, row.targetPath)
  assert.equal(existsSync(second), true)
})

test('an empty original directory is reused only with --workspace-in-place', () => {
  const dir = makeWorkspace('ws-restore-empty')
  const home = workspaceHome('ws-restore-empty-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir)
  const first = restoreWorkspaceOnly(home, exp.result.name).result.report.workspaces[0]
  assert.equal(first.placement, 'sibling')
  assert.ok(first.note.includes('--workspace-in-place'), 'the report names the flag that would reuse it')
  assert.deepEqual(readdirSync(dir), [], 'the empty directory is left empty')
  const second = restoreWorkspaceOnly(home, exp.result.name, ['--workspace-in-place']).result.report.workspaces[0]
  assert.equal(second.placement, 'replace-empty')
  assert.equal(second.targetPath, dir)
  assert.ok(existsSync(join(dir, 'src', 'index.js')))
  assert.deepEqual(siblingNames(dir).filter((name) => name.includes('.bak-')), [], 'an empty placeholder leaves no backup')
})

test('a path that is not a directory is never replaced', () => {
  const dir = makeWorkspace('ws-not-dir')
  const home = workspaceHome('ws-not-dir-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  rmSync(dir, { recursive: true, force: true })
  writeFileSync(dir, 'i am a file\n')
  const row = restoreWorkspaceOnly(home, exp.result.name).result.report.workspaces[0]
  assert.equal(row.placement, 'sibling')
  assert.match(row.note, /原路径不是目录/)
  assert.equal(readFileSync(dir, 'utf8'), 'i am a file\n', 'the file is untouched')
  assert.ok(existsSync(join(row.targetPath, 'src', 'index.js')))
})

test('--workspace-overwrite keeps the old directory as a .bak and restores in place', () => {
  const dir = makeWorkspace('ws-restore-over')
  const home = workspaceHome('ws-restore-over-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  writeFileSync(join(dir, 'local-only.txt'), 'old\n')
  const res = restoreWorkspaceOnly(home, exp.result.name, ['--workspace-overwrite'])
  const row = res.result.report.workspaces[0]
  assert.equal(row.placement, 'replace')
  assert.equal(row.targetPath, dir)
  assert.match(row.backupPath, /\.bak-\d{8}-\d{6}$/)
  assert.equal(existsSync(join(dir, 'local-only.txt')), false, 'the original content moved aside')
  assert.equal(readFileSync(join(row.backupPath, 'local-only.txt'), 'utf8'), 'old\n', 'the old directory is kept')
  assert.ok(existsSync(join(dir, 'src', 'index.js')))
  // rollback puts the .bak back and keeps the restored tree under a rollback name
  const rb = cli(['rollback', res.result.report.restoreId], home)
  assert.equal(rb.ok, true)
  assert.equal(rb.result.workspaces[0].action, 'restored-backup')
  assert.equal(readFileSync(join(dir, 'local-only.txt'), 'utf8'), 'old\n', 'the original directory is back')
  assert.equal(existsSync(join(rb.result.workspaces[0].aside, 'local-only.txt')), false, 'the restored tree moved aside')
  assert.ok(existsSync(join(rb.result.workspaces[0].aside, 'src', 'index.js')))
})

test('a failed rename puts the original directory back', () => {
  const target = makeWorkspace('ws-replace-atomic')
  writeFileSync(join(target, 'local-only.txt'), 'keep me\n')
  const missingStage = join(ROOT, 'ws-stage-that-does-not-exist')
  assert.throws(
    () => placeWorkspace({ stage: missingStage, targetPath: target, placement: 'replace', backupPath: `${target}.bak-20261210-000000` }),
    /ENOENT|no such file/i,
  )
  assert.equal(readFileSync(join(target, 'local-only.txt'), 'utf8'), 'keep me\n', 'the original is back in place')
  assert.equal(existsSync(`${target}.bak-20261210-000000`), false, 'the backup was moved back, not left behind')
})

await testAsync('a workspace file that fails its hash is never placed', async () => {
  const source = join(ROOT, 'ws-hash-source')
  rmSync(source, { recursive: true, force: true })
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'a.txt'), 'tampered\n')
  const entries = [{ path: 'workspace/w1/a.txt', bytes: 9, sha256: sha(Buffer.from('original\n')) }]
  const target = join(ROOT, 'ws-hash-target')
  rmSync(target, { recursive: true, force: true })
  await assert.rejects(
    () => restoreWorkspaceFiles({ sourceDir: source, key: 'w1', entries, targetPath: target, action: 'new', stagingTag: 'hashtest' }),
    /哈希不符/,
  )
  assert.equal(existsSync(target), false, 'a failed hash must not leave a half-restored directory')
  assert.deepEqual(readdirSync(ROOT).filter((name) => name.startsWith('.dshgo-restore-')), [], 'staging is cleaned up')
})

await testAsync('exec bits are restored and setuid is stripped', async () => {
  const source = join(ROOT, 'ws-mode-source')
  rmSync(source, { recursive: true, force: true })
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'tool.sh'), '#!/bin/sh\n')
  writeFileSync(join(source, 'doc.txt'), 'doc\n')
  chmodSync(join(source, 'tool.sh'), 0o4755)
  const entries = [
    { path: 'workspace/w1/tool.sh', bytes: 10, sha256: sha(Buffer.from('#!/bin/sh\n')), x: true },
    { path: 'workspace/w1/doc.txt', bytes: 4, sha256: sha(Buffer.from('doc\n')) },
  ]
  const target = join(ROOT, 'ws-mode-target')
  rmSync(target, { recursive: true, force: true })
  const result = await restoreWorkspaceFiles({ sourceDir: source, key: 'w1', entries, targetPath: target, action: 'new', stagingTag: 'modetest' })
  assert.equal(result.files, 2)
  assert.equal(statSync(join(target, 'tool.sh')).mode & 0o7777, 0o700, 'the exec bit survives, setuid does not')
  assert.equal(statSync(join(target, 'doc.txt')).mode & 0o7777, 0o600)
})

test('--workspace-map restores under a new path and creates the parents', () => {
  const dir = makeWorkspace('ws-restore-map')
  const home = workspaceHome('ws-restore-map-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  const mapped = join(ROOT, 'ws-mapped', 'deeper', 'target')
  rmSync(join(ROOT, 'ws-mapped'), { recursive: true, force: true })
  const res = restoreWorkspaceOnly(home, exp.result.name, ['--workspace-map', `${dir}=${mapped}`])
  const row = res.result.report.workspaces[0]
  assert.equal(row.targetPath, mapped)
  assert.equal(row.mappedFrom, dir)
  assert.equal(row.placement, 'new')
  assert.ok(existsSync(join(mapped, 'src', 'index.js')), 'parents are created on demand')
})

test('--workspace-dir restores a single workspace to a chosen directory', () => {
  const dir = makeWorkspace('ws-chosen')
  const home = workspaceHome('ws-chosen-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  const chosen = join(ROOT, 'ws-chosen-target')
  rmSync(chosen, { recursive: true, force: true })
  const res = restoreWorkspaceOnly(home, exp.result.name, ['--workspace-dir', chosen])
  const row = res.result.report.workspaces[0]
  assert.equal(row.targetPath, chosen)
  assert.equal(row.placement, 'new')
  assert.ok(existsSync(join(chosen, 'src', 'index.js')))
})

test('an unwritable original parent falls back under DSH_HOME', () => {
  const home = join(ROOT, 'ws-fallback-home')
  const fallbackRoot = join(home, 'dsh-go-backup', 'restored')
  const plan = planWorkspaceTarget({
    originalPath: '/root/workspace',
    stamp: '20261210-000000',
    fallbackRoot,
    writable: (dir) => dir.startsWith(home),
  })
  assert.equal(plan.action, 'fallback')
  assert.equal(plan.targetPath, join(fallbackRoot, '20261210-000000', 'workspace'))
})

test('planWorkspaceTarget dryRun decides without touching the disk', () => {
  const parent = join(ROOT, 'ws-dry-parent')
  rmSync(parent, { recursive: true, force: true })
  const original = join(parent, 'deeper', 'proj')
  const plan = planWorkspaceTarget({ originalPath: original, stamp: '20261210-000000', fallbackRoot: join(ROOT, 'ws-dry-fallback'), dryRun: true })
  assert.equal(plan.action, 'new')
  assert.equal(plan.targetPath, original)
  assert.equal(existsSync(parent), false, 'a preview must not create directories')
})

test('collectWorkspaceFiles stops at the entry budget and says so', () => {
  const dir = join(ROOT, 'ws-budget-scan')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'many'), { recursive: true })
  for (let index = 0; index < 30; index++) writeFileSync(join(dir, 'many', `f${index}.txt`), 'x')
  const full = collectWorkspaceFiles(dir, { scanSecrets: false })
  assert.equal(full.truncated, false)
  assert.equal(full.files.length, 30)
  const capped = collectWorkspaceFiles(dir, { scanSecrets: false, maxEntries: 10 })
  assert.equal(capped.truncated, true, 'a capped walk reports itself as truncated')
  assert.ok(capped.files.length < 30)
  assert.ok(capped.files.length >= 1)
})

test('a nested workspace is skipped unless it is named explicitly', () => {
  const parent = join(ROOT, 'ws-nested')
  rmSync(parent, { recursive: true, force: true })
  mkdirSync(parent, { recursive: true })
  writeFileSync(join(parent, 'top.txt'), 'top\n')
  makeWorkspace('ws-nested/child')
  const child = join(parent, 'child')
  const home = workspaceHome('ws-nested-home', [parent])
  writeSession(home, { id: 'session-nested-child', cwd: child, events: events(1, 'child') })
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  const keys = Object.fromEntries(exp.result.workspaces.map((entry) => [entry.path, entry.key]))
  const parentKey = keys[parent]
  const childKey = keys[child]
  assert.ok(parentKey && childKey, 'both the parent and the nested workspace were exported')
  rmSync(parent, { recursive: true, force: true })

  const all = restoreWorkspaceOnly(home, exp.result.name)
  assert.deepEqual(all.result.report.workspaces.map((entry) => entry.key), [parentKey])
  const skipped = all.result.report.workspaceSkipped.find((entry) => entry.key === childKey)
  assert.ok(skipped, 'the nested workspace is reported as skipped')
  assert.match(skipped.reason, /已包含在工作区/)
  assert.ok(existsSync(join(parent, 'child', 'src', 'index.js')), 'the child content arrives with the parent')

  // naming it explicitly restores it on its own (beside the parent copy)
  const named = cli(['restore', exp.result.name, '--session', 'none', '--workspace', childKey, '--settings', 'none'], home)
  const row = named.result.report.workspaces[0]
  assert.equal(row.key, childKey)
  assert.match(row.targetPath, /child-restored-\d{8}-\d{6}$/)
  assert.ok(existsSync(join(row.targetPath, 'src', 'index.js')))
})

test('restore --all restores the workspace before the session that needs it', () => {
  const dir = makeWorkspace('ws-all')
  const home = workspaceHome('ws-all-home', [dir])
  const exp = cli(['export', '--with', 'sessions,settings,workspace', '--settings', 'none', '--no-mirror'], home)
  rmSync(dir, { recursive: true, force: true })
  const res = cli(['restore', exp.result.name, '--all'], home)
  assert.equal(res.ok, true)
  const workspace = res.result.report.workspaces[0]
  assert.equal(workspace.action, 'restored')
  assert.equal(workspace.targetPath, dir)
  assert.ok(res.result.report.sessions.length > 0, 'the session whose cwd came back is restored')
  assert.equal(existsSync(join(dir, 'src', 'index.js')), true)
})

test('restore --all also brings the default settings back', () => {
  const dir = makeWorkspace('ws-all-settings')
  const home = workspaceHome('ws-all-settings-home', [dir])
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"backup"}\n')
  const exp = cli(['export', '--with', 'sessions,settings,workspace', '--no-mirror'], home)
  assert.ok(exp.result.settings.length >= 2, 'the default settings went into the archive')

  // change everything, then drop the workspace: --all has to put all three back
  rmSync(dir, { recursive: true, force: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"changed"}\n')
  writeFileSync(join(home, 'AGENTS.md'), '# changed\n')
  const res = cli(['restore', exp.result.name, '--all'], home)
  assert.equal(res.ok, true)
  const report = res.result.report
  assert.equal(report.workspaces[0].action, 'restored', 'the workspace lands first')
  assert.equal(report.workspaces[0].targetPath, dir)
  assert.ok(report.sessions.length > 0, 'the session whose cwd came back is restored')
  const ui = report.settings.find((entry) => entry.key === 'ui')
  const agents = report.settings.find((entry) => entry.key === 'agents')
  assert.equal(ui.action, 'restored', 'ui.json came back')
  assert.equal(agents.action, 'restored', 'AGENTS.md came back')
  assert.equal(readFileSync(join(home, 'dsh-go', 'ui.json'), 'utf8'), '{"theme":"backup"}\n')
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '# agents\n')
  // the report carries the fields the panel and the docs promise
  assert.equal(typeof report.compression.source, 'string')
  assert.equal(report.compression.remapped, false)
  assert.ok(Array.isArray(report.warnings))
  assert.ok(report.workspaceSkipped.length === 0)
  assert.equal(cli(['status'], home).result.status.state, 'done')
})

test('restore --all is partial when the workspace is left out and sessions cannot land', () => {
  const dir = makeWorkspace('ws-all-partial')
  const home = workspaceHome('ws-all-partial-home', [dir])
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"backup"}\n')
  const exp = cli(['export', '--with', 'sessions,settings,workspace', '--no-mirror'], home)
  rmSync(dir, { recursive: true, force: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"changed"}\n')

  // an explicit flag beats --all: the cwd stays missing, so every session is skipped
  const res = cli(['restore', exp.result.name, '--all', '--workspace', 'none'], home)
  assert.equal(res.ok, true, 'settings still land, so the restore is not a hard failure')
  const report = res.result.report
  assert.equal(report.workspaces.length, 0)
  assert.equal(report.sessions.length, 0)
  assert.equal(report.skipped.length > 0, true, 'the skipped sessions are listed')
  assert.match(report.skipped[0].reason, /工作区不存在/)
  assert.ok(report.warnings.some((line) => line.includes('没有可恢复的会话')))
  assert.equal(report.settings.find((entry) => entry.key === 'ui').action, 'restored')
  const status = cli(['status'], home).result.status
  assert.equal(status.state, 'partial')
  assert.equal(status.result.workspaces.restored, 0)
  assert.equal(status.result.restored, 0)
  assert.equal(status.result.workspaces.skipped, 0)
})

test('unrestorable sessions no longer abort the rest of the restore', () => {
  const dir = makeWorkspace('ws-partial')
  const home = workspaceHome('ws-partial-home', [dir])
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  writeFileSync(join(home, 'dsh-go', 'ui.json'), '{"theme":"after"}\n')
  const exp = cli(['export', '--with', 'sessions,settings', '--settings', 'ui', '--no-mirror'], home)
  rmSync(dir, { recursive: true, force: true })
  const res = cli(['restore', exp.result.name, '--settings', 'ui'], home)
  assert.equal(res.ok, true, 'a skipped session class must not fail the whole restore')
  assert.equal(res.result.report.sessions.length, 0)
  assert.equal(res.result.report.settings.some((entry) => entry.action === 'restored'), true)
  assert.ok(res.result.report.warnings.some((warning) => warning.includes('没有可恢复的会话')))
  assert.equal(cli(['status'], home).result.status.state, 'partial')
})

test('--workspace rejects a key the archive does not have', () => {
  const dir = makeWorkspace('ws-unknown-key')
  const home = workspaceHome('ws-unknown-key-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  const res = cliFail(['restore', exp.result.name, '--session', 'none', '--workspace', 'w9', '--settings', 'none'], home)
  assert.ok(res !== null)
  assert.match(res.error, /归档里没有这个工作区/)
})

test('restore refuses a workspace that points at a system root', () => {
  const dir = makeWorkspace('ws-hostile')
  const home = workspaceHome('ws-hostile-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  const hostile = repackArchive(exp.result.archive, (root) => {
    const file = join(root, 'manifest.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.workspaces[0].originalPath = '/'
    writeFileSync(file, JSON.stringify(manifest))
  })
  const name = placeInPrivate(home, hostile, 'dshgo-backup-20990101-000000.tar')
  const res = cli(['restore', name, '--session', 'none', '--workspace', 'all', '--settings', 'none'], home)
  assert.equal(res.ok, true)
  const row = res.result.report.workspaces[0]
  assert.equal(row.action, 'failed')
  assert.match(row.reason, /系统目录|DSH_HOME/)
  assert.equal(cli(['status'], home).result.status.state, 'partial')
  // the guard itself follows the export boundaries
  assert.equal(restorableWorkspaceTarget('/', { dshHome: home }).ok, false)
  assert.equal(restorableWorkspaceTarget(join(home, 'sessions', 'x'), { dshHome: home }).ok, false)
  assert.equal(restorableWorkspaceTarget('relative/path', { dshHome: home }).ok, false)
  assert.equal(restorableWorkspaceTarget(dir, { dshHome: home }).ok, true)
})

test('rollback moves a restored workspace aside instead of deleting it', () => {
  const dir = makeWorkspace('ws-rollback')
  const home = workspaceHome('ws-rollback-home', [dir])
  const exp = cli(['export', '--with', 'workspace', '--settings', 'none', '--no-mirror'], home)
  rmSync(dir, { recursive: true, force: true })
  const restored = restoreWorkspaceOnly(home, exp.result.name)
  const restoreId = restored.result.report.restoreId
  assert.ok(existsSync(join(dir, 'src', 'index.js')))
  const res = cli(['rollback', restoreId], home)
  assert.equal(res.ok, true)
  const row = res.result.workspaces[0]
  assert.equal(row.action, 'moved-aside')
  assert.equal(existsSync(dir), false)
  assert.ok(existsSync(row.aside), 'the restored tree is kept under a rollback name')
  assert.ok(existsSync(join(row.aside, 'src', 'index.js')))
})

// --- phase F: settings the engine and the app keep as state ---

/** Write storages/workspace.json in the shape the engine uses. */
function writeRegistry(home, { workspaces, workspaceIds, archivedSessionIds = [], extra = {} }) {
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds, archivedSessionIds },
    tables: { workspaces },
    ...extra,
  }, null, 2))
}

function readRegistry(home) {
  return JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
}

test('the default export carries the workspace registry and the companion state', () => {
  const home = freshHome('state-export')
  const dir = makeWorkspace('ws-state-export')
  writeRegistry(home, { workspaces: { 'id-x': { path: dir, title: '项目 X' } }, workspaceIds: ['id-x'] })
  mkdirSync(join(home, 'companion'), { recursive: true })
  writeFileSync(join(home, 'companion', 'state.json'), '{"v":1,"state":{"valence":0.5},"memories":[]}\n')

  const res = cli(['export', '--no-mirror'], home)
  assert.deepEqual(res.result.settings.sort(), ['AGENTS.md', 'companion/state.json', 'storages/workspace.json'])
  const members = tarMembers(res.result.archive)
  assert.ok(members.includes('settings/storages/workspace.json'), 'registry exported as a setting')
  assert.ok(members.includes('settings/companion/state.json'), 'companion state exported as a setting')
  assert.deepEqual(cli(['verify', res.result.name], home).result.settings.slice().sort(), res.result.settings)
})

test('restoring the workspace registry merges it instead of replacing it', () => {
  const home = freshHome('registry-merge')
  const archivedDir = makeWorkspace('ws-registry-archived')
  const goneDir = join(ROOT, 'ws-registry-gone')
  const localDir = makeWorkspace('ws-registry-local')
  rmSync(goneDir, { recursive: true, force: true })

  // the machine as it was when the backup was taken
  writeRegistry(home, {
    workspaces: {
      'id-archived': { path: archivedDir, title: '归档项目' },
      'id-gone': { path: goneDir, title: '已删除项目' },
    },
    workspaceIds: ['id-archived', 'id-gone'],
    archivedSessionIds: ['session-1'],
  })
  const exp = cli(['export', '--settings', 'workspace', '--no-mirror'], home)

  // the machine as it is now: one different workspace, one archived session
  writeRegistry(home, {
    workspaces: { 'id-local': { path: localDir, title: '本机项目' } },
    workspaceIds: ['id-local'],
    archivedSessionIds: ['session-2'],
    extra: { extraTop: 'keep' },
  })

  const res = cli(['restore', exp.result.name, '--settings-only', '--settings', 'workspace', '--allow-engine'], home)
  assert.equal(res.ok, true)
  const merged = readRegistry(home)
  assert.deepEqual(Object.keys(merged.tables.workspaces).sort(), ['id-archived', 'id-gone', 'id-local'])
  assert.deepEqual(merged.global.workspaceIds, ['id-local', 'id-archived', 'id-gone'], 'local ids first, archive additions after')
  assert.deepEqual(merged.global.archivedSessionIds, ['session-2', 'session-1'], 'archived sessions are a union')
  assert.equal(merged.global.initialized, true)
  assert.equal(merged.extraTop, 'keep', 'unrelated top-level fields survive')

  const row = res.result.report.settings.find((item) => item.key === 'workspace')
  assert.equal(row.action, 'restored')
  const notes = row.warnings.join('；')
  assert.match(notes, /已合并/)
  assert.match(notes, /已删除项目/, 'a path that is missing locally is reported')
  assert.match(notes, new RegExp(goneDir))

  // the pre-restore registry is kept for rollback
  const saved = join(res.result.report.rollbackDir, 'settings', 'storages', 'workspace.json')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(saved, 'utf8')).tables.workspaces), ['id-local'])
  const rb = cli(['rollback', res.result.report.restoreId], home)
  assert.equal(rb.ok, true)
  assert.deepEqual(Object.keys(readRegistry(home).tables.workspaces), ['id-local'])
})

test('restoring the registry into a home without one writes the archived copy', () => {
  const home = freshHome('registry-cold')
  const dir = makeWorkspace('ws-registry-cold')
  const source = join(ROOT, 'registry-cold-source')
  rmSync(source, { recursive: true, force: true })
  mkdirSync(source, { recursive: true })
  writeRegistry(source, { workspaces: { 'id-cold': { path: dir, title: '冷启动' } }, workspaceIds: ['id-cold'] })
  writeFileSync(join(source, 'AGENTS.md'), '# agents\n')

  const exp = cli(['export', '--settings', 'workspace', '--no-mirror'], source)
  const target = freshHome('registry-cold-target')
  const name = placeInPrivate(target, exp.result.archive, exp.result.name)
  const res = cli(['restore', name, '--settings-only', '--settings', 'workspace', '--allow-engine'], target)
  assert.equal(res.ok, true)
  assert.deepEqual(readRegistry(target).global.workspaceIds, ['id-cold'])
  const row = res.result.report.settings.find((item) => item.key === 'workspace')
  assert.match(row.warnings.join('；'), /还没有工作区登记/)
})

test('a cross-shape registry keeps the local shape and its rows', () => {
  const home = freshHome('registry-shape')
  const archivedDir = makeWorkspace('ws-registry-shape-archived')
  const localDir = makeWorkspace('ws-registry-shape-local')
  // the archive was written by a version that stored rows instead of an object map
  const source = join(ROOT, 'registry-shape-source')
  rmSync(source, { recursive: true, force: true })
  mkdirSync(source, { recursive: true })
  mkdirSync(join(source, 'storages'), { recursive: true })
  writeFileSync(join(source, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['id-archived'], archivedSessionIds: [] },
    tables: { workspaces: [{ id: 'id-archived', path: archivedDir, title: '行形态' }] },
  }, null, 2))
  writeFileSync(join(source, 'AGENTS.md'), '# agents\n')
  const exp = cli(['export', '--settings', 'workspace', '--no-mirror'], source)

  writeRegistry(home, { workspaces: { 'id-local': { path: localDir, title: '本机' } }, workspaceIds: ['id-local'] })
  const name = placeInPrivate(home, exp.result.archive, exp.result.name)
  const res = cli(['restore', name, '--settings-only', '--settings', 'workspace', '--allow-engine'], home)
  const merged = readRegistry(home)
  assert.equal(Array.isArray(merged.tables.workspaces), false, 'the local object map stays an object map')
  assert.deepEqual(Object.keys(merged.tables.workspaces).sort(), ['id-archived', 'id-local'])
  assert.deepEqual(merged.global.workspaceIds, ['id-local', 'id-archived'])
  const row = res.result.report.settings.find((item) => item.key === 'workspace')
  assert.match(row.warnings.join('；'), /形态/)
})

test('a corrupt local registry is never replaced by the merge', () => {
  const home = freshHome('registry-corrupt')
  const dir = makeWorkspace('ws-registry-corrupt')
  writeRegistry(home, { workspaces: { 'id-ok': { path: dir, title: '正常' } }, workspaceIds: ['id-ok'] })
  const exp = cli(['export', '--settings', 'workspace', '--no-mirror'], home)
  writeFileSync(join(home, 'storages', 'workspace.json'), '{ broken')

  const res = cli(['restore', exp.result.name, '--settings-only', '--settings', 'workspace', '--allow-engine'], home)
  const row = res.result.report.settings.find((item) => item.key === 'workspace')
  assert.equal(row.action, 'failed')
  assert.match(row.reason, /本机工作区登记/)
  assert.equal(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'), '{ broken', 'the local file is untouched')
  assert.equal(cli(['status'], home).result.status.state, 'partial')
})

test('the companion state round-trips and the old file lands in rollback', () => {
  const home = freshHome('companion-state')
  mkdirSync(join(home, 'companion'), { recursive: true })
  const file = join(home, 'companion', 'state.json')
  writeFileSync(file, JSON.stringify({ v: 1, state: { valence: 0.25, energy: 0.75 }, memories: [{ text: '记得' }] }))
  const exp = cli(['export', '--settings', 'companion', '--no-mirror'], home)
  writeFileSync(file, JSON.stringify({ v: 1, state: { valence: 0.9, energy: 0.1 }, memories: [] }))

  const res = cli(['restore', exp.result.name, '--settings-only', '--settings', 'companion', '--allow-engine'], home)
  assert.equal(res.ok, true)
  const restored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(restored.state.valence, 0.25)
  assert.deepEqual(restored.memories, [{ text: '记得' }])

  const saved = join(res.result.report.rollbackDir, 'settings', 'companion', 'state.json')
  assert.equal(JSON.parse(readFileSync(saved, 'utf8')).state.valence, 0.9)
  cli(['rollback', res.result.report.restoreId], home)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).state.valence, 0.9)
})

// --- plugin backup (phase G) ------------------------------------------------

test('export --with plugins bundles registered local plugins and records metadata', () => {
  const home = freshHome('plug-basic')
  const src = join(ROOT, 'plug-basic-src')
  makeNativePlugin(src, { name: 'local-thing', version: '1.2.3', panels: ['thing'], sessionActions: ['thing-run'] })
  // extra source, an executable helper and dev noise the bundle must skip
  writeFileSync(join(src, 'notes.md'), '# notes\n')
  mkdirSync(join(src, 'bin'), { recursive: true })
  writeFileSync(join(src, 'bin', 'tool.mjs'), '#!/usr/bin/env node\n')
  chmodSync(join(src, 'bin', 'tool.mjs'), 0o755)
  mkdirSync(join(src, 'test'), { recursive: true })
  writeFileSync(join(src, 'test', 'thing.test.mjs'), 'test\n')
  mkdirSync(join(src, '.git'), { recursive: true })
  writeFileSync(join(src, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(src, 'debug.log'), 'noise\n')
  mkdirSync(join(src, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(src, 'node_modules', 'dep', 'index.js'), 'x\n')
  writePluginProfile(home, 'web', {
    dependencies: { 'local-thing': `link:${src}` },
    bundles: ['local-thing'],
  })

  const res = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.equal(res.ok, true)
  assert.equal(res.result.sessions, 0)
  assert.equal(res.result.plugins.length, 1)
  const row = res.result.plugins[0]
  assert.equal(row.name, 'local-thing')
  assert.equal(row.safeName, 'local-thing')
  assert.equal(row.kind, 'local')
  assert.equal(row.version, '1.2.3')
  assert.equal(row.restorable, true)
  // package.json, lib/index.js, cordis.patch.yml, notes.md, bin/tool.mjs
  assert.equal(row.files, 5)
  assert.equal(res.result.pluginFiles, 5)

  const manifest = archiveManifest(res.result.archive)
  assert.equal(manifest.plugins.length, 1)
  const entry = manifest.plugins[0]
  assert.equal(entry.kind, 'local')
  assert.equal(entry.source, `link:${src}`)
  assert.equal(entry.sourcePath, src)
  assert.deepEqual(entry.registered, { profiles: ['web'], bundles: true, dependency: `link:${src}` })
  assert.deepEqual(entry.contributes, { panels: ['thing'], sessionActions: ['thing-run'] })
  assert.equal(entry.engines.dsh, '>=0.2.1-rc.2 <0.3.0-0')
  assert.equal(manifest.contains.plugins, 1)

  const members = tarMembers(res.result.archive)
  for (const name of [
    'plugins/local-thing/package.json',
    'plugins/local-thing/cordis.patch.yml',
    'plugins/local-thing/lib/index.js',
    'plugins/local-thing/notes.md',
    'plugins/local-thing/bin/tool.mjs',
  ]) {
    assert.ok(members.includes(name), `missing ${name}`)
  }
  assert.equal(members.some((name) => name.includes('/test/')), false, 'test/ is dev-only')
  assert.equal(members.some((name) => name.includes('/.git/')), false, '.git is dev-only')
  assert.equal(members.includes('plugins/local-thing/debug.log'), false, 'logs are dev-only')
  assert.equal(members.some((name) => name.includes('/node_modules/')), false, 'node_modules is not bundled by default')

  // exec bit travels in the manifest; the archive verifies on its own
  const tool = manifest.files.find((file) => file[0] === 'plugins/local-thing/bin/tool.mjs')
  assert.equal(tool[3], true)
  const verified = cli(['verify', res.result.archive], home)
  assert.equal(verified.result.plugins, 1)
})

test('unregistered plugin directories are reported but never packed', () => {
  const home = freshHome('plug-residue')
  const src = join(ROOT, 'plug-residue-src')
  makeNativePlugin(src, { name: 'local-current', version: '2.0.0', panels: ['current'] })
  writePluginProfile(home, 'web', { dependencies: { 'local-current': `link:${src}` }, bundles: ['local-current'] })

  // the 0.1.7-style leftover: a native plugin under dsh-go/plugins that no
  // profile registers, contributing the same panel id as the registered one
  const stale = join(home, 'dsh-go', 'plugins', 'local-stale')
  makeNativePlugin(stale, { name: 'local-stale', version: '0.0.1', panels: ['current'], sessionActions: ['stale-run'] })

  const res = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.equal(res.result.plugins.length, 1)
  assert.equal(res.result.plugins[0].name, 'local-current')
  const members = tarMembers(res.result.archive)
  assert.equal(members.some((name) => name.includes('local-stale')), false)
  assert.ok(res.result.warnings.some((line) => line.includes('未登记')), 'the residue is reported')
  assert.ok(res.result.warnings.some((line) => line.includes('panel:current')), 'the id clash is named')
})

test('an npm-installed plugin is recorded without its files', () => {
  const home = freshHome('plug-npm')
  const profile = writePluginProfile(home, 'web', {
    dependencies: { 'npm-thing': '^1.4.0' },
    bundles: ['npm-thing'],
  })
  // pnpm links the store into node_modules; a plain directory is the same shape
  makeNativePlugin(join(profile, 'node_modules', 'npm-thing'), {
    name: 'npm-thing', version: '1.4.2', panels: ['npm'],
  })

  const res = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  const row = res.result.plugins[0]
  assert.equal(row.kind, 'npm')
  assert.equal(row.version, '1.4.2')
  assert.equal(row.files, 0)
  const entry = archiveManifest(res.result.archive).plugins[0]
  assert.equal(entry.source, 'npm:npm-thing@1.4.2')
  assert.equal(entry.registered.dependency, '^1.4.0')
  assert.equal(tarMembers(res.result.archive).some((name) => name.startsWith('plugins/npm-thing/')), false)
  assert.ok(res.result.warnings.some((line) => line.includes('联网')), 'the network need is stated')
})

test('official bundles and packages without dshGo are never backed up', () => {
  const home = freshHome('plug-skip')
  // even with a dshGo block, an official package is out of scope (reinstallable)
  const official = join(ROOT, 'plug-official-src')
  makeNativePlugin(official, { name: '@deepseek-ai/dsh-base', version: '9.9.9', panels: ['official'] })
  const cordis = join(ROOT, 'plug-cordis-src')
  rmSync(cordis, { recursive: true, force: true })
  mkdirSync(cordis, { recursive: true })
  writeFileSync(join(cordis, 'package.json'), JSON.stringify({
    name: '@local/dsh-preset-x', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(cordis, 'cordis.patch.yml'), 'patch: x\n')
  writePluginProfile(home, 'web', {
    dependencies: {
      '@deepseek-ai/dsh-base': `link:${official}`,
      '@local/dsh-preset-x': `link:${cordis}`,
    },
    bundles: ['@deepseek-ai/dsh-base', '@local/dsh-preset-x'],
  })

  const res = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.equal(res.ok, true)
  assert.equal(res.result.plugins.length, 0)
  assert.ok(res.result.warnings.some((line) => line.includes('没有可备份的原生插件')))
  assert.equal(tarMembers(res.result.archive).some((name) => name.startsWith('plugins/')), false)
})

test('a plugin missing its bundle patch is packed but marked unrestorable', () => {
  const home = freshHome('plug-nopatch')
  const src = join(ROOT, 'plug-nopatch-src')
  makeNativePlugin(src, { name: 'local-broken', writePatch: false, panels: ['broken'] })
  writePluginProfile(home, 'web', { dependencies: { 'local-broken': `link:${src}` }, bundles: ['local-broken'] })

  const res = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  const row = res.result.plugins[0]
  assert.equal(row.restorable, false)
  assert.match(row.problem, /补丁/)
  const entry = archiveManifest(res.result.archive).plugins[0]
  assert.equal(entry.restorable, false)
  assert.ok(tarMembers(res.result.archive).includes('plugins/local-broken/package.json'), 'source is still preserved')
  assert.ok(res.result.warnings.some((line) => line.includes('不可直接恢复')))
  assert.equal(cli(['status'], home).result.status.state, 'partial')

  // the same check is available without the CLI, for the panel and restore
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
  assert.match(pluginBundleProblem(pkg, src), /补丁/)
  assert.match(pluginBundleProblem({ name: 'x', version: '1.0.0' }, src), /dsh\.bundle/)
})

test('plugins contributing the same panel id are deduplicated with a warning', () => {
  const home = freshHome('plug-dupe')
  const a = join(ROOT, 'plug-dupe-a')
  const b = join(ROOT, 'plug-dupe-b')
  makeNativePlugin(a, { name: 'aaa-plugin', panels: ['backup'], sessionActions: ['export-session'] })
  makeNativePlugin(b, { name: 'zzz-plugin', panels: ['backup'], sessionActions: ['export-session'] })
  writePluginProfile(home, 'web', {
    dependencies: { 'aaa-plugin': `link:${a}`, 'zzz-plugin': `link:${b}` },
    bundles: ['aaa-plugin', 'zzz-plugin'],
  })

  const res = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.deepEqual(res.result.plugins.map((row) => row.name), ['aaa-plugin'])
  assert.ok(res.result.warnings.some((line) => line.includes('zzz-plugin') && line.includes('panel:backup')))
  assert.equal(tarMembers(res.result.archive).some((name) => name.includes('zzz-plugin')), false)
})

test('--with plugins is opt-in and can be combined with sessions', () => {
  const home = freshHome('plug-scope')
  const src = join(ROOT, 'plug-scope-src')
  makeNativePlugin(src, { name: 'local-scope', panels: ['scope'] })
  writePluginProfile(home, 'web', { dependencies: { 'local-scope': `link:${src}` }, bundles: ['local-scope'] })

  const sessionsOnly = cli(['export', '--with', 'sessions', '--no-mirror'], home)
  assert.equal(archiveManifest(sessionsOnly.result.archive).plugins.length, 0)
  assert.equal(tarMembers(sessionsOnly.result.archive).some((name) => name.startsWith('plugins/')), false)

  const both = cli(['export', '--with', 'sessions,plugins', '--settings', 'none', '--no-mirror'], home)
  assert.equal(both.result.sessions, 1)
  assert.equal(both.result.plugins.length, 1)
  const members = tarMembers(both.result.archive)
  assert.ok(members.some((name) => name.startsWith('sessions/')))
  assert.ok(members.includes('plugins/local-scope/package.json'))

  const pluginsOnly = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.equal(pluginsOnly.result.sessions, 0)
  assert.equal(tarMembers(pluginsOnly.result.archive).some((name) => name.startsWith('sessions/')), false)
})

test('plugins and workspaces share one archive and one entry budget', () => {
  const dir = makeWorkspace('plug-ws')
  const home = workspaceHome('plug-ws-home', [dir])
  const src = join(ROOT, 'plug-ws-src')
  makeNativePlugin(src, { name: 'local-ws', panels: ['ws'] })
  writePluginProfile(home, 'web', { dependencies: { 'local-ws': `link:${src}` }, bundles: ['local-ws'] })

  const res = cli(['export', '--with', 'workspace,plugins', '--settings', 'none', '--no-mirror'], home)
  const members = tarMembers(res.result.archive)
  assert.ok(members.some((name) => name.startsWith('workspace/w1/')))
  assert.ok(members.includes('plugins/local-ws/package.json'))
  assert.equal(archiveManifest(res.result.archive).plugins.length, 1)
  assert.equal(cli(['verify', res.result.archive], home).result.plugins, 1)
})

test('--include-node-modules opts a plugin dependency tree back in', () => {
  const home = freshHome('plug-nm')
  const src = join(ROOT, 'plug-nm-src')
  makeNativePlugin(src, { name: 'local-nm', panels: ['nm'], dependencies: { leftpad: '^1.0.0' } })
  mkdirSync(join(src, 'node_modules', 'leftpad'), { recursive: true })
  writeFileSync(join(src, 'node_modules', 'leftpad', 'index.js'), 'module.exports = 1\n')
  writePluginProfile(home, 'web', { dependencies: { 'local-nm': `link:${src}` }, bundles: ['local-nm'] })

  const thin = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.equal(tarMembers(thin.result.archive).some((name) => name.includes('node_modules')), false)
  assert.deepEqual(archiveManifest(thin.result.archive).plugins[0].dependencies, { leftpad: '^1.0.0' })

  const fat = cli(['export', '--with', 'plugins', '--include-node-modules', '--no-mirror'], home)
  assert.ok(tarMembers(fat.result.archive).includes('plugins/local-nm/node_modules/leftpad/index.js'))
})

test('plugin package names map to safe, unique archive directories', () => {
  assert.equal(safePluginName('@song860/dshgo-backup'), 'song860-dshgo-backup')
  assert.equal(safePluginName('my-local-plugin'), 'my-local-plugin')
  assert.equal(safePluginName('../evil'), 'evil')
  assert.equal(safePluginName('@a/b'), 'a-b')
  assert.equal(safePluginName(''), null)
  const used = new Set()
  assert.equal(allocateSafeName('a-b/c', used), 'a-b-c')
  assert.equal(allocateSafeName('@a/b-c', used), 'a-b-c-2')
})

test('the plugin staging plan skips dev trees and keeps the exec bit', () => {
  const src = join(ROOT, 'plug-plan-src')
  makeNativePlugin(src, { name: 'local-plan', panels: ['plan'] })
  mkdirSync(join(src, 'bin'), { recursive: true })
  writeFileSync(join(src, 'bin', 'run.sh'), '#!/bin/sh\n')
  chmodSync(join(src, 'bin', 'run.sh'), 0o750)
  mkdirSync(join(src, 'coverage'), { recursive: true })
  writeFileSync(join(src, 'coverage', 'index.html'), 'x\n')
  // a symlink inside the package is dereferenced; one escaping it is refused
  symlinkSync(join(src, 'lib', 'index.js'), join(src, 'lib', 'alias.js'))
  symlinkSync('/etc/passwd', join(src, 'outside.txt'))
  const plan = collectPluginFiles(src)
  const rels = plan.files.map((file) => file.rel)
  assert.ok(rels.includes('lib/alias.js'), 'an inside symlink is dereferenced')
  assert.equal(rels.includes('outside.txt'), false, 'an escaping symlink is skipped')
  assert.equal(rels.includes('coverage/index.html'), false, 'coverage is dev-only')
  assert.equal(plan.files.find((file) => file.rel === 'bin/run.sh').exec, true)
  assert.equal(plan.skippedCounts['symlink-outside'], 1)
})

test('info reports discoverable native plugins', () => {
  const home = freshHome('plug-info')
  const src = join(ROOT, 'plug-info-src')
  makeNativePlugin(src, { name: 'local-info' })
  writePluginProfile(home, 'web', { dependencies: { 'local-info': `link:${src}` }, bundles: ['local-info'] })
  const info = cli(['info'], home)
  assert.equal(info.result.plugins, 1)
  assert.deepEqual(info.result.pluginNames, ['local-info'])
})

// --- plugin restore (phase H) ----------------------------------------------

/**
 * A home that backed up one local plugin, plus a second "fresh" home holding a
 * copy of that archive in its private dir — the reinstall shape a restore sees.
 */
function pluginArchiveFixture({ tag, plugin = {}, patchHome = null }) {
  const from = freshHome(`plug-h-from-${tag}`)
  const src = join(ROOT, `plug-h-src-${tag}`)
  makeNativePlugin(src, { name: 'local-thing', version: '1.0.0', panels: [`thing-${tag}`], ...plugin })
  const pluginName = plugin.name ?? 'local-thing'
  writePluginProfile(from, 'web', { dependencies: { [pluginName]: `link:${src}` }, bundles: [pluginName] })
  // sessions travel too, so a plain restore of the same archive still has work
  const exp = cli(['export', '--with', 'sessions,plugins', '--no-mirror'], from)
  const home = freshHome(`plug-h-to-${tag}`)
  if (patchHome !== null) patchHome(home)
  return { from, src, home, name: placeArchive(home, exp), exp }
}

test('restore --plugins installs a local plugin and calls dsh plugin add', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'basic' })
  const stub = stubDsh()
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  assert.equal(res.ok, true)
  const target = join(home, 'dsh-go', 'plugins', 'local-thing')
  for (const rel of ['package.json', 'lib/index.js', 'cordis.patch.yml']) {
    assert.ok(existsSync(join(target, rel)), `missing restored ${rel}`)
  }
  const calls = stub.calls()
  assert.equal(calls.length, 1, 'one add call')
  assert.match(calls[0], /^plugin --profile web add /)
  assert.ok(calls[0].includes(target), 'add points at the restored copy')
  assert.equal(stub.envCalls()[0], `DSH_HOME=${home}`, 'the child runs against --dsh-home, not the ambient home')
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'installed')
  assert.equal(row.name, 'local-thing')
  assert.equal(row.version, '1.0.0')
  assert.equal(row.targetPath, target)
  assert.equal(res.result.report.sessions.length, 0, 'plugin-only restore writes no sessions')
  const status = latestStatus(backupLayout(home))
  assert.equal(status.state, 'done')
  assert.equal(status.result.plugins.installed, 1)
})

test('restore --all installs the archived plugins too', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'all-plugins' })
  const stub = stubDsh()
  const res = cli(['restore', name, '--all'], home, stub.env)
  assert.equal(res.ok, true)
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'installed', '--all puts the plugin back')
  assert.equal(row.name, 'local-thing')
  assert.equal(stub.calls().length, 1)
  assert.ok(existsSync(join(home, 'dsh-go', 'plugins', 'local-thing', 'package.json')))
  assert.ok(res.result.report.warnings.some((line) => line.includes('重启引擎')), 'the restart is named')
})

test('restore --all --plugins none stays data-only', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'all-none' })
  const stub = stubDsh()
  const res = cli(['restore', name, '--all', '--plugins', 'none'], home, stub.env)
  assert.equal(res.ok, true)
  assert.equal(stub.calls().length, 0, 'an explicit none beats --all')
  assert.equal(res.result.report.plugins.length, 0)
  assert.equal(existsSync(join(home, 'dsh-go', 'plugins', 'local-thing')), false)
})

test('an existing plugin directory is skipped unless --force renames it aside', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'conflict' })
  const target = join(home, 'dsh-go', 'plugins', 'local-thing')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'OLD.md'), 'old\n')
  const stub = stubDsh()

  const skipped = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  assert.equal(skipped.result.report.plugins[0].action, 'skipped')
  assert.match(skipped.result.report.plugins[0].reason, /已存在/)
  assert.equal(stub.calls().length, 0, 'no add for a plugin that already exists')
  assert.ok(existsSync(join(target, 'OLD.md')), 'the existing copy is untouched')

  // --allow-oversize is about size limits, never about conflicts
  const oversized = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none', '--allow-oversize'], home, stub.env)
  assert.equal(oversized.result.report.plugins[0].action, 'skipped')
  assert.equal(stub.calls().length, 0, '--allow-oversize does not overwrite')

  const forced = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none', '--force'], home, stub.env)
  const row = forced.result.report.plugins[0]
  assert.equal(row.action, 'installed')
  assert.ok(row.backupPath !== null && existsSync(join(row.backupPath, 'OLD.md')), 'old dir kept as .bak')
  assert.equal(existsSync(join(target, 'OLD.md')), false, 'new copy in place')
  assert.equal(stub.calls().length, 1)
})

test('a plugin already registered in a profile is skipped without --force', () => {
  const { home, name } = pluginArchiveFixture({
    tag: 'registered',
    patchHome: (target) => writePluginProfile(target, 'web', {
      dependencies: { 'local-thing': 'link:/nonexistent/local-thing' },
      bundles: ['local-thing'],
    }),
  })
  const stub = stubDsh()
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'skipped')
  assert.match(row.reason, /已存在|已登记/)
  assert.equal(stub.calls().length, 0)
})

test('an unrestorable plugin is skipped with a reason and marks the task partial', () => {
  const { home, name, exp } = pluginArchiveFixture({ tag: 'broken', plugin: { writePatch: false } })
  assert.equal(exp.result.plugins[0].restorable, false)
  const stub = stubDsh()
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'skipped')
  assert.match(row.reason, /不可恢复/)
  assert.equal(stub.calls().length, 0)
  assert.equal(latestStatus(backupLayout(home)).state, 'partial')
})

test('--plugins auto puts the backup plugin back on a host that does not have it', () => {
  const { home, name } = pluginArchiveFixture({
    tag: 'self-fresh',
    plugin: { name: '@song860/dshgo-backup', version: '0.1.23' },
  })
  const stub = stubDsh()

  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  const row = res.result.report.plugins[0]
  assert.equal(row.name, '@song860/dshgo-backup')
  assert.equal(row.action, 'installed', 'a fresh host gets its panel back')
  assert.equal(stub.calls().length, 1)
  assert.ok(
    res.result.report.warnings.some((line) => line.includes('正在装回备份插件自身')),
    'the report says the running plugin is being installed',
  )
})

test('--plugins auto steps over an installed copy of the backup plugin', () => {
  const { home, name } = pluginArchiveFixture({
    tag: 'self-installed',
    plugin: { name: '@song860/dshgo-backup', version: '0.1.23' },
  })
  const target = join(home, 'dsh-go', 'plugins', 'song860-dshgo-backup')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'OLD.md'), 'old\n')
  const stub = stubDsh()

  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'skipped')
  assert.match(row.reason, /自身/)
  assert.ok(
    res.result.report.warnings.some((line) => line.includes('--force')),
    'the skip names the way to override or upgrade',
  )
  assert.equal(stub.calls().length, 0, 'auto never replaces the running copy')

  // an explicit ask plus --force replaces the old directory (this is also the
  // offline way to move from the published 0.1.x bundle to a newer archive)
  const forced = cli(
    ['restore', name, '--plugins', '@song860/dshgo-backup', '--session', 'none', '--settings', 'none', '--force'],
    home,
    stub.env,
  )
  const forcedRow = forced.result.report.plugins[0]
  assert.equal(forcedRow.action, 'installed')
  assert.ok(existsSync(join(forcedRow.backupPath, 'OLD.md')), 'the previous copy is kept as .bak')
  assert.equal(stub.calls().length, 1)
})

test('--plugins rejects names the archive does not have', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'unknown' })
  const bad = cliFail(['restore', name, '--plugins', 'nope', '--session', 'none', '--settings', 'none'], home)
  assert.equal(bad.exitCode, 3)
  assert.match(bad.error, /插件/)
  // naming an unrestorable plugin is a usage error, not a silent partial
  const { home: brokenHome, name: brokenName } = pluginArchiveFixture({ tag: 'unknown2', plugin: { writePatch: false } })
  const named = cliFail(['restore', brokenName, '--plugins', 'local-thing', '--session', 'none', '--settings', 'none'], brokenHome)
  assert.equal(named.exitCode, 3)
  assert.match(named.error, /不可恢复/)
})

test('plugins are opt-in: a plain restore leaves the plugin payload alone', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'optin' })
  const stub = stubDsh()
  const res = cli(['restore', name, '--session', 'all'], home, stub.env)
  assert.equal(existsSync(join(home, 'dsh-go', 'plugins', 'local-thing')), false)
  assert.equal(stub.calls().length, 0)
  assert.ok(res.result.report.warnings.some((line) => line.includes('插件')), 'the skipped plugin payload is named')
})

test('a shared-store archive is refused for plugins too until it is imported', () => {
  const { from, exp } = pluginArchiveFixture({ tag: 'shared' })
  const sharedCopy = join(ROOT, 'plug-h-shared-copy.tar')
  copyFileSync(exp.result.archive, sharedCopy)
  const refused = cliFail(['restore', sharedCopy, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], from)
  assert.equal(refused.exitCode, 3)
  assert.match(refused.error, /import/)
})

test('a failed dsh plugin add rolls the profile back and removes the partial install', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'rollback' })
  const profileDir = writePluginProfile(home, 'web', { dependencies: {}, bundles: [] })
  const profilePkg = join(profileDir, 'package.json')
  const lockfile = join(profileDir, 'pnpm-lock.yaml')
  writeFileSync(lockfile, 'lockfileVersion: 9\n')
  const beforePkg = readFileSync(profilePkg)
  const beforeLock = readFileSync(lockfile)
  const linkPath = join(profileDir, 'node_modules', 'local-thing')
  const stub = stubDsh({ exit: 1, corrupt: profilePkg, mkdir: linkPath })
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'failed')
  assert.ok(row.reason.length > 0)
  assert.deepEqual(readFileSync(profilePkg), beforePkg, 'profile package.json restored')
  assert.deepEqual(readFileSync(lockfile), beforeLock, 'lockfile restored')
  assert.equal(existsSync(linkPath), false, 'half-written node_modules link removed')
  assert.equal(existsSync(join(home, 'dsh-go', 'plugins', 'local-thing')), false, 'target dir removed')
  assert.equal(latestStatus(backupLayout(home)).state, 'partial')
})

test('a failed add over --force also puts the previous plugin directory back', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'rollback-force' })
  const profileDir = writePluginProfile(home, 'web', { dependencies: {}, bundles: [] })
  const target = join(home, 'dsh-go', 'plugins', 'local-thing')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'OLD.md'), 'old\n')
  const stub = stubDsh({ exit: 1 })
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none', '--force'], home, stub.env)
  assert.equal(res.result.report.plugins[0].action, 'failed')
  assert.ok(existsSync(join(target, 'OLD.md')), 'the previous copy is back in place')
  assert.equal(existsSync(join(target, 'package.json')), false, 'the failed copy is gone')
  assert.equal(stub.calls().length, 1)
  assert.ok(existsSync(join(profileDir, 'package.json')))
})

test('a missing dsh command fails clearly rather than half-installing', () => {
  const { home, name } = pluginArchiveFixture({ tag: 'nodsh' })
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, { PATH: '/usr/bin:/bin' })
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'failed')
  assert.match(row.reason, /dsh/)
  assert.equal(existsSync(join(home, 'dsh-go', 'plugins', 'local-thing')), false, 'nothing half-installed')
})

test('engines.dsh mismatch refuses to install and --allow-engine writes the exemption first', () => {
  const { home, name } = pluginArchiveFixture({
    tag: 'engines',
    plugin: { version: '2.0.0', enginesDsh: '>=99.0.0' },
  })
  const stub = stubDsh()
  const base = ['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none', '--dsh-version', '0.2.2-rc.1']
  const refused = cli(base, home, stub.env)
  assert.equal(refused.result.report.plugins[0].action, 'failed')
  assert.match(refused.result.report.plugins[0].reason, /engines/)
  assert.equal(stub.calls().length, 0, 'no install attempt for an incompatible engine')

  const allowed = cli([...base, '--allow-engine'], home, stub.env)
  assert.equal(allowed.result.report.plugins[0].action, 'installed')
  const calls = stub.calls()
  assert.equal(calls.length, 2, 'allow-version then add')
  assert.match(calls[0], /^plugin --profile web allow-version local-thing@2\.0\.0 --dsh-version 0\.2\.2-rc\.1 --accept-risk$/)
  assert.match(calls[1], /^plugin --profile web add /)
})

test('an npm plugin is installed by exact version instead of from the archive', () => {
  const from = freshHome('plug-npm-restore')
  const profile = writePluginProfile(from, 'web', { dependencies: { 'npm-thing': '^1.4.0' }, bundles: ['npm-thing'] })
  // pnpm links the store into node_modules; a plain directory is the same shape
  makeNativePlugin(join(profile, 'node_modules', 'npm-thing'), { name: 'npm-thing', version: '1.4.2', panels: ['npm'] })
  const exp = cli(['export', '--with', 'plugins', '--no-mirror'], from)
  assert.equal(exp.result.plugins[0].kind, 'npm')

  const home = freshHome('plug-npm-restore-to')
  const name = placeArchive(home, exp)
  const stub = stubDsh()
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'installed')
  assert.equal(row.kind, 'npm')
  assert.equal(row.files, 0, 'nothing is copied out of the archive')
  const calls = stub.calls()
  assert.equal(calls.length, 1)
  assert.match(calls[0], /^plugin --profile web add npm-thing@1\.4\.2$/)
  assert.equal(existsSync(join(home, 'dsh-go', 'plugins', 'npm-thing')), false)
})

test('an npm-installed backup plugin is packed so the archive can bootstrap itself', () => {
  const from = freshHome('self-npm')
  const profile = writePluginProfile(from, 'web', {
    dependencies: { '@song860/dshgo-backup': '^0.1.15' },
    bundles: ['@song860/dshgo-backup'],
  })
  makeNativePlugin(join(profile, 'node_modules', '@song860', 'dshgo-backup'), {
    name: '@song860/dshgo-backup',
    version: '0.1.15',
    panels: ['backup'],
  })

  const exp = cli(['export', '--with', 'plugins', '--no-mirror'], from)
  const row = exp.result.plugins[0]
  assert.equal(row.name, '@song860/dshgo-backup')
  assert.equal(row.kind, 'local', 'the tool is packed, not only recorded')
  assert.ok(row.files > 0, 'files travel in the archive')
  assert.ok(
    exp.result.warnings.some((line) => line.includes('tar 解出 CLI')),
    'the report explains why an npm package was packed',
  )

  const home = freshHome('self-npm-to')
  const name = placeArchive(home, exp)
  const stub = stubDsh()
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  const restored = res.result.report.plugins[0]
  assert.equal(restored.action, 'installed')
  assert.equal(restored.kind, 'local')
  assert.ok(existsSync(join(home, 'dsh-go', 'plugins', 'song860-dshgo-backup', 'package.json')))
  assert.match(stub.calls()[0], /^plugin --profile web add \/.*song860-dshgo-backup$/, 'installed from the packed copy')
})

test('engines.dsh ranges are compared leniently and an unknown range never blocks', () => {
  assert.equal(satisfiesDshRange('>=0.2.1-rc.2 <0.3.0-0', '0.2.2-rc.1'), true)
  assert.equal(satisfiesDshRange('>=0.2.1-rc.2 <0.3.0-0', '0.3.0-0'), false)
  assert.equal(satisfiesDshRange('>=0.2.1-rc.2 <0.3.0-0', '0.3.0'), false)
  assert.equal(satisfiesDshRange('^0.2.1', '0.2.9'), true)
  assert.equal(satisfiesDshRange('^0.2.1', '0.3.0'), false)
  assert.equal(satisfiesDshRange('~1.4.0', '1.4.9'), true)
  assert.equal(satisfiesDshRange('~1.4.0', '1.5.0'), false)
  assert.equal(satisfiesDshRange('*', '0.0.1'), true)
  // unreadable range, unknown installed version: the check stands aside and
  // `dsh plugin add` decides (S2)
  assert.equal(satisfiesDshRange('not a range', '0.2.2-rc.1'), null)
  assert.equal(satisfiesDshRange('>=0.2.0', 'unknown'), null)
  assert.equal(satisfiesDshRange(undefined, '0.2.2-rc.1'), null)
  // prerelease ordering: 0.3.0-0 < 0.3.0, and 0.2.2-rc.1 < 0.2.2
  assert.equal(compareDshVersions(parseDshVersion('0.3.0-0'), parseDshVersion('0.3.0')), -1)
  assert.equal(compareDshVersions(parseDshVersion('0.2.2-rc.1'), parseDshVersion('0.2.2')), -1)
  assert.equal(compareDshVersions(parseDshVersion('0.2.2-rc.1'), parseDshVersion('0.2.2-rc.2')), -1)
  assert.equal(compareDshVersions(parseDshVersion('v0.2.2'), parseDshVersion('0.2.2')), 0)
  assert.equal(parseDshVersion('0.2'), null, 'a partial version is not comparable')
  // a phone's first install of a package with dependencies can take minutes
  assert.equal(PLUGIN_INSTALL_TIMEOUT_MS, 300000)
})

rmSync(ROOT, { recursive: true, force: true })
rmSync(process.env.DSHGO_PERSISTENT_DIR, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1