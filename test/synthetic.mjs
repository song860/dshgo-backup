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
import { backupLayout, projectKey, encodeSegment, defaultPersistentRoot, displayPath } from '../lib/core/paths.mjs'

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

test('export writes an archive and reports sessions', () => {
  const res = cli(['export'], SRC)
  assert.equal(res.ok, true)
  assert.equal(res.result.sessions, 4)
  assert.ok(existsSync(res.result.archive))
  assert.deepEqual(res.result.settings.sort(), ['AGENTS.md', 'dsh-go/ui.json'])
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

const archiveName = cli(['list'], SRC).result.archives[0].file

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
  const path = join(process.env.DSHGO_PERSISTENT_DIR, 'backups', archiveName)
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
  const res = cliFail(['verify', evilTar], SRC)
  assert.ok(res !== null, 'traversal archive must fail')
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
  const res = cli(['export-session', 'session-beta'], SRC)
  assert.equal(res.ok, true)
  const verify = cli(['verify', res.result.name], SRC)
  assert.equal(verify.result.sessions, 1)
})

test('a single-session archive restores on its own', () => {
  const exported = cli(['export-session', 'session-beta'], SRC).result
  const res = cli(['restore', exported.name], SRC)
  assert.equal(res.ok, true)
  assert.equal(res.result.report.sessions.length, 1, 'exactly one session must come back')
  const newId = res.result.report.sessions[0].newId
  assert.notEqual(newId, 'session-beta', 'restore must allocate a new id')
  const file = join(SRC, 'sessions', projectKey(CWD), newId, 'session.v4.jsonl.zstd')
  assert.equal(decodeLog(readFileSync(file), 'zstd').events.length, 3)
})

test('restore --session writes only the picked session', () => {
  const archive = cli(['export'], SRC).result.name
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
  const archive = cli(['export'], SRC).result.name
  const res = cliFail(['restore', archive, '--session', 'session-does-not-exist'], SRC)
  assert.ok(res !== null, 'unknown id must fail')
  assert.match(res.error, /归档里没有这些会话/)
})

test('--session on a subagent without its parent is refused', () => {
  const archive = cli(['export'], SRC).result.name
  const child = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const res = cliFail(['restore', archive, '--session', child], SRC)
  assert.ok(res !== null, 'orphan pick must fail')
  assert.match(res.error, /没有可恢复/)
})

test('--session with parent and child keeps the parent link', () => {
  const archive = cli(['export'], SRC).result.name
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

  const res = cli(['export'], home)
  const sidecar = JSON.parse(readFileSync(res.result.archive.replace(/\.tar$/, '.json'), 'utf8'))
  const byId = new Map(sidecar.manifest.sessions.map((item) => [item.originalId, item]))
  assert.equal(byId.get('session-titled').title, '备份方案讨论', 'title comes from the projection cache, trimmed')
  assert.equal(byId.get('session-untitled').title, null, 'no cache entry means no title')
  assert.equal(typeof byId.get('session-titled').createdAt, 'number', 'createdAt is recorded')
  assert.equal(byId.get('session-titled').createdAt, titled.header.createdAt)
  // no projection cache must never be backed up
  assert.equal(sidecar.manifest.files.some((file) => file.path.includes('session_projcache')), false)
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
  assert.equal(sidecar.manifest.totals.files, 1)
  assert.ok(sidecar.manifest.totals.bytes > 0)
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

rmSync(ROOT, { recursive: true, force: true })
rmSync(process.env.DSHGO_PERSISTENT_DIR, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1