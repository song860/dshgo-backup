#!/usr/bin/env node
// Synthetic end-to-end checks for the backup CLI. Never touches the real DSH_HOME.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { encodeLog, decodeLog } from '../lib/core/session.mjs'
import { latestStatus } from '../lib/core/job.mjs'
import { FORMAT_VERSION, backupLayout, projectKey, encodeSegment, defaultPersistentRoot, displayPath } from '../lib/core/paths.mjs'
import { MAX_BUFFER, MAX_ENTRIES, archiveRootsFor, verifyArchiveShape } from '../lib/core/archive.mjs'
import { ALLOWED_PREFIXES, ARCHIVE_ROOTS, MAX_MANIFEST_BYTES, assertManifest, createManifest, finalizeManifest, isAllowedPath, prefixesForVersion, rootsForVersion, serializeManifest } from '../lib/core/manifest.mjs'
import { rebuildIndex, scanArchiveDir, sidecarSummary } from '../lib/core/report.mjs'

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

function cli(args, dshHome) {
  const out = execFileSync(process.execPath, [CLI, ...args, '--dsh-home', dshHome, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
  return JSON.parse(out)
}

function cliFail(args, dshHome) {
  try {
    execFileSync(process.execPath, [CLI, ...args, '--dsh-home', dshHome, '--json'], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
    })
    return null
  } catch (error) {
    return JSON.parse(String(error.stdout))
  }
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
  for (let i = 0; i < 4; i++) cli(['export'], SRC)
  for (let i = 0; i < 6; i++) cli(['export-session', 'session-beta'], SRC)

  const privateTars = readdirSync(join(SRC, 'dsh-go-backup', 'archives')).filter((name) => name.endsWith('.tar'))
  const sharedTars = readdirSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups')).filter((name) => name.endsWith('.tar'))

  // mirrored archives must not stay duplicated in the private dir
  assert.deepEqual(privateTars, [], 'private copies should be dropped after mirroring')
  assert.equal(sharedTars.filter((name) => !name.includes('-session.tar')).length, 2, 'full backups')
  assert.equal(sharedTars.filter((name) => name.includes('-session.tar')).length, 5, 'session exports')

  // every listed archive must actually resolve
  const listed = cli(['list'], SRC).result.archives
  assert.equal(listed.length, 7)
  for (const entry of listed) assert.ok(existsSync(entry.path), `missing ${entry.file}`)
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

rmSync(ROOT, { recursive: true, force: true })
rmSync(process.env.DSHGO_PERSISTENT_DIR, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1