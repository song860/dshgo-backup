#!/usr/bin/env node
// Synthetic end-to-end checks for the backup CLI. Never touches the real DSH_HOME.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { encodeLog, decodeLog } from '../lib/core/session.mjs'
import { DELIVERY, HISTORICAL_DELIVERY, loadSessionEngine } from '../lib/core/session-rewrite.mjs'
import { latestStatus } from '../lib/core/job.mjs'
import { FORMAT_VERSION, backupLayout, projectKey, encodeSegment, defaultPersistentRoot, displayPath } from '../lib/core/paths.mjs'
import { MAX_BUFFER, MAX_ENTRIES, archiveRootsFor, verifyArchiveShape } from '../lib/core/archive.mjs'
import { ALLOWED_PREFIXES, ARCHIVE_ROOTS, MAX_MANIFEST_BYTES, assertManifest, createManifest, finalizeManifest, isAllowedPath, prefixesForVersion, rootFilesForVersion, rootsForVersion, serializeManifest } from '../lib/core/manifest.mjs'
import { pruneStores, rebuildIndex, scanArchiveDir, sidecarSummary } from '../lib/core/report.mjs'
import { WORKSPACE_MAX_BYTES, WORKSPACE_MAX_FILES, checkEntryBudget, checkWorkspaceLimits, collectWorkspaceFiles, discoverWorkspaces, matchesSensitiveName, placeWorkspace, planWorkspaceTarget, restorableWorkspaceTarget, restoreWorkspaceFiles, selectWorkspacesForRestore, spaceNeeds } from '../lib/core/workspace.mjs'
import { allocateSafeName, collectPluginFiles, pluginBundleProblem, safePluginName } from '../lib/core/plugins.mjs'
import { PLUGIN_INSTALL_TIMEOUT_MS, compareDshVersions, parseDshVersion, satisfiesDshRange } from '../lib/core/plugin-restore.mjs'

const CLI = new URL('../bin/dshgo-backup.mjs', import.meta.url).pathname
const SOURCE_PLUGIN = fileURLToPath(new URL('..', import.meta.url))
// never touch the real /sdcard during tests
process.env.DSHGO_PERSISTENT_DIR = join(tmpdir(), `dshgo-persistent-${process.pid}`)
const ROOT = join(tmpdir(), `dshgo-backup-test-${process.pid}`)
// All child processes, including reduced runtime copies, get synthetic personal preferences.
process.env.HOME = join(ROOT, 'user-home')
mkdirSync(process.env.HOME, { recursive: true })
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
    stdio: 'pipe',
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
  backup,
  enginesDsh = '>=0.2.1-rc.2 <0.3.0-0 || ^0.3.0-rc.1',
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
  if (backup !== undefined) pkg.dshGo.backup = backup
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
const ENV_BIN = join(ROOT, 'env-bin')
mkdirSync(ENV_BIN, { recursive: true })
const ENV_LOG = join(ROOT, 'env-install.log')
for (const command of ['apt-mark', 'dpkg-query', 'apt-get', 'npm', 'python3']) {
  writeFileSync(join(ENV_BIN, command), String.raw`#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2);
const target = process.env.DSHGO_ENV_TARGET === '1';
if (args.includes('install')) {
  fs.appendFileSync(${JSON.stringify(ENV_LOG)}, JSON.stringify([${JSON.stringify(command)}, ...args]) + '\n');
  process.exit(process.env.DSHGO_ENV_INSTALL_FAIL === '1' ? 1 : 0);
}
if (process.env.DSHGO_ENV_PROBE_FAIL === ${JSON.stringify(command)}) process.exit(1);
const outputs = {
  'apt-mark': 'curl\n',
  'dpkg-query': target ? 'curl\t7.0\tinstalled\nauto-lib\t1.0\tinstalled\n' : 'curl\t8.0\tinstalled\nauto-lib\t1.0\tinstalled\n',
  npm: JSON.stringify({dependencies: target ? {} : {'demo-tool': {version:'1.2.3'}, npm: {version:'10.0.0'}}}),
  python3: target ? '' : 'Demo_Lib==2.0\n',
};
process.stdout.write(outputs[${JSON.stringify(command)}] || '');
`)
  chmodSync(join(ENV_BIN, command), 0o755)
}
process.env.PATH = `${ENV_BIN}:${process.env.PATH}`

for (const home of [SRC, DST]) {
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
}

const events = (n, tag) => Array.from({ length: n }, (_, seq) => JSON.stringify({
  type: 'user/message', seq, time: 1796000000000 + seq, surfaceOp: 'append',
  data: { id: `${tag}-${seq}`, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: tag }] },
}))
writeSession(SRC, { id: 'session-alpha', cwd: CWD, events: events(5, 'a') })
const seeded = events(3, 'b')
seeded[1] = JSON.stringify({ type: 'session/end-seed', seq: 1, time: 1796000000001, data: { inherited: true } })
writeSession(SRC, { id: 'session-beta', cwd: CWD, events: seeded, isSeeded: true })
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

function sessionGraph(tag, { badParent = false } = {}) {
  const source = freshHome(`graph-source-${tag}`)
  const parentId = `parent-${tag}`
  const childId = `child-${tag}`
  const time = 1796000000000
  const parentEvents = events(2, parentId)
  parentEvents[1] = JSON.stringify({
    type: 'subagent/catalog', seq: 1, time, data: { version: 1, childId, childCreatedAt: time, mode: badParent ? 'invalid' : 'unknown' },
  })
  const parent = writeSession(source, { id: parentId, cwd: CWD, events: parentEvents })
  writeSession(source, { id: childId, cwd: CWD, parentSession: parentId, origin: 'subagent', events: events(1, childId) })
  const home = freshHome(`graph-target-${tag}`)
  const name = placeArchive(home, cli(['export', '--with', 'sessions', '--no-mirror'], source))
  return { home, name, parentId, childId, parent }
}

function restoredLog(home, row) {
  return decodeLog(readFileSync(join(home, row.file)), row.file.endsWith('.zstd') ? 'zstd' : 'none')
}

// Fault injection stays inside the spawned CLI and only affects synthetic sessions.
function sessionFault(home, originalId, mode) {
  const file = join(home, `fault-${mode}.mjs`)
  writeFileSync(file, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { decodeLog } from ${JSON.stringify(pathToFileURL(join(SOURCE_PLUGIN, 'lib', 'core', 'session.mjs')).href)}
const write = fs.writeFileSync, link = fs.linkSync
const owns = (bytes) => decodeLog(bytes, 'zstd').events[0]?.includes(${JSON.stringify(originalId)})
fs.writeFileSync = function(path, data, ...args) {
  if (${JSON.stringify(mode)} === 'stage' && typeof path === 'number' && Buffer.isBuffer(data) && owns(data)) throw new Error('synthetic stage failure')
  return write.call(this, path, data, ...args)
}
fs.linkSync = function(source, target) {
  const isFixture = String(target).includes('/sessions/') && owns(fs.readFileSync(source))
  if (isFixture && ${JSON.stringify(mode)} === 'publish') throw new Error('synthetic publish failure')
  const result = link.call(this, source, target)
  if (isFixture && ${JSON.stringify(mode)} === 'interrupt') process.exit(87)
  return result
}
syncBuiltinESMExports()
`)
  return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` }
}

test('restore links the new child in its parent catalog and keeps the archived log unchanged', () => {
  const { home, name, parentId, childId, parent } = sessionGraph('catalog')
  const report = cli(['restore', name, '--session', `${parentId},${childId}`], home).result.report
  const p = report.sessions.find(({ originalId }) => originalId === parentId)
  const c = report.sessions.find(({ originalId }) => originalId === childId)
  assert.equal(restoredLog(home, c).header.parentSession, p.newId)
  assert.equal(JSON.parse(restoredLog(home, p).events[1]).data.childId, c.newId)
  assert.equal(p.catalogRewritten, 1)
  assert.deepEqual(report.relationshipIssues, [])
  assert.deepEqual(readFileSync(join(parent.dir, 'session.v4.jsonl.zstd')), parent.buffer)
})

test('restore reuses a verified earlier parent and rejects a stale ledger mapping', () => {
  const { home, name, parentId, childId } = sessionGraph('prior')
  const p = cli(['restore', name, '--session', parentId], home).result.report.sessions[0]
  const parent = readFileSync(join(home, p.file))
  const report = cli(['restore', name, '--session', childId], home).result.report
  const c = report.sessions[0]
  assert.equal(restoredLog(home, c).header.parentSession, p.newId)
  assert.ok(report.relationshipIssues.some(({ type }) => type === 'existing-parent-catalog'))
  assert.deepEqual(readFileSync(join(home, p.file)), parent)
  const fake = restoredLog(home, p)
  const wrongWatermark = JSON.stringify({
    type: DELIVERY, seq: 2, time: 1796000000002,
    data: { sessionId: parentId, sessionFormatVersion: 4, throughSeq: 0 },
  })
  writeFileSync(join(home, p.file), encodeLog({ ...fake, eventFrames: undefined, events: [...fake.events, wrongWatermark] }))
  assert.match(cliFail(['restore', name, '--session', childId, '--force'], home).error, /父会话未恢复/)
  fake.header.id = 'different-session'
  writeFileSync(join(home, p.file), encodeLog(fake))
  assert.match(cliFail(['restore', name, '--session', childId, '--force'], home).error, /父会话未恢复/)
  const orphan = cli(['restore', name, '--session', childId, '--force', '--allow-orphan'], home).result.report
  assert.equal(restoredLog(home, orphan.sessions[0]).header.parentSession, parentId)
  assert.ok(orphan.relationshipIssues.some(({ type }) => type === 'orphan'))
})

await testAsync('parent validation and staging failures skip the child and keep independent sessions', async () => {
  const engine = await loadSessionEngine()
  for (const mode of ['invalid', 'stage']) {
    if (mode === 'invalid' && !engine) continue
    const tag = `parent-${mode}`
    const { home, name, parentId, childId } = sessionGraph(tag, { badParent: mode === 'invalid' })
    const env = mode === 'stage' ? sessionFault(home, parentId, mode) : {}
    const report = cli(['restore', name], home, env).result.report
    assert.deepEqual(report.sessions.map(({ originalId }) => originalId), [`session-graph-source-${tag}`])
    assert.ok(report.failed.some(({ id }) => id === parentId))
    assert.ok(report.skipped.some(({ id }) => id === childId))
  }
})

test('failed child publication leaves its original catalog ID and reports the broken link', () => {
  const { home, name, parentId, childId } = sessionGraph('child-failure')
  const report = cli(['restore', name, '--session', `${parentId},${childId}`], home, sessionFault(home, childId, 'publish')).result.report
  const p = report.sessions[0]
  assert.equal(p.originalId, parentId)
  assert.equal(JSON.parse(restoredLog(home, p).events[1]).data.childId, childId)
  assert.ok(report.failed.some(({ id }) => id === childId))
  assert.ok(report.relationshipIssues.some(({ type, childId: id }) => type === 'catalog-child-unmapped' && id === childId))
  assert.equal(latestStatus(backupLayout(home)).state, 'partial')
})

test('retry recovers a published child after a process exit and reuses its reserved parent ID', () => {
  const { home, name, parentId, childId } = sessionGraph('interrupt')
  const args = ['restore', name, '--session', `${parentId},${childId}`]
  const env = sessionFault(home, childId, 'interrupt')
  assert.throws(() => cli(args, home, env), (error) => error.status === 87)
  const child = listRestored(home).find(({ log }) => log.header.parentSession !== undefined)
  assert.ok(child)
  const childFile = join(home, 'sessions', child.project, child.dir, 'session.v4.jsonl.zstd')
  const before = readFileSync(childFile)
  const report = cli(args, home).result.report
  assert.equal(report.sessions.length, 1)
  const p = report.sessions[0]
  assert.equal(p.newId, child.log.header.parentSession)
  assert.equal(JSON.parse(restoredLog(home, p).events[1]).data.childId, child.log.header.id)
  assert.deepEqual(readFileSync(childFile), before)
  assert.match(cliFail(args, home).error, /此前已恢复过/)
})

test('a failed final parent write retains the child and a forced retry completes the same group', () => {
  const { home, name, parentId, childId } = sessionGraph('pending-parent')
  const args = ['restore', name, '--session', `${parentId},${childId}`, '--force']
  const partial = cli(args, home, sessionFault(home, parentId, 'publish')).result.report
  assert.ok(partial.failed.some(({ id }) => id === parentId))
  const [child] = partial.sessions
  assert.equal(child.originalId, childId)
  const expectedParent = restoredLog(home, child).header.parentSession
  assert.ok(partial.relationshipIssues.some(({ type, parentId: id }) => type === 'pending-parent' && id === expectedParent))
  const retried = cli(args, home).result.report
  assert.equal(retried.sessions.length, 1)
  const [parent] = retried.sessions
  assert.equal(parent.newId, expectedParent)
  assert.equal(JSON.parse(restoredLog(home, parent).events[1]).data.childId, child.newId)
  assert.equal(listRestored(home).filter(({ log }) => log.header.parentSession === expectedParent).length, 1)
})

test('restore keeps the target plain encoding and verifies the new session', () => {
  const { home, name, parentId } = sessionGraph('plain')
  const session = listRestored(home)[0]
  const dir = join(home, 'sessions', session.project, session.dir)
  writeFileSync(join(dir, 'session.v4.jsonl'), encodeLog({ ...session.log, compression: 'none' }))
  const compressed = join(dir, 'session.v4.jsonl.zstd')
  assert.equal(compressed, join(home, 'sessions', projectKey(CWD), encodeSegment(session.log.header.id), 'session.v4.jsonl.zstd'))
  rmSync(compressed)
  const report = cli(['restore', name, '--session', parentId], home).result.report
  assert.deepEqual(report.compression, { source: 'zstd', target: 'none', remapped: true })
  const [copy] = report.sessions
  assert.ok(copy.file.endsWith('/session.v4.jsonl'))
  assert.equal(restoredLog(home, copy).header.id, copy.newId)
})

await testAsync('seeded restore repairs both sides of the cut and the engine can prepare a new request', async () => {
  const source = freshHome('attachment-source')
  const home = freshHome('attachment-target')
  const parentId = 'attachment-parent'
  const id = 'attachment-fork'
  const digest = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`
  const image = { type: 'image', attachment: { attachmentId: digest('missing pixels'), bytes: 14, mediaType: 'image/png', width: 1, height: 1 } }
  const missingFile = { type: 'file', attachment: { attachmentId: digest('missing file'), bytes: 12, name: '旧文件.txt' } }
  const readableFile = { type: 'file', attachment: { attachmentId: digest('present'), bytes: 7, name: '还在.txt' } }
  const sha = readableFile.attachment.attachmentId.slice(7)
  const alias = join(home, 'attachments', 'v1', 'files', sha.slice(0, 2), sha, readableFile.attachment.name)
  mkdirSync(dirname(alias), { recursive: true })
  writeFileSync(alias, 'present')
  const message = (seq, content) => {
    const event = JSON.parse(events(seq + 1, 'attachments')[seq])
    return { ...event, data: { ...event.data, content } }
  }
  const row = (seq, type, data) => ({ type, seq, time: 1796000000000 + seq, data })
  const inherited = [message(0, [image]), row(1, DELIVERY, { sessionId: parentId, sessionFormatVersion: 4, throughSeq: 0 })]
  const parent = writeSession(source, { id: parentId, cwd: CWD, events: inherited.map((event) => JSON.stringify(event)) })
  const fork = writeSession(source, { id, cwd: CWD, parentSession: parentId, isSeeded: true, events: [
    ...inherited,
    row(2, 'session/end-seed', { inherited: true }),
    message(3, [missingFile, image, readableFile]),
    row(4, 'image/offload', { targets: [{ seq: 0, imageIndexes: [0] }] }),
    row(5, DELIVERY, { sessionId: id, sessionFormatVersion: 4, throughSeq: 4 }),
  ].map((event) => JSON.stringify(event)) })
  const exp = cli(['export', '--with', 'sessions', '--no-mirror'], source)
  const name = placeArchive(home, exp)
  const archivePath = join(privateArchives(home), name)
  const archive = readFileSync(archivePath)
  const args = ['restore', name, '--session', `${parentId},${id}`]
  const report = cli(args, home).result.report
  const copy = report.sessions.find(({ originalId }) => originalId === id)
  const log = restoredLog(home, copy)
  const rows = log.events.map((line) => JSON.parse(line))
  assert.equal(copy.attachments.replaced, 3)
  assert.equal(copy.attachments.missing, 3)
  assert.equal(copy.attachments.readable, 1)
  assert.equal(copy.attachments.unique, 3)
  assert.equal(report.attachments.replaced, 4)
  assert.equal(report.attachments.unique, 3)
  assert.deepEqual(rows.map(({ seq }) => seq), [0, 1, 2, 3, 4, 5])
  assert.match(rows[0].data.content[0].text, /附件缺失/)
  assert.equal(rows[1].data.sessionId, parentId)
  assert.equal(rows[1].type, DELIVERY)
  assert.equal(rows[3].data.content[0].text, '[附件缺失：旧文件.txt]')
  assert.deepEqual(rows[3].data.content[2], readableFile)
  assert.equal(rows[4].type, 'plugin:dshgo-backup/image-offload')
  assert.equal(rows[5].type, HISTORICAL_DELIVERY)

  const engine = await loadSessionEngine()
  if (engine) {
    assert.equal(report.validation, 'dsh-v4')
    const require = createRequire(resolve(process.env.DSH_ROOT ?? '/opt/dsh', 'package.json'))
    const load = (name) => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href)
    const [{ DeepSeekAdapter }, { projectFilesToText }, { SessionLogDeepSeekService },
      { Context }, { DeepSeekLlmApiExtensionRegistry }] = await Promise.all([
      load('dsh-llm-deepseek'), load('dsh-llm'), load('dsh-session-log-deepseek'),
      load('cordis'), load('dsh-deepseek-llm-api-extensions'),
    ])
    const reader = engine.catalog.createRestore(log.header, { recovery: 'strict', validation: 'current' })
    for (const event of rows) reader.decodeRow(event)
    const artifact = reader.finish()
    const { restoreTestSession } = await import('./engine-session.mjs')
    const ctx = new Context()
    const session = await restoreTestSession(load, ctx, copy.newId, artifact)
    const projected = projectFilesToText(session.deriveMessages(), (ref) => {
      assert.deepEqual(ref, readableFile.attachment)
      return alias
    })
    assert.equal(artifact.inheritedEventCount, 2)
    assert.ok(projected.some(({ content }) => content.some(({ text }) => text?.includes('附件缺失'))))
    const bodies = []
    const fetch = globalThis.fetch
    const extensions = new DeepSeekLlmApiExtensionRegistry(ctx)
    ctx.provide('sessions', { get: (value) => value === copy.newId ? session : undefined })
    new SessionLogDeepSeekService(ctx, { enabled: { get: () => true }, maxBytes: 1024 * 1024 })
    const adapter = new DeepSeekAdapter({
      // Exercise official endpoint log preparation with a mocked transport only.
      prepareExtensions: (request) => extensions.prepare({ ...request, hostname: 'api.deepseek.com' }),
      resolveAttachments: () => ({ readImageRequest() { throw new Error('missing attachment must not reach the request') } }),
      resolveAuth: () => ({ headers: {} }), resolveUserId: () => 'synthetic',
    })
    const testModel = 'synthetic-vision'
    try {
      globalThis.fetch = async (url, init) => {
        assert.match(url, /^https:\/\/fixture\.invalid\//)
        assert.equal(init.headers['x-deepseek-harness-session-id'], copy.newId)
        bodies.push(JSON.parse(init.body))
        const reply = [
          { type: 'message_start', message: {} },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Synthetic reply' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
          { type: 'message_stop' },
        ]
        return new Response(reply.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const request = adapter.request({ provider: 'fixture', model: testModel, messages: projected, sessionId: copy.newId }, {
          baseURL: 'https://fixture.invalid', models: [{ id: testModel, inputModalities: ['text', 'image'] }],
          defaults: { thinking: 'disabled' }, maxTokens: 128, filePolicy: {}, filesApiTimeoutMs: 1000,
        }, new AbortController().signal, () => {})
        for await (const _chunk of request) { /* synthetic response */ }
      }
    } finally { globalThis.fetch = fetch }
    assert.equal(bodies.length, 2)
    const [first, second] = bodies
    assert.ok(first.messages.flatMap(({ content }) => content).some(({ text }) => text?.includes('附件缺失')))
    assert.equal(first.dsh_session_log.session.id, copy.newId)
    assert.equal(first.dsh_session_log.afterSeq, -1)
    assert.equal(second.dsh_session_log.afterSeq, first.dsh_session_log.throughSeq)
  }

  const dry = cli([...args, '--force', '--no-repair-attachments'], home).result.report
  const untouched = restoredLog(home, dry.sessions.find(({ originalId }) => originalId === id))
  assert.equal(dry.attachments.replaced, 0)
  assert.equal(dry.attachments.missing, 4)
  assert.deepEqual(JSON.parse(untouched.events[0]).data.content, [image])
  assert.equal(JSON.parse(untouched.events[4]).type, 'image/offload')
  assert.deepEqual(readFileSync(join(parent.dir, 'session.v4.jsonl.zstd')), parent.buffer)
  assert.deepEqual(readFileSync(join(fork.dir, 'session.v4.jsonl.zstd')), fork.buffer)
  assert.deepEqual(readFileSync(archivePath), archive)
  assert.equal(readFileSync(alias, 'utf8'), 'present')
})

// --- 7.9 attachment payload -------------------------------------------------

const attachmentDigest = (bytes) => createHash('sha256').update(bytes).digest('hex')

function emptyHome(name) {
  const home = join(ROOT, name)
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'AGENTS.md'), '# agents\n')
  return home
}

function putAttachment(home, kind, bytes, name) {
  const digest = attachmentDigest(bytes)
  const path = join(home, 'attachments', 'v1', kind, digest.slice(0, 2), digest, ...(name ? [name] : []))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  return { digest, path, size: bytes.length }
}

function attachmentMessage(id, content) {
  return JSON.stringify({
    type: 'user/message', seq: 0, time: 1796000000000, surfaceOp: 'append',
    data: { id, role: 'user', source: { kind: 'human' }, content },
  })
}

test('attachments follow the selected sessions and are restored before placeholder repair', () => {
  const source = emptyHome('attach-payload-source')
  // real 1x1 PNGs: the installed image reader validates the restored metadata
  const pngA = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
  const pngB = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64')
  const imageA = putAttachment(source, 'objects', pngA)
  const fileA = putAttachment(source, 'files', Buffer.from('file A body'), '报告.txt')
  const imageB = putAttachment(source, 'objects', pngB)
  const image = (bytes, digest) => ({ type: 'image', attachment: {
    attachmentId: `sha256:${digest}`, bytes, mediaType: 'image/png', width: 1, height: 1,
  } })
  const file = (bytes, digest, name) => ({ type: 'file', attachment: { attachmentId: `sha256:${digest}`, bytes, name } })
  writeSession(source, {
    id: 'session-attach-one', cwd: CWD, events: [attachmentMessage('m1', [
      image(imageA.size, imageA.digest), file(fileA.size, fileA.digest, '报告.txt'),
    ])],
  })
  writeSession(source, {
    id: 'session-attach-two', cwd: CWD, events: [attachmentMessage('m2', [image(imageB.size, imageB.digest)])],
  })

  const exp = cli(['export', '--with', 'sessions,attachments', '--no-mirror'], source)
  assert.equal(exp.result.attachments.count, 3)
  assert.equal(exp.result.attachments.missing, 0)
  assert.equal(exp.result.attachments.bytes, imageA.size + fileA.size + imageB.size)
  const manifest = archiveManifest(exp.result.archive)
  assert.equal(manifest.formatVersion, 3)
  assert.equal(manifest.attachments.length, 3)
  assert.equal(manifest.contains.attachments, 3)
  const bySession = new Map(manifest.sessions.map((entry) => [entry.originalId, entry]))
  assert.equal(bySession.get('session-attach-one').attachmentIds.length, 2)
  assert.equal(bySession.get('session-attach-one').missingAttachments, 0)
  assert.equal(bySession.get('session-attach-two').attachmentIds.length, 1)
  const members = tarMembers(exp.result.archive)
  assert.ok(members.includes(`attachments/objects/${imageA.digest.slice(0, 2)}/${imageA.digest}`))
  assert.ok(members.includes(`attachments/files/${fileA.digest.slice(0, 2)}/${fileA.digest}/报告.txt`))
  assert.ok(members.includes(`attachments/objects/${imageB.digest.slice(0, 2)}/${imageB.digest}`))
  const verified = cli(['verify', exp.result.name], source)
  assert.equal(verified.result.attachments, 3)

  const target = emptyHome('attach-payload-target')
  const name = placeArchive(target, exp)
  const restored = cli(['restore', name, '--with', 'sessions,attachments', '--session', 'session-attach-one'], target)
  assert.equal(restored.result.report.attachmentFiles.restored, 2)
  assert.equal(restored.result.report.attachmentFiles.failed, 0)
  assert.deepEqual(readFileSync(join(target, 'attachments', 'v1', 'objects', imageA.digest.slice(0, 2), imageA.digest)), pngA)
  assert.equal(readFileSync(join(target, 'attachments', 'v1', 'files', fileA.digest.slice(0, 2), fileA.digest, '报告.txt'), 'utf8'), 'file A body')
  assert.equal(existsSync(join(target, 'attachments', 'v1', 'objects', imageB.digest.slice(0, 2), imageB.digest)), false, 'the unselected session keeps its attachment back')
  const copy = restored.result.report.sessions[0]
  const rows = restoredLog(target, copy).events.map((line) => JSON.parse(line))
  assert.deepEqual(rows[0].data.content[0], image(imageA.size, imageA.digest), 'a restored attachment is not replaced by a placeholder')

  const second = cli(['restore', name, '--with', 'sessions,attachments', '--session', 'session-attach-two'], target)
  assert.equal(second.result.report.attachmentFiles.restored, 1)
  assert.equal(existsSync(join(target, 'attachments', 'v1', 'objects', imageB.digest.slice(0, 2), imageB.digest)), true)

  // a local file with different content is kept, reported per attachment
  const local = join(target, 'attachments', 'v1', 'files', fileA.digest.slice(0, 2), fileA.digest, '报告.txt')
  writeFileSync(local, Buffer.from('LOCAL DIFF'))
  const conflict = cli(['restore', name, '--with', 'sessions,attachments', '--session', 'session-attach-one', '--force'], target)
  assert.equal(conflict.result.report.attachmentFiles.conflicts, 1)
  assert.equal(conflict.result.report.attachmentFiles.restored, 0)
  assert.ok(conflict.result.report.attachmentFiles.rows.some((row) => row.action === 'conflict' && row.name === '报告.txt'))
  assert.equal(readFileSync(local, 'utf8'), 'LOCAL DIFF')
})

test('a missing attachment is counted, does not fail the export, and restores as a placeholder', () => {
  const source = emptyHome('attach-missing-source')
  const gone = { type: 'file', attachment: { attachmentId: `sha256:${'f'.repeat(64)}`, bytes: 3, name: '丢失.txt' } }
  writeSession(source, { id: 'session-attach-missing', cwd: CWD, events: [attachmentMessage('m1', [gone])] })
  const exp = cli(['export', '--with', 'sessions,attachments', '--no-mirror'], source)
  assert.equal(exp.result.attachments.count, 0)
  assert.equal(exp.result.attachments.missing, 1)
  assert.ok(exp.result.warnings.some((warning) => warning.includes('找不到') || warning.includes('不可读')))
  const manifest = archiveManifest(exp.result.archive)
  assert.deepEqual(manifest.attachments, [])
  assert.equal(manifest.sessions[0].missingAttachments, 1)
  assert.equal(latestStatus(backupLayout(source)).state, 'partial')

  const target = emptyHome('attach-missing-target')
  const name = placeArchive(target, exp)
  const restored = cli(['restore', name, '--with', 'sessions,attachments'], target)
  const rows = restoredLog(target, restored.result.report.sessions[0]).events.map((line) => JSON.parse(line))
  assert.match(rows[0].data.content[0].text, /附件缺失/)
})

test('the attachment byte cap is enforced before the archive is written', () => {
  const source = emptyHome('attach-cap-source')
  const image = putAttachment(source, 'objects', Buffer.from('cap image bytes'))
  const block = { type: 'image', attachment: {
    attachmentId: `sha256:${image.digest}`, bytes: image.size, mediaType: 'image/png', width: 1, height: 1,
  } }
  writeSession(source, { id: 'session-attach-cap', cwd: CWD, events: [attachmentMessage('m1', [block])] })
  const archives = () => existsSync(privateArchives(source))
    ? readdirSync(privateArchives(source)).filter((entry) => entry.endsWith('.tar')) : []
  const before = new Set(archives())
  const failed = cliFail(['export', '--with', 'sessions,attachments', '--attachments-max-bytes', String(image.size - 1), '--no-mirror'], source)
  assert.equal(failed.exitCode, 3)
  assert.match(failed.error, /超过上限/)
  const after = archives()
  assert.deepEqual(after, [...before], 'no archive may be produced')
  const bad = cliFail(['export', '--with', 'sessions,attachments', '--attachments-max-bytes', '10MB', '--no-mirror'], source)
  assert.equal(bad.exitCode, 3)
  assert.match(bad.error, /非负整数/)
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
  const out = execFileSync(process.execPath, [CLI, 'export', '--dsh-home', home, '--with', 'sessions,settings,engine', '--json'], {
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
    stdio: 'pipe',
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
    stdio: 'pipe',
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
    stdio: 'pipe',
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
    stdio: 'pipe',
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
    stdio: 'pipe',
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
  assert.equal(FORMAT_VERSION, 3)
  // v1 archives predate workspace/; v2 predates attachments/; v3 has both
  assert.deepEqual(rootsForVersion(1), ['sessions', 'settings', 'plugins'])
  assert.deepEqual(rootsForVersion(2), ['sessions', 'settings', 'workspace', 'plugins'])
  assert.deepEqual(rootsForVersion(3), ['sessions', 'settings', 'workspace', 'plugins', 'attachments', 'plugin-data'])
  assert.deepEqual(rootFilesForVersion(1), [])
  assert.deepEqual(rootFilesForVersion(3), ['environment.json'])
  assert.throws(() => rootsForVersion(4), /不支持/)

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
  assert.equal(isAllowedPath('attachments/objects/aa/x', 2), false)

  // v3 adds the attachments/ prefix and the exact environment.json root file.
  const objectPath = `attachments/objects/ab/${'a'.repeat(64)}`
  const v3Entries = [
    { name: 'manifest.json', type: '-', directory: false },
    ...rootsForVersion(3).map((root) => ({ name: root, type: 'd', directory: true })),
    { name: 'attachments/objects', type: 'd', directory: true },
    { name: objectPath, type: '-', directory: false },
    { name: 'environment.json', type: '-', directory: false },
  ]
  const v3Manifest = { formatVersion: 3, files: [{ path: objectPath }, { path: 'environment.json' }] }
  const acceptedV3 = verifyArchiveShape(v3Entries, v3Manifest)
  assert.ok(acceptedV3.roots.includes('attachments'))
  assert.ok(acceptedV3.roots.includes('environment.json'))
  assert.equal(isAllowedPath('attachments/objects/aa/x', 3), true)
  assert.equal(isAllowedPath('environment.json', 3), true)
  assert.equal(isAllowedPath('environment.json/x', 3), false)
  for (const bad of [
    { name: 'environment.json', type: 'd', directory: true },
    { name: 'environment.json/x', type: '-', directory: false },
    { name: 'environment.json.bak', type: '-', directory: false },
    { name: 'attachments-extra/x', type: '-', directory: false },
  ]) {
    assert.throws(() => verifyArchiveShape([...v3Entries, bad], v3Manifest), /白名单|目录/, JSON.stringify(bad))
  }

  // the export list is derived from the same roots: only existing dirs are passed to tar
  const staging = join(ROOT, 'whitelist-staging')
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(join(staging, 'sessions'), { recursive: true })
  mkdirSync(join(staging, 'workspace'), { recursive: true })
  mkdirSync(join(staging, 'attachments'), { recursive: true })
  writeFileSync(join(staging, 'environment.json'), '{}')
  assert.deepEqual(archiveRootsFor(staging), ['manifest.json', 'sessions', 'workspace', 'attachments', 'environment.json'])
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

test('import reuses an identical private copy and requires --force for a conflict', () => {
  const home = freshHome('importforce')
  const exp = cli(['export', '--settings', 'none'], home)
  const name = exp.result.name
  cli(['import', name], home)
  const first = readFileSync(join(privateArchives(home), name))
  const reused = cli(['import', name], home)
  assert.equal(reused.result.imported, false)
  assert.equal(reused.result.alreadyPrivate, true)
  assert.equal(reused.result.attempts, undefined, 'reuse must not copy another full archive')
  assert.deepEqual(readFileSync(join(privateArchives(home), name)), first)
  writeFileSync(join(privateArchives(home), name), 'different archive')
  const refused = cliFail(['import', name], home)
  assert.match(refused.error, /同名/)
  assert.equal(readFileSync(join(privateArchives(home), name), 'utf8'), 'different archive')
  const forced = cli(['import', name, '--force'], home)
  assert.equal(forced.result.imported, true)
  assert.deepEqual(readFileSync(join(privateArchives(home), name)), first)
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
  assert.equal(existsSync(join(privateArchives(home), name)), false, 'automatic import is task-owned, not permanent')
  assert.equal(existsSync(res.result.report.archive), false, 'task copy is cleaned after success')
  assert.ok(existsSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups', name)))
  assert.deepEqual(readdirSync(backupLayout(home).tmp).filter((name) => name.startsWith('import-')), [])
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

// 7.4: every restore failure belongs to its real job and phase.
for (const [name, args, phase, pattern] of [
  ['missing', ['restore', 'dshgo-backup-missing.tar'], 'resolve', /找不到归档/],
  ['arguments', ['restore', 'unused.tar', '--all', '--settings-only'], 'arguments', /不能一起用/],
  ['parse', ['restore', 'unused.tar', '--sesion', 'all'], 'arguments', /未知参数/],
]) {
  test(`restore records ${name} failures in a prequeued panel job`, () => {
    const home = freshHome(`visible-${name}`)
    const layout = backupLayout(home)
    const id = `panel-${name}`
    mkdirSync(join(layout.jobs, id), { recursive: true })
    writeFileSync(join(layout.jobs, id, 'status.json'), JSON.stringify({ id, kind: 'restore', state: 'queued' }))
    const result = cliFail([...args, '--job', id], home)
    assert.match(result.error, pattern)
    const status = JSON.parse(readFileSync(join(layout.jobs, id, 'status.json'), 'utf8'))
    assert.equal(status.state, 'failed')
    assert.equal(status.phase, phase)
    assert.match(status.error, pattern)
    assert.ok(status.finishedAt)
  })
}

test('restore reports corrupt shared tar during import and never leaves queued', () => {
  const home = freshHome('visible-bad-tar')
  const name = 'dshgo-backup-visible-bad.tar'
  mkdirSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups'), { recursive: true })
  writeFileSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups', name), 'not a tar')
  assert.ok(cliFail(['restore', name, '--recover-shared', '--job', 'bad-tar'], home))
  const status = latestStatus(backupLayout(home))
  assert.equal(status.state, 'failed')
  assert.equal(status.phase, 'import')
  assert.match(status.error, /tar|归档/i)
  assert.ok(status.finishedAt)
})

test('restore cannot take over an old lock while its owner is alive or touch import staging', () => {
  const home = freshHome('visible-lock')
  const layout = backupLayout(home)
  mkdirSync(layout.jobs, { recursive: true })
  const lock = JSON.stringify({ pid: process.pid, jobId: 'owner', startedAt: '2000-01-01T00:00:00Z' })
  writeFileSync(join(layout.jobs, 'lock'), lock)
  mkdirSync(layout.archives, { recursive: true })
  const part = join(layout.archives, 'dshgo-backup-locked.tar.part')
  writeFileSync(part, 'owner staging')
  const result = cliFail(['restore', 'dshgo-backup-locked.tar', '--recover-shared', '--job', 'contender'], home)
  assert.match(result.error, /任务.*运行|任务锁/)
  const status = latestStatus(layout)
  assert.equal(status.state, 'failed')
  assert.equal(status.phase, 'lock')
  assert.equal(readFileSync(part, 'utf8'), 'owner staging')
  assert.equal(readFileSync(join(layout.jobs, 'lock'), 'utf8'), lock)
})

test('restore reports corrupt private tar in verify phase', () => {
  const home = freshHome('visible-private-tar')
  mkdirSync(privateArchives(home), { recursive: true })
  const name = 'dshgo-backup-visible-private.tar'
  writeFileSync(join(privateArchives(home), name), 'not a tar')
  assert.ok(cliFail(['restore', name, '--job', 'private-tar'], home))
  const status = latestStatus(backupLayout(home))
  assert.equal(status.state, 'failed')
  assert.equal(status.phase, 'verify')
  assert.ok(status.finishedAt)
})

test('a plugin selection typo fails before any session is written', () => {
  // 7.11 moved explicit selections into the pre-write checks: a name the archive
  // does not have costs nothing instead of leaving restored sessions behind
  const home = freshHome('visible-partial')
  const exp = cli(['export', '--with', 'sessions'], home)
  const name = placeArchive(home, exp)
  const before = countSessions(home)
  const result = cliFail(['restore', name, '--plugins', 'nonexistent-plugin', '--job', 'late-failure'], home)
  assert.ok(result)
  const status = latestStatus(backupLayout(home))
  assert.equal(status.state, 'failed')
  assert.equal(status.failedPhase, 'plan')
  assert.equal(countSessions(home), before, 'pre-write validation wrote no session')
  assert.ok(status.finishedAt)
})

// 7.5: copy fallback and task-owned import lifecycle.
function importFault(home, mode) {
  const file = join(home, `import-fault-${mode}.mjs`)
  writeFileSync(file, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const copy = fs.copyFileSync, read = fs.readFileSync, streamRead = fs.read
fs.copyFileSync = function(source, target, ...args) {
  const result = copy.call(this, source, target, ...args)
  if (String(target).endsWith('/archive.part')) {
    if (${JSON.stringify(mode)} === 'interrupt') process.exit(87)
    fs.writeFileSync(target, 'short copy')
  }
  return result
}
fs.readFileSync = function(path, ...args) {
  if (String(path).endsWith('.tar') || String(path).endsWith('/archive.part')) {
    fs.writeFileSync(${JSON.stringify(join(home, 'whole-archive-read'))}, 'attempted')
    throw new Error('whole archive read forbidden')
  }
  return read.call(this, path, ...args)
}
fs.read = function(fd, buffer, offset, length, ...args) {
  if (length > 256 * 1024) throw new Error('unbounded stream read')
  return streamRead.call(this, fd, buffer, offset, length, ...args)
}
syncBuiltinESMExports()
`)
  return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` }
}

test('shared restore streams after a short copy without whole-archive reads', () => {
  const home = freshHome('import-fallback')
  const exp = cli(['export', '--with', 'sessions'], home)
  const result = cli(['restore', exp.result.name, '--recover-shared', '--job', 'copy-fallback'], home, importFault(home, 'short'))
  assert.ok(result.result.report.sessions.length > 0)
  const status = latestStatus(backupLayout(home))
  assert.equal(status.importDiagnostics.attempts.length, 2)
  assert.equal(status.importDiagnostics.attempts[1].method, 'stream')
  assert.equal(existsSync(join(home, 'whole-archive-read')), false, 'no attempted whole-archive read, even if errors would be swallowed')
  assert.deepEqual(readdirSync(backupLayout(home).tmp), [])
})

for (const keep of [false, true]) {
  test(`bad tar retries twice and ${keep ? 'retains requested diagnostic' : 'cleans temporary copy'}`, () => {
    const home = freshHome(`import-bad-${keep}`), layout = backupLayout(home)
    const name = `dshgo-backup-20261211-11000${keep ? '1' : '0'}.tar`
    const shared = join(process.env.DSHGO_PERSISTENT_DIR, 'backups', name)
    mkdirSync(dirname(shared), { recursive: true })
    const secret = 'PRIVATE_ARCHIVE_HEADER_MUST_NOT_LEAK'
    writeFileSync(shared, secret.repeat(50))
    const result = cliFail(['restore', name, '--recover-shared', '--job', 'bad-copy', ...(keep ? ['--keep-failed-import'] : [])], home)
    assert.match(result.error, /源归档无法读取（2 次）/)
    const status = latestStatus(layout)
    assert.equal(status.phase, 'import')
    assert.equal(status.importDiagnostics.attempts.length, 2)
    assert.ok(!JSON.stringify(status).includes(secret))
    assert.ok(!result.error.includes(secret))
    assert.equal(readFileSync(shared, 'utf8'), secret.repeat(50))
    if (keep) {
      assert.ok(existsSync(status.retainedImport))
      assert.equal(statSync(status.retainedImport).mode & 0o777, 0o600)
      assert.deepEqual(readdirSync(dirname(status.retainedImport)).sort(), ['archive.part', 'owner.json'])
    } else assert.deepEqual(readdirSync(layout.tmp), [])
    assert.equal(existsSync(join(layout.archives, name)), false)
  })
}

test('invalid manifest does not expose parser content fragments in import errors', () => {
  const home = freshHome('import-manifest-privacy')
  const exp = cli(['export', '--with', 'sessions', '--no-mirror'], home)
  const marker = 'PRIVATE_MANIFEST_TEXT'
  const evil = repackArchive(exp.result.archive, (dir) => writeFileSync(join(dir, 'manifest.json'), marker))
  const target = freshHome('import-manifest-target')
  const shared = join(process.env.DSHGO_PERSISTENT_DIR, 'backups', exp.result.name)
  mkdirSync(dirname(shared), { recursive: true }); copyFileSync(evil, shared)
  const result = cliFail(['import', exp.result.name], target)
  assert.match(result.error, /manifest.json 无法解析/)
  assert.ok(!JSON.stringify(result).includes(marker))
  assert.ok(!JSON.stringify(latestStatus(backupLayout(target))).includes(marker))
  assert.deepEqual(readdirSync(backupLayout(target).tmp), [])
})

test('payload corruption is rejected before restore writes and temporary import is cleaned', () => {
  const home = freshHome('import-payload')
  const exp = cli(['export', '--with', 'sessions', '--no-mirror'], home)
  const evil = repackArchive(exp.result.archive, (dir) => {
    const manifest = assertManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')))
    writeFileSync(join(dir, manifest.files[0].path), 'corrupt payload')
  })
  const target = freshHome('import-payload-target')
  const shared = join(process.env.DSHGO_PERSISTENT_DIR, 'backups', exp.result.name)
  mkdirSync(dirname(shared), { recursive: true }); copyFileSync(evil, shared)
  const result = cliFail(['restore', exp.result.name, '--recover-shared'], target)
  assert.match(result.error, /归档校验失败/)
  assert.equal(latestStatus(backupLayout(target)).phase, 'verify')
  assert.deepEqual(readdirSync(backupLayout(target).tmp), [])
  assert.ok(existsSync(shared))
})

for (const keep of [false, true]) {
  test(`next locked operation reclaims interrupted import (keep=${keep})`, () => {
    const home = freshHome(`import-interrupt-${keep}`), layout = backupLayout(home)
    const exp = cli(['export', '--with', 'sessions'], home)
    const args = ['restore', exp.result.name, '--recover-shared', '--job', 'interrupted', ...(keep ? ['--keep-failed-import'] : [])]
    assert.throws(() => cli(args, home, importFault(home, 'interrupt')))
    const stage = join(layout.tmp, 'import-interrupted')
    assert.ok(existsSync(join(stage, 'archive.part')))
    cli(['import', exp.result.name], home)
    assert.equal(existsSync(stage), keep)
    assert.ok(existsSync(join(layout.archives, exp.result.name)), 'explicit import is persistent')
    cli(['restore', exp.result.name, '--recover-shared'], home)
    assert.ok(existsSync(join(layout.archives, exp.result.name)), 'reuse does not clean explicit imports')
    assert.ok(existsSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups', exp.result.name)))
  })
}

test('explicit import honors the live single-writer lock', () => {
  const home = freshHome('import-lock'), layout = backupLayout(home)
  const exp = cli(['export', '--with', 'sessions'], home)
  writeFileSync(join(layout.jobs, 'lock'), JSON.stringify({ pid: process.pid, jobId: 'live-owner' }))
  assert.match(cliFail(['import', exp.result.name], home).error, /任务.*运行/)
  assert.deepEqual(readdirSync(layout.tmp), [])
  assert.equal(existsSync(join(layout.archives, exp.result.name)), false)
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
  // the helper's job is the pre-0.2.0 shape: no attachments/ payload
  manifest.formatVersion = 2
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
    ['unknown archive version', (m) => { m.formatVersion = 4 }, /不支持的归档版本/],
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
  assert.equal(manifest.formatVersion, 3)
  assert.ok(manifest.files.length > 0)
  for (const entry of manifest.files) assert.equal(entry.length, 3, `expected a tuple, got ${JSON.stringify(entry)}`)
  assert.deepEqual(manifest.workspaces, [], 'no workspace exported yet')
  assert.deepEqual(manifest.plugins, [])
  assert.deepEqual(manifest.attachments, [], 'attachments are opt-in')
  assert.equal(manifest.contains.workspaces, 0)
  assert.equal(manifest.contains.plugins, 0)
  assert.equal(manifest.contains.attachments, 0)
  const verified = cli(['verify', exp.result.name], home)
  assert.equal(verified.result.formatVersion, 3)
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

/** Rewrite an archive manifest into the pre-7.9 shape (v2, no attachments). */
function repackAsV2(sourceArchive) {
  return repackArchive(sourceArchive, (dir) => {
    const file = join(dir, 'manifest.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.formatVersion = 2
    delete manifest.attachments
    manifest.contains.attachments = 0
    for (const session of manifest.sessions) {
      delete session.attachmentIds
      delete session.missingAttachments
      delete session.inheritedEventCount
    }
    writeFileSync(file, JSON.stringify(manifest, null, 2))
  })
}

test('a v2 archive from the previous format still verifies and restores under 0.2.0', () => {
  const home = freshHome('v2compat')
  const exp = cli(['export', '--with', 'sessions', '--settings', 'none', '--no-mirror'], home)
  assert.deepEqual(archiveManifest(exp.result.archive).attachments, [])
  const v2 = repackAsV2(exp.result.archive)
  const verified = cli(['verify', v2], home)
  assert.equal(verified.ok, true)
  assert.equal(verified.result.formatVersion, 2)
  assert.equal(verified.result.sessions, 1)
  const name = placeInPrivate(home, v2, 'dshgo-backup-20261210-151516.tar')
  const restored = cli(['restore', name], home)
  assert.equal(restored.ok, true)
  assert.equal(restored.result.report.sessions.length, 1)
  assert.equal(restored.result.report.attachmentFiles, null)
})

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
  assert.ok(plugins.result.warnings.some((line) => line.includes('没有可备份的插件或预设')))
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

test('7.8 preferences roundtrip uses isolated HOME, snapshots existing files and rollback', () => {
  const source = freshHome('preferences-source'), target = freshHome('preferences-target')
  const personalSource = join(ROOT, 'personal-source'), personalTarget = join(ROOT, 'personal-target')
  mkdirSync(join(personalSource, '.agents'), { recursive: true })
  mkdirSync(join(personalTarget, '.agents'), { recursive: true })
  writeFileSync(join(personalSource, '.agents/AGENTS.md'), 'synthetic preference')
  writeFileSync(join(personalSource, '.agents/AGENTS.local.md'), 'synthetic local')
  writeFileSync(join(personalTarget, '.agents/AGENTS.md'), 'existing preference')
  const exp = cli(['export', '--with', 'preferences', '--no-mirror'], source, { HOME: personalSource })
  assert.equal(exp.result.sessions, 0)
  assert.deepEqual(exp.result.pendingKinds, [])
  assert.deepEqual(archiveManifest(exp.result.archive).settings.map(x => x.base), ['home', 'home'])
  const name = placeArchive(target, exp)
  const result = cli(['restore', name, '--with', 'preferences'], target, { HOME: personalTarget })
  assert.equal(result.result.report.sessions.length, 0)
  assert.equal(result.result.summary.restored, 2)
  const row = result.result.report.settings.find(x => x.key === 'agents-home')
  assert.equal(row.backupSaved, true)
  assert.equal(readFileSync(row.previous, 'utf8'), 'existing preference')
  assert.equal(readFileSync(join(personalTarget, '.agents/AGENTS.md'), 'utf8'), 'synthetic preference')
  cli(['rollback', result.result.report.restoreId], target, { HOME: personalTarget })
  assert.equal(readFileSync(join(personalTarget, '.agents/AGENTS.md'), 'utf8'), 'existing preference')
})

test('7.8 every export selection sanitizes credentials before shared archive, sidecar and job writes', () => {
  const home = workspaceHome('engine-privacy', [makeWorkspace('engine-privacy-ws')])
  const personal = join(ROOT, 'privacy-personal')
  mkdirSync(join(personal, '.agents'), { recursive: true })
  const secret = 'sk-SYNTHETIC7_8Credentials123456'
  writeFileSync(join(personal, '.agents/AGENTS.md'), `token: ${secret}`)
  writeFileSync(join(home, '.credentials.yaml'), `secret: ${secret}`)
  writeFileSync(join(home, 'cordis.patch.yml'), `# ${secret}\n- id: llm-pi-ai\n  config:\n    providers:\n      sample:\n        apiKeyEnv: SAMPLE_API_KEY\n        headers: {Authorization: '${secret}'}\n        models: [{id: example-model}]\n`)
  writeFileSync(join(home, 'mcp-servers.json'), JSON.stringify({ mcpServers: { example: { command: 'node', args: ['server.js'], env: { API_KEY: secret } } } }))
  const shared = join(ROOT, 'privacy-shared')
  const env = { HOME: personal, DSHGO_PERSISTENT_DIR: shared }
  let finalExport
  for (const flags of [['--preset', 'full'], ['--with', 'sessions,settings,engine,preferences'], ['--with', 'engine,preferences'], ['--settings', 'root-patch,mcp,agents-home']]) {
    const exp = cli(['export', ...flags], home, env)
    assert.ok(exp.result.privacyNotice.includes('未加密'))
    assert.equal(exp.result.settingsSkipped.find(x => x.key === 'agents-home').action, 'skipped')
    const manifest = archiveManifest(exp.result.archive)
    assert.equal(manifest.settings.some(x => x.key === 'agents-home'), false)
    assert.equal(manifest.files.some(x => (x.path ?? x[0]).includes('credentials')), false)
    assert.equal(readFileSync(exp.result.archive).includes(Buffer.from(secret)), false)
    assert.equal(readFileSync(exp.result.archive.replace(/\.tar$/, '.json'), 'utf8').includes(secret), false)
    assert.equal(JSON.stringify(exp).includes(secret), false)
    const status = latestStatus(backupLayout(home))
    assert.equal(JSON.stringify(status).includes(secret), false)
    assert.equal(status.state, 'partial', 'unsafe preference is an explicit partial backup')
    assert.equal(manifest.settings.filter(x => x.sanitized).length, 2)
    finalExport = exp
  }
  const restored = freshHome('engine-privacy-restored')
  const name = placeArchive(restored, finalExport)
  const gated = cli(['restore', name, '--with', 'engine'], restored, { HOME: personal })
  assert.equal(gated.result.report.settings.every(x => x.action === 'skipped'), true)
  assert.equal(existsSync(join(restored, 'cordis.patch.yml')), false)
  const result = cli(['restore', name, '--with', 'engine', '--allow-engine'], restored, { HOME: personal })
  assert.equal(result.result.summary.restored, 2)
  assert.ok(readFileSync(join(restored, 'cordis.patch.yml'), 'utf8').includes('SAMPLE_API_KEY'))
  assert.ok(!readFileSync(join(restored, 'cordis.patch.yml'), 'utf8').includes(secret))
})

test('7.8 explicit keys override groups and unknown keys fail before creating jobs', () => {
  const home = freshHome('settings-key-selection')
  const exp = cli(['export', '--with', 'preferences', '--settings', 'agents', '--no-mirror'], home)
  assert.deepEqual(archiveManifest(exp.result.archive).settings.map(x => x.key), ['agents'])
  const target = freshHome('settings-key-target'), name = placeArchive(target, exp)
  writeFileSync(join(target, 'AGENTS.md'), 'local')
  const restored = cli(['restore', name, '--with', 'preferences', '--settings', 'agents'], target)
  assert.equal(restored.result.summary.restored, 1)
  const empty = join(ROOT, 'settings-invalid-key')
  assert.equal(cliFail(['export', '--settings', 'not-a-key'], empty).exitCode, 3)
  assert.equal(cliFail(['restore', name, '--settings', 'not-a-key'], empty).exitCode, 3)
  assert.equal(latestStatus(backupLayout(empty)), null)
})

test('7.8 unknown engine structure skips its entry with a usable partial report', () => {
  const home = freshHome('unknown-engine-structure')
  writeFileSync(join(home, 'cordis.patch.yml'), '- id: unknown\n  config: opaque-private-value\n')
  const exp = cli(['export', '--with', 'settings,engine', '--no-mirror'], home)
  assert.equal(latestStatus(backupLayout(home)).state, 'partial')
  assert.equal(exp.result.settingsSkipped[0].key, 'root-patch')
  assert.ok(!JSON.stringify(exp).includes('opaque-private-value'))
  assert.ok(!tarMembers(exp.result.archive).includes('settings/cordis.patch.yml'))
  assert.ok(tarMembers(exp.result.archive).includes('settings/AGENTS.md'))
})

test('scope presets expand to one manifest scope with all implemented payloads', () => {
  const dir = makeWorkspace('scope-full-ws')
  const home = workspaceHome('scope-full-home', [dir])
  const full = cli(['export', '--preset', 'full', '--no-mirror'], home)
  const manifest = archiveManifest(full.result.archive)
  const kinds = ['sessions', 'settings', 'preferences', 'engine', 'workspace', 'plugins', 'plugin-data', 'environment']
  assert.deepEqual(manifest.scope, { kinds, includeArchived: false })
  assert.equal(manifest.preset, undefined, 'presets do not add another archive mode')
  assert.equal(manifest.sessions.length, 1)
  assert.ok(manifest.settings.length > 0)
  assert.equal(manifest.workspaces.length, 1)
  assert.deepEqual(full.result.pendingKinds, [])
  assert.ok(tarMembers(full.result.archive).includes('environment.json'))
  assert.equal(full.result.environment.count, 4)
  const quick = cli(['export', '--preset', 'quick', '--no-mirror'], home)
  assert.deepEqual(archiveManifest(quick.result.archive).scope.kinds, ['sessions', 'settings'])
  const defaults = cli(['export', '--no-mirror'], home)
  assert.deepEqual(defaults.result.scope, quick.result.scope)
})

test('7.10 environment-only export, report and dry run never install or restore other data', () => {
  const from = freshHome('environment-from')
  const exp = cli(['export', '--with', 'environment', '--no-mirror'], from)
  assert.equal(exp.result.sessions, 0)
  const saved = JSON.parse(execFileSync('tar', ['-xOf', exp.result.archive, 'environment.json'], { encoding: 'utf8' }))
  assert.deepEqual(saved.apt, [{ name: 'curl', version: '8.0' }])
  assert.equal(saved.npm.length, 2)
  const target = join(ROOT, 'environment-preview-untouched')
  const preview = cli(['restore', exp.result.archive, '--with', 'environment', '--dry-run', '--install-deps'], target, { DSHGO_ENV_TARGET: '1' })
  assert.equal(existsSync(target), false, 'preview does not create a target or job')
  assert.equal(preview.result.environment.plan.missing.length, 2)
  assert.equal(preview.result.environment.plan.different.length, 1)
  assert.equal(preview.result.environment.preview.commands.length, 2)
  assert.equal(existsSync(ENV_LOG), false)
  const home = freshHome('environment-report')
  const name = placeArchive(home, exp)
  const original = readFileSync(join(home, 'AGENTS.md'), 'utf8')
  const report = cli(['restore', name, '--with', 'environment'], home, { DSHGO_ENV_TARGET: '1' })
  assert.equal(report.result.report.sessions.length, 0)
  assert.equal(report.result.report.environment.installation, null)
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), original)
  assert.equal(existsSync(ENV_LOG), false)
  const human = execFileSync(process.execPath, [CLI, 'restore', exp.result.archive, '--with', 'environment', '--dry-run', '--dsh-home', target], { encoding: 'utf8', env: { ...process.env, DSHGO_ENV_TARGET: '1' } })
  assert.match(human, /只读预览.*缺失 2/)
  assert.match(human, /demo-tool@1.2.3/)
  const failedProbe = cli(['restore', name, '--with', 'environment', '--dry-run'], home, { DSHGO_ENV_TARGET: '1', DSHGO_ENV_PROBE_FAIL: 'npm' })
  assert.equal(failedProbe.result.environment.plan.unknown.length, 1)
  assert.equal(existsSync(ENV_LOG), false)
  const mismatch = cliFail(['restore', name, '--with', 'environment', '--install-deps', '--deps-plan', 'changed'], home, { DSHGO_ENV_TARGET: '1' })
  assert.match(mismatch.error, /重新预览/)
  assert.equal(existsSync(ENV_LOG), false)
  const installed = cli(['restore', name, '--with', 'environment', '--install-deps', '--deps-plan', preview.result.environment.token, '--archive-sha256', preview.result.archiveSha256], home, { DSHGO_ENV_TARGET: '1' })
  assert.equal(installed.result.report.environment.installation.installed, 2)
  const calls = readFileSync(ENV_LOG, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(calls, [['npm', 'install', '-g', 'demo-tool@1.2.3'], ['python3', '-m', 'pip', 'install', 'demo-lib==2.0']])
  const partial = cli(['restore', name, '--with', 'environment', '--install-deps'], home, { DSHGO_ENV_TARGET: '1', DSHGO_ENV_INSTALL_FAIL: '1' })
  assert.equal(partial.result.report.environment.installation.failed, 2)
  assert.equal(latestStatus(backupLayout(home)).state, 'partial')
})

test('7.10 v3 environment is optional, malformed dependency input fails before session writes', () => {
  const from = freshHome('environment-optional')
  const exp = cli(['export', '--with', 'sessions', '--no-mirror'], from)
  const home = freshHome('environment-optional-to')
  const name = placeArchive(home, exp)
  assert.equal(cli(['restore', name, '--with', 'sessions'], home).result.report.environment, null)
  assert.match(cliFail(['restore', name, '--with', 'environment'], home).error, /没有依赖清单/)
  for (const value of [
    { apt: [], npm: [{ name: '--prefix', version: '1.0.0' }], pip: [] },
    { apt: [], npm: [], pip: [{ name: 'demo', version: 'https://secret.invalid/private' }] },
  ]) {
    const bad = repackArchive(exp.result.archive, dir => {
      const data = JSON.stringify(value)
      writeFileSync(join(dir, 'environment.json'), data)
      const manifest = assertManifest(archiveManifest(exp.result.archive))
      manifest.files.push({ path: 'environment.json', bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') })
      finalizeManifest(manifest)
      writeFileSync(join(dir, 'manifest.json'), serializeManifest(manifest))
    })
    const target = freshHome(`environment-invalid-${repackCount}`)
    const archive = join(privateArchives(target), 'dshgo-backup-20260101-000000.tar')
    mkdirSync(dirname(archive), { recursive: true })
    copyFileSync(bad, archive)
    const before = countSessions(target)
    const result = cliFail(['restore', basename(archive), '--with', 'sessions,environment', '--install-deps'], target)
    assert.match(result.error, /依赖清单格式非法/)
    assert.ok(!JSON.stringify(result).includes('secret.invalid'))
    assert.equal(countSessions(target), before, 'invalid dependency input blocks session writes')
  }
})

test('scope errors return code 3 before starting any job', () => {
  const home = workspaceHome('scope-errors-home', [makeWorkspace('scope-errors-ws')])
  for (const [args, expected] of [
    [['--with', 'bogus'], /不支持/],
    [['--with', 'sessions,sessions'], /重复/],
    [['--with', 'attachments'], /附件需要/],
    [['--with', 'settings', '--include-archived'], /已归档需要/],
    [['--preset', 'full', '--with', 'sessions'], /不能一起/],
    [['--preset', 'full', '--workspace', 'all'], /不能同时/],
    [['--preset', 'full', '--settings', 'none'], /不能同时/],
    [['--preset', 'full', '--plugins', 'none'], /不能同时/],
    [['--preset', 'bogus'], /不支持/],
    [['--with', 'plugin-data'], /插件数据需要/],
  ]) {
    const result = cliFail(['export', ...args, '--no-mirror'], home)
    assert.equal(result?.exitCode, 3, JSON.stringify(args))
    assert.match(result.error, expected)
  }
  assert.equal(latestStatus(backupLayout(home)), null)
})

test('archived sessions are excluded by default and exported when asked', () => {
  const home = workspaceHome('archived-scope-home', [makeWorkspace('archived-scope-ws')])
  const archivedId = 'session-archived-scope-home-0'
  // Duplicates and non-string entries are ignored: only a string array counts.
  writeRegistry(home, { workspaces: {}, workspaceIds: [], archivedSessionIds: [archivedId, archivedId, 7, null] })
  const def = cli(['export', '--with', 'sessions', '--no-mirror'], home)
  assert.equal(def.result.sessions, 0)
  assert.equal(def.result.archivedSkipped, 1)
  assert.deepEqual(archiveManifest(def.result.archive).sessions, [])
  assert.equal(archiveManifest(def.result.archive).scope.includeArchived, false, 'the archive records the filter')
  const all = cli(['export', '--with', 'sessions', '--include-archived', '--no-mirror'], home)
  assert.equal(all.result.sessions, 1)
  assert.equal(all.result.archivedSkipped, 0)
  assert.equal(archiveManifest(all.result.archive).sessions[0].originalId, archivedId)
  assert.equal(archiveManifest(all.result.archive).scope.includeArchived, true)
})

test('a single-session export ignores the archived filter', () => {
  const home = freshHome('archived-single')
  writeRegistry(home, { workspaces: {}, workspaceIds: [], archivedSessionIds: ['session-archived-single'] })
  const res = cli(['export-session', 'session-archived-single', '--no-mirror'], home)
  assert.equal(res.result.sessionId, 'session-archived-single')
  assert.equal(res.result.events, 2)
})

test('a missing or damaged workspace registry does not block export', () => {
  for (const [name, body] of [['archived-no-registry', null], ['archived-bad-registry', '{not json']]) {
    const home = workspaceHome(name, [makeWorkspace(`${name}-ws`)])
    if (body !== null) {
      mkdirSync(join(home, 'storages'), { recursive: true })
      writeFileSync(join(home, 'storages', 'workspace.json'), body)
    }
    const res = cli(['export', '--with', 'sessions', '--no-mirror'], home)
    assert.equal(res.result.sessions, 1, name)
    assert.equal(res.result.archivedSkipped, 0, name)
    const warned = res.result.warnings.some((warning) => warning.includes('已归档'))
    assert.equal(warned, body !== null, `${name}: only a damaged registry warns`)
  }
})

test('legacy four-kind export and bare workspace syntax preserve their payload', () => {
  const home = workspaceHome('scope-legacy-home', [makeWorkspace('scope-legacy-ws')])
  const explicit = cli(['export', '--with', 'sessions,settings,workspace,plugins', '--no-mirror'], home)
  const manifest = archiveManifest(explicit.result.archive)
  assert.deepEqual(manifest.scope.kinds, ['sessions', 'settings', 'workspace', 'plugins'])
  assert.equal(manifest.sessions.length, 1)
  assert.ok(manifest.settings.length > 0)
  assert.equal(manifest.workspaces.length, 1)
  assert.deepEqual(explicit.result.pendingKinds, [])
  const bare = cli(['export', '--workspace', 'all', '--no-mirror'], home)
  assert.deepEqual(bare.result.scope.kinds, ['sessions', 'settings', 'workspace'])
  const narrow = cli(['export', '--with', 'sessions,settings', '--no-mirror'], home)
  const narrowManifest = archiveManifest(narrow.result.archive)
  assert.deepEqual(narrowManifest.workspaces, [])
  assert.deepEqual(narrowManifest.plugins, [])
})

test('restore --with narrows writes and rejects conflicting or pending scopes', () => {
  const from = freshHome('scope-restore-src')
  const exported = cli(['export', '--with', 'sessions,settings', '--no-mirror'], from)
  const home = freshHome('scope-restore-dst')
  writeFileSync(join(home, 'AGENTS.md'), '# local only\n')
  const name = placeArchive(home, exported)
  const result = cli(['restore', name, '--with', 'sessions'], home)
  assert.equal(result.result.report.sessions.length, 1)
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '# local only\n')
  for (const args of [
    ['--with', 'sessions', '--all'], ['--with', 'sessions', '--settings', 'agents'],
    ['--preset', 'full'], ['--include-archived'],
    ['--with', 'bogus'],
  ]) {
    assert.equal(cliFail(['restore', name, ...args], home)?.exitCode, 3)
  }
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
  assert.equal(entry.engines.dsh, '>=0.2.1-rc.2 <0.3.0-0 || ^0.3.0-rc.1')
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

test('official packages and plain dependencies are skipped, profile bundles are kept', () => {
  const home = freshHome('plug-skip')
  // even with a dshGo block, an official package is out of scope (reinstallable)
  const official = join(ROOT, 'plug-official-src')
  makeNativePlugin(official, { name: '@deepseek-ai/dsh-base', version: '9.9.9', panels: ['official'] })
  // a preset bundle: loaded by the engine through dsh.profile.bundles, no dshGo
  const cordis = join(ROOT, 'plug-cordis-src')
  rmSync(cordis, { recursive: true, force: true })
  mkdirSync(cordis, { recursive: true })
  writeFileSync(join(cordis, 'package.json'), JSON.stringify({
    name: '@local/dsh-preset-x', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(cordis, 'cordis.patch.yml'), 'patch: x\n')
  // an ordinary dependency of the profile that is not a bundle and has no dshGo
  const plain = join(ROOT, 'plug-plain-src')
  rmSync(plain, { recursive: true, force: true })
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(plain, 'package.json'), JSON.stringify({ name: 'plain-lib', version: '2.0.0' }))
  writePluginProfile(home, 'web', {
    dependencies: {
      '@deepseek-ai/dsh-base': `link:${official}`,
      '@local/dsh-preset-x': `link:${cordis}`,
      'plain-lib': `link:${plain}`,
    },
    bundles: ['@deepseek-ai/dsh-base', '@local/dsh-preset-x'],
  })

  const res = cli(['export', '--with', 'plugins', '--no-mirror'], home)
  assert.equal(res.ok, true)
  assert.deepEqual(res.result.plugins.map((row) => row.name), ['@local/dsh-preset-x'])
  const row = res.result.plugins[0]
  assert.equal(row.kind, 'local')
  assert.equal(row.bundle, true)
  assert.equal(row.files, 2, 'package.json and the bundle patch')
  const entry = archiveManifest(res.result.archive).plugins[0]
  assert.equal(entry.bundle, true)
  assert.deepEqual(entry.contributes, { panels: [], sessionActions: [] })
  const members = tarMembers(res.result.archive)
  assert.ok(members.includes('plugins/local-dsh-preset-x/package.json'))
  assert.equal(members.some((name) => name.includes('plain-lib') || name.includes('dsh-base')), false)
  // the JSON row carries the same flag the human output turns into 预设/扩展包
  assert.equal(res.result.plugins[0].bundle, true)
  assert.equal(archiveManifest(res.result.archive).plugins[0].bundle, true)
})

test('restore --plugins puts a profile bundle back through dsh plugin add', () => {
  const from = freshHome('plug-bundle-from')
  const src = join(ROOT, 'plug-bundle-src')
  rmSync(src, { recursive: true, force: true })
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'package.json'), JSON.stringify({
    name: '@local/preset-chat', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2))
  writeFileSync(join(src, 'cordis.patch.yml'), '- insert: []\n')
  writePluginProfile(from, 'web', { dependencies: { '@local/preset-chat': `link:${src}` }, bundles: ['@local/preset-chat'] })
  const exp = cli(['export', '--with', 'plugins', '--no-mirror'], from)
  assert.equal(exp.result.plugins.length, 1)

  const home = freshHome('plug-bundle-to')
  const name = placeArchive(home, exp)
  const stub = stubDsh()
  const res = cli(['restore', name, '--plugins', 'auto', '--session', 'none', '--settings', 'none'], home, stub.env)
  assert.equal(res.ok, true)
  const target = join(home, 'dsh-go', 'plugins', 'local-preset-chat')
  assert.ok(existsSync(join(target, 'cordis.patch.yml')), 'bundle source is restored')
  const calls = stub.calls()
  assert.equal(calls.length, 1)
  assert.match(calls[0], /^plugin --profile web add /)
  assert.ok(calls[0].includes(target))
  const row = res.result.report.plugins[0]
  assert.equal(row.action, 'installed')
  assert.equal(row.name, '@local/preset-chat')
  assert.equal(row.bundle, true)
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

// --- phase H: 7.11 restore order, partial failure and safe rollback ---------

const RESTORE_STEP_IDS = ['workspace', 'attachments', 'sessions', 'settings', 'preferences', 'engine', 'plugins', 'plugin-data', 'environment']

test('7.11 the report carries the fixed step order and the task outcome', () => {
  const home = freshHome('711-order')
  const exp = cli(['export', '--no-mirror'], home)
  const res = cli(['restore', exp.result.name, '--settings', 'default'], home)
  const report = res.result.report
  assert.deepEqual(report.steps.map((step) => step.id), RESTORE_STEP_IDS)
  assert.equal(report.steps.find((step) => step.id === 'workspace').requested, false)
  assert.equal(report.steps.find((step) => step.id === 'sessions').action, 'done')
  assert.equal(report.steps.find((step) => step.id === 'settings').action, 'done')
  assert.equal(report.outcome.state, 'done')
  assert.equal(res.result.steps.length, RESTORE_STEP_IDS.length)
  assert.equal(res.result.outcome.state, 'done')
})

test('7.11 a failed workspace step does not stop the sessions it does not own', () => {
  const dir = makeWorkspace('711-ws-ok')
  const home = workspaceHome('711-ws-home', [dir])
  const exp = cli(['export', '--with', 'sessions,workspace', '--no-mirror'], home)
  const hostile = repackArchive(exp.result.archive, (root) => {
    const file = join(root, 'manifest.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.workspaces[0].originalPath = '/'
    writeFileSync(file, JSON.stringify(manifest))
  })
  const name = placeInPrivate(home, hostile, 'dshgo-backup-20990101-000001.tar')
  const res = cli(['restore', name, '--workspace', 'all', '--settings', 'none'], home)
  assert.equal(res.ok, true, 'one failed step must not abort the independent ones')
  const report = res.result.report
  assert.equal(report.workspaces[0].action, 'failed')
  assert.ok(report.sessions.length > 0, 'the session whose cwd exists still lands')
  const workspaceStep = report.steps.find((step) => step.id === 'workspace')
  const sessionStep = report.steps.find((step) => step.id === 'sessions')
  assert.equal(workspaceStep.action, 'failed')
  assert.equal(sessionStep.action, 'done')
  assert.equal(report.outcome.state, 'partial')
  assert.equal(cli(['status'], home).result.status.state, 'partial')
})

test('7.11 a verified prior restore is re-use, not a partial failure', () => {
  const home = freshHome('711-reuse')
  const exp = cli(['export', '--no-mirror'], home)
  const first = cli(['restore', exp.result.name, '--settings', 'default'], home)
  assert.ok(first.result.report.sessions.length > 0)
  const second = cli(['restore', exp.result.name, '--settings', 'default'], home)
  assert.equal(second.ok, true)
  const step = second.result.report.steps.find((row) => row.id === 'sessions')
  assert.equal(step.action, 'done', 'verified re-use is not a problem skip')
  assert.equal(step.counts.reused, 1)
  assert.equal(second.result.reused, 1)
  assert.equal(second.result.report.outcome.state, 'done')
})

test('7.11 rollback keeps a session that was continued after the restore', () => {
  const home = freshHome('711-append')
  const exp = cli(['export', '--no-mirror'], home)
  const restored = cli(['restore', exp.result.name], home)
  const row = restored.result.report.sessions[0]
  const file = join(home, row.file)
  appendFileSync(file, Buffer.from('{"type":"user/message","seq":99}\n'))
  const after = readFileSync(file)
  const rb = cli(['rollback', restored.result.report.restoreId], home)
  assert.equal(rb.ok, true)
  assert.equal(rb.result.removedSessions.length, 0)
  const kept = rb.result.keptSessions.find((item) => item.id === row.newId)
  assert.ok(kept, 'the changed session is reported as kept')
  assert.match(kept.reason, /新消息|已改动|改变/u)
  assert.deepEqual(readFileSync(file), after, 'rollback never truncates a continued log')
  const ledger = JSON.parse(readFileSync(join(home, 'dsh-go-backup', 'restores.json'), 'utf8'))
  assert.ok(ledger.entries.some((entry) => entry.restoreId === restored.result.report.restoreId), 'the pending rollback record stays')
})

test('7.11 an old ledger without a digest keeps the session and says why', () => {
  const home = freshHome('711-old-ledger')
  const exp = cli(['export', '--no-mirror'], home)
  const restored = cli(['restore', exp.result.name], home)
  const restoreId = restored.result.report.restoreId
  const row = restored.result.report.sessions[0]
  const ledgerFile = join(home, 'dsh-go-backup', 'restores.json')
  const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  const entry = ledger.entries.find((item) => item.restoreId === restoreId)
  delete entry.sessions[0].sha256
  writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2))
  const rb = cli(['rollback', restoreId], home)
  assert.equal(rb.ok, true)
  const kept = rb.result.keptSessions.find((item) => item.id === row.newId)
  assert.ok(kept)
  assert.match(kept.reason, /缺少日志摘要/u)
  assert.ok(existsSync(join(home, row.file)), 'the unverifiable session is left alone')
})

test('7.11 a partial rollback keeps only the leftovers and can run again', () => {
  const home = freshHome('711-partial-rollback')
  mkdirSync(join(home, 'dsh-go'), { recursive: true })
  writeFileSync(join(home, 'AGENTS.md'), '# original agents\n')
  const exp = cli(['export', '--no-mirror'], home)
  writeFileSync(join(home, 'AGENTS.md'), '# changed before restore\n')
  const restored = cli(['restore', exp.result.name, '--settings', 'default'], home)
  const restoreId = restored.result.report.restoreId
  const row = restored.result.report.sessions[0]
  appendFileSync(join(home, row.file), Buffer.from('{"type":"user/message","seq":99}\n'))
  const first = cli(['rollback', restoreId], home)
  assert.equal(first.ok, true)
  assert.equal(first.result.keptSessions.length, 1, 'the continued session stays in the record')
  const agentsRow = first.result.settings.find((item) => item.key === 'agents')
  assert.equal(agentsRow.action, 'rolled-back')
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '# changed before restore\n')
  const second = cli(['rollback', restoreId], home)
  assert.equal(second.ok, true)
  assert.equal(second.result.settings.length, 0, 'already rolled-back settings are not repeated')
  assert.equal(second.result.keptSessions.length, 1)
  const ledger = JSON.parse(readFileSync(join(home, 'dsh-go-backup', 'restores.json'), 'utf8'))
  const entry = ledger.entries.find((item) => item.restoreId === restoreId)
  assert.equal(entry.sessions.length, 1, 'only the unprocessed session remains on the record')
  assert.equal(entry.settings.length, 0)
})

test('7.12 plugin data is packed with declared dirs and secrets excluded', () => {
  const from = freshHome('pdata-from')
  const src = join(ROOT, 'pdata-src')
  makeNativePlugin(src, {
    name: 'local-memory',
    panels: ['pdata'],
    backup: {
      dataDirs: [{ path: '~/.agentmemory', exclude: ['logs'] }],
      secretPaths: ['~/.agentmemory/.env', '~/.agentmemory/secret'],
    },
  })
  mkdirSync(join(from, '.agentmemory', 'logs'), { recursive: true })
  writeFileSync(join(from, '.agentmemory', 'events.jsonl'), '{"memory":1}\n')
  writeFileSync(join(from, '.agentmemory', 'logs', 'debug.log'), 'noise')
  writeFileSync(join(from, '.agentmemory', '.env'), 'PROVIDER_KEY=sk-SYNTHETIC')
  writeFileSync(join(from, '.agentmemory', 'secret'), 'top-secret')
  writePluginProfile(from, 'web', { dependencies: { 'local-memory': `link:${src}` }, bundles: ['local-memory'] })
  const exp = cli(['export', '--with', 'sessions,plugins,plugin-data', '--no-mirror'], from, { HOME: from })
  const manifest = archiveManifest(exp.result.archive)
  assert.equal(manifest.pluginData.length, 1)
  const entry = manifest.pluginData[0]
  assert.equal(entry.plugin, 'local-memory')
  assert.deepEqual(entry.dirs.map((dir) => dir.path), ['~/.agentmemory'])
  assert.equal(entry.files, 1)
  const members = tarMembers(exp.result.archive)
  assert.ok(members.includes('plugin-data/local-memory/0/events.jsonl'))
  assert.equal(members.some((name) => name.includes('.env') || name.includes('/secret') || name.includes('debug.log')), false)
  assert.equal(readFileSync(exp.result.archive).includes(Buffer.from('sk-SYNTHETIC')), false)
  assert.equal(exp.result.pluginData.plugins, 1)
  assert.equal(exp.result.pluginData.files, 1)
})

test('7.12 plugin data restores after the plugin is in place and keeps a .bak', () => {
  const from = freshHome('pdata-r-from')
  const src = join(ROOT, 'pdata-r-src')
  makeNativePlugin(src, {
    name: 'local-memory',
    panels: ['pdata-r'],
    backup: { dataDirs: [{ path: '~/.agentmemory', exclude: ['logs'] }], secretPaths: ['~/.agentmemory/.env'],
      service: { start: [process.execPath, '--version'], health: 'http://127.0.0.1:1/', timeoutMs: 1000 } },
  })
  mkdirSync(join(from, '.agentmemory'), { recursive: true })
  writeFileSync(join(from, '.agentmemory', 'events.jsonl'), '{"memory":1}\n')
  writeFileSync(join(from, '.agentmemory', '.env'), 'KEY=sk-SYNTHETIC')
  writePluginProfile(from, 'web', { dependencies: { 'local-memory': `link:${src}` }, bundles: ['local-memory'] })
  const exp = cli(['export', '--with', 'sessions,plugins,plugin-data', '--no-mirror'], from, { HOME: from })
  const home = freshHome('pdata-r-to')
  const name = placeArchive(home, exp)
  const target = join(home, 'dsh-go', 'plugins', 'local-memory')
  cpSync(src, target, { recursive: true })
  writePluginProfile(home, 'web', { dependencies: { 'local-memory': `link:${target}` }, bundles: ['local-memory'] })
  mkdirSync(join(home, '.agentmemory'), { recursive: true })
  writeFileSync(join(home, '.agentmemory', 'old.txt'), 'old')
  const res = cli(['restore', name, '--with', 'plugins,plugin-data', '--plugins', 'none', '--session', 'none', '--settings', 'none'], home, { HOME: home })
  assert.equal(res.ok, true)
  assert.equal(readFileSync(join(home, '.agentmemory', 'events.jsonl'), 'utf8'), '{"memory":1}\n')
  assert.equal(existsSync(join(home, '.agentmemory', '.env')), false, 'a secret path is never written back')
  const backups = readdirSync(home).filter((entryName) => entryName.startsWith('.agentmemory.bak-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(home, backups[0], 'old.txt'), 'utf8'), 'old')
  const row = res.result.report.pluginData.rows.find((item) => item.path === '~/.agentmemory')
  assert.equal(row.action, 'restored')
  assert.equal(row.backupPath.includes('.bak-'), true)
  assert.equal(res.result.report.steps.find((step) => step.id === 'plugin-data').action, 'done')
  assert.equal(res.result.report.pluginData.files, 1)
  const cold = cli(['restore', name, '--with', 'plugins,plugin-data', '--plugins', 'none', '--start-services'], home, { HOME: home })
  const service = cold.result.report.pluginData.services[0]
  // the declared command is `node --version`: it prints and exits at once
  assert.equal(service.health, 'exited')
  assert.equal(service.started, false)
  assert.match(service.reason, /退出/)
  assert.ok(service.logPath.includes('service-local-memory-'), 'the service output is kept in its own log')
  assert.ok(existsSync(service.logPath), 'the log file exists')
  assert.ok(cold.result.report.warnings.some((line) => line.includes('服务日志：')), 'the log path is surfaced')
  assert.equal(cold.result.report.outcome.state, 'partial')
  assert.equal(cold.result.report.pluginData.files, 1)
})

test('7.12 plugin data is skipped when the plugin is not installed', () => {
  const from = freshHome('pdata-miss-from')
  const src = join(ROOT, 'pdata-miss-src')
  makeNativePlugin(src, {
    name: 'local-memory', panels: ['pdata-m'],
    backup: { dataDirs: [{ path: '~/.agentmemory' }] },
  })
  mkdirSync(join(from, '.agentmemory'), { recursive: true })
  writeFileSync(join(from, '.agentmemory', 'events.jsonl'), 'data\n')
  writePluginProfile(from, 'web', { dependencies: { 'local-memory': `link:${src}` }, bundles: ['local-memory'] })
  const exp = cli(['export', '--with', 'sessions,plugins,plugin-data', '--no-mirror'], from, { HOME: from })
  const home = freshHome('pdata-miss-to')
  const name = placeArchive(home, exp)
  const res = cli(['restore', name, '--with', 'plugins,plugin-data', '--plugins', 'none', '--session', 'none', '--settings', 'none'], home, { HOME: home })
  assert.equal(res.ok, true)
  const row = res.result.report.pluginData.rows[0]
  assert.equal(row.action, 'skipped')
  assert.match(row.reason, /插件未安装/)
  assert.equal(existsSync(join(home, '.agentmemory')), false)
  const step = res.result.report.steps.find((item) => item.id === 'plugin-data')
  assert.equal(step.counts.skipped, 1)
})

test('7.12 plugin-data restore flags require the plugin-data step', () => {
  const home = freshHome('pdata-flags')
  const missing = join(ROOT, 'pdata-flags-missing.tar')
  for (const flag of ['--start-services', '--install-plugin-deps']) {
    const res = cliFail(['restore', missing, flag], home)
    assert.equal(res.exitCode, 3)
    assert.match(res.error, /plugin-data/)
  }
})

rmSync(ROOT, { recursive: true, force: true })
rmSync(process.env.DSHGO_PERSISTENT_DIR, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
