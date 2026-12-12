import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertPluginDataManifest, collectPluginData, installNpmGlobals, npmGlobalRows,
  parsePluginDataDeclaration, resolveDeclaredPath, restorePluginData, startPluginService, pluginNpmPlan,
  serviceFailureHint,
} from '../../lib/core/plugin-data.mjs'
import { EventEmitter } from 'node:events'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), `dshgo-pdata-${process.pid}-`))
  const home = join(root, 'home')
  const pluginDir = join(home, 'plugin')
  mkdirSync(join(home, '.agentmemory', 'logs'), { recursive: true })
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(home, '.agentmemory', 'events.jsonl'), '{"memory":1}\n')
  writeFileSync(join(home, '.agentmemory', 'logs', 'debug.log'), 'noise')
  writeFileSync(join(home, '.agentmemory', '.env'), 'PROVIDER_KEY=sk-test')
  writeFileSync(join(home, '.agentmemory', 'secret'), 'top-secret')
  return { root, home, pluginDir }
}

function pluginOf(home, root, overrides = {}) {
  const declaration = {
    dataDirs: [{ path: '~/.agentmemory', exclude: ['logs'] }],
    npmGlobal: ['@agentmemory/agentmemory@0.9.34'],
    service: { start: ['agentmemory'], health: 'http://127.0.0.1:3111/agentmemory/livez', timeoutMs: 1500 },
    secretPaths: ['~/.agentmemory/.env', '~/.agentmemory/secret'],
    ...overrides,
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'local-agentmemory', version: '0.1.0', dshGo: { backup: declaration } }))
  return { name: 'local-agentmemory', safeName: 'local-agentmemory', version: '0.1.0', sourcePath: root }
}

function withFixture(fn) {
  const f = fixture()
  try { return fn(f) } finally { rmSync(f.root, { recursive: true, force: true }) }
}

test('a plugin without the declaration contributes no data', () => withFixture(({ home, pluginDir }) => {
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'plain', dshGo: {} }))
  assert.deepEqual(parsePluginDataDeclaration({ name: 'plain', dshGo: {} }), { declaration: null })
  const result = collectPluginData({ home, plugins: [{ name: 'plain', safeName: 'plain', sourcePath: pluginDir }], staging: join(home, 'stage') })
  assert.deepEqual(result.entries, [])
}))

test('paths outside HOME and symlinked data dirs are refused', () => withFixture(({ root, home, pluginDir }) => {
  assert.throws(() => resolveDeclaredPath('/etc', home), /HOME/)
  assert.throws(() => resolveDeclaredPath('../outside', home), /绝对路径/)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(home, 'linked'))
  assert.throws(() => resolveDeclaredPath('~/linked', home), /符号链接/)
  const plugin = pluginOf(home, pluginDir, { dataDirs: [{ path: '~/linked' }] })
  const result = collectPluginData({ home, plugins: [plugin], staging: join(home, 'stage') })
  assert.deepEqual(result.entries, [])
  assert.equal(result.skippedPlugins.length, 1)
}))

test('exclude prefixes and secret paths never reach the payload or metadata', () => withFixture(({ home, pluginDir }) => {
  const plugin = pluginOf(home, pluginDir)
  const staging = join(home, 'stage')
  const result = collectPluginData({ home, plugins: [plugin], staging })
  assert.equal(result.entries.length, 1)
  const entry = result.entries[0]
  assert.deepEqual(entry.dirs.map((dir) => dir.path), ['~/.agentmemory'])
  assert.equal(entry.files, 1)
  assert.equal(readFileSync(join(staging, 'plugin-data', 'local-agentmemory', '0', 'events.jsonl'), 'utf8'), '{"memory":1}\n')
  const all = JSON.stringify(result)
  assert.equal(all.includes('sk-test'), false)
  assert.equal(all.includes('top-secret'), false)
  assert.equal(all.includes('noise'), false)
  assert.doesNotThrow(() => assertPluginDataManifest({
    plugins: [{ name: 'local-agentmemory' }], pluginData: result.entries,
    files: [{ path: 'plugin-data/local-agentmemory/0/events.jsonl' }],
  }, ['plugin-data/local-agentmemory/0/events.jsonl']))
}))

test('plugin data roundtrips through a manifest-shaped entry', () => withFixture(({ root, home, pluginDir }) => {
  const plugin = pluginOf(home, pluginDir)
  const staging = join(home, 'stage')
  const collected = collectPluginData({ home, plugins: [plugin], staging })
  const entry = collected.entries[0]
  const manifest = {
    plugins: [{ name: 'local-agentmemory', safeName: 'local-agentmemory' }],
    pluginData: collected.entries,
    files: [{ path: 'plugin-data/local-agentmemory/0/events.jsonl', bytes: 13 }],
  }
  assert.doesNotThrow(() => assertPluginDataManifest(manifest, ['plugin-data/local-agentmemory/0/events.jsonl']))
  // a file the entry does not claim is a structural error
  assert.throws(() => assertPluginDataManifest(manifest, [
    'plugin-data/local-agentmemory/0/events.jsonl', 'plugin-data/local-agentmemory/0/extra.txt',
  ]), /不符|不属于/)
  const targetHome = join(root, 'target')
  mkdirSync(join(targetHome, '.agentmemory'), { recursive: true })
  writeFileSync(join(targetHome, '.agentmemory', 'old.txt'), 'old')
  const restored = restorePluginData({
    home: targetHome,
    entry,
    extractionDir: staging,
    extractionFiles: manifest.files,
    declaration: parsePluginDataDeclaration(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))).declaration,
    stamp: 'test',
  })
  assert.equal(restored.failed, 0)
  assert.equal(restored.restored, 1)
  assert.equal(readFileSync(join(targetHome, '.agentmemory', 'events.jsonl'), 'utf8'), '{"memory":1}\n')
  assert.ok(restored.rows[0].backupPath !== null, 'existing directory is kept as a .bak')
}))

test('a declaration that no longer lists the directory is skipped, not written', () => withFixture(({ root, home, pluginDir }) => {
  const plugin = pluginOf(home, pluginDir)
  const collected = collectPluginData({ home, plugins: [plugin], staging: join(home, 'stage') })
  const restored = restorePluginData({
    home: join(root, 'target'), entry: collected.entries[0], extractionDir: join(home, 'stage'),
    extractionFiles: [{ path: 'plugin-data/local-agentmemory/0/events.jsonl', bytes: 13 }],
    declaration: { dataDirs: [{ path: '~/.other', exclude: [] }], npmGlobal: [], service: null, secretPaths: [] },
    stamp: 'test',
  })
  assert.equal(restored.restored, 0)
  assert.equal(restored.rows[0].action, 'skipped')
}))

test('secondary memory store excludes runtime and secrets even if the first directory is missing', () => withFixture(({ home, pluginDir }) => {
  const store = join(home, '.local/share/agentmemory')
  mkdirSync(join(store, 'compose-state'), { recursive: true })
  writeFileSync(join(store, 'secret'), 'synthetic')
  writeFileSync(join(store, 'compose-state', 'state.json'), 'runtime')
  writeFileSync(join(store, 'record'), 'memory')
  const plugin = pluginOf(home, pluginDir, { dataDirs: ['~/unused', '~/.local/share/agentmemory'], npmGlobal: [] })
  const [entry] = collectPluginData({ home, plugins: [plugin], staging: join(home, 'stage') }).entries
  assert.equal(entry.files, 1)
  assert.equal(entry.dirs[0].prefix, 'plugin-data/local-agentmemory/0')
  assertPluginDataManifest({ plugins: [{ name: plugin.name }], pluginData: [entry] }, ['plugin-data/local-agentmemory/0/record'])
  entry.npmGlobal = ['bad@latest']
  assert.throws(() => assertPluginDataManifest({ plugins: [{ name: plugin.name }], pluginData: [entry] }, ['plugin-data/local-agentmemory/0/record']))
}))

test('restore only declared names at observed versions, fallback for old archives', () => withFixture(({ home, pluginDir }) => {
  const plugin = pluginOf(home, pluginDir)
  const name = '@agentmemory/agentmemory'
  const run = () => ({ status: 0, stdout: JSON.stringify({ dependencies: { [name]: { version: '0.9.35' } } }) })
  const [entry] = collectPluginData({ home, plugins: [plugin], staging: join(home, 'stage'), run }).entries
  assert.deepEqual(entry.npmGlobal, [`${name}@0.9.35`])
  const plan = (version, saved) => pluginNpmPlan([{ name, version }], saved)
  assert.deepEqual(plan('0.9.34', [...entry.npmGlobal, 'other@1.0.0']), [{ name, version: '0.9.35' }])
  assert.deepEqual(plan('0.9.34', undefined), [{ name, version: '0.9.34' }])
  assert.equal(parsePluginDataDeclaration({ dshGo: { backup: { npmGlobal: [name] } } }).declaration.npmGlobal[0].version, null)
  assert.deepEqual(plan(null, undefined), [])
  for (const bad of ['latest', '01.2.3', '1.2.3-..', '1.2.3\n', 'file:x', '^1.0.0']) {
    assert.throws(() => plan(null, [`${name}@${bad}`]))
  }
}))

test('missing npm global packages are installed by exact version through argv, then re-probed', () => {
  const calls = []
  const run = (command, args) => {
    calls.push([command, ...args])
    if (args[0] === 'ls') {
      const installed = calls.filter((call) => call[1] === 'install').length > 0
      const dependencies = installed ? { '@agentmemory/agentmemory': { version: '0.9.34' } } : {}
      return { status: 0, stdout: JSON.stringify({ dependencies }) }
    }
    return { status: 0, stdout: 'ok' }
  }
  const checked = npmGlobalRows([{ name: '@agentmemory/agentmemory', version: '0.9.34' }], { run })
  assert.equal(checked.rows[0].status, 'missing')
  const installed = installNpmGlobals(checked.rows, { run })
  assert.equal(installed.installed, 1)
  assert.equal(installed.failed, 0)
  assert.deepEqual(calls.at(-1), ['npm', 'ls', '-g', '--depth=0', '--json'])
  assert.equal(calls.filter((call) => call[1] === 'install').length, 1, 'one install, one confirmation probe')
  const row = installed.results[0]
  assert.equal(row.action, 'installed')
  assert.equal(row.status, 'installed')
  assert.equal(row.current, '0.9.34')
  assert.equal(row.error, null)
})

test('an install that never shows up in the global list is reported as failed, not installed', () => {
  const run = (command, args) => {
    if (args[0] === 'ls') return { status: 0, stdout: JSON.stringify({ dependencies: {} }) }
    return { status: 0, stdout: 'added 1 package' }
  }
  const checked = npmGlobalRows([{ name: '@agentmemory/agentmemory', version: '0.9.34' }], { run })
  const installed = installNpmGlobals(checked.rows, { run })
  assert.equal(installed.installed, 0)
  assert.equal(installed.failed, 1)
  assert.equal(installed.results[0].action, 'failed')
  assert.equal(installed.results[0].error, 'not-registered')
  assert.equal(installed.results[0].status, 'missing')
})

test('an install that lands on another version is reported as a mismatch', () => {
  const run = (command, args) => {
    if (args[0] === 'ls') {
      return { status: 0, stdout: JSON.stringify({ dependencies: { '@agentmemory/agentmemory': { version: '0.9.35' } } }) }
    }
    return { status: 0, stdout: 'ok' }
  }
  const checked = npmGlobalRows([{ name: '@agentmemory/agentmemory', version: '0.9.34' }], { run })
  // the pre-check already sees a different version, so nothing is installed
  assert.equal(checked.rows[0].status, 'different')
  assert.equal(installNpmGlobals(checked.rows, { run }).installed, 0)
})

test('an installed but different npm version is reported, never replaced', () => {
  const run = (command, args) => {
    assert.deepEqual(args.slice(0, 2), ['ls', '-g'])
    return { status: 0, stdout: JSON.stringify({ dependencies: { '@agentmemory/agentmemory': { version: '0.9.35' } } }) }
  }
  const checked = npmGlobalRows([{ name: '@agentmemory/agentmemory', version: '0.9.34' }], { run })
  assert.equal(checked.rows[0].status, 'different')
  const installed = installNpmGlobals(checked.rows, { run })
  assert.equal(installed.installed, 0)
})

test('service health timeout is reported, not thrown', async () => {
  let clock = 0
  const result = await startPluginService(
    { start: ['agentmemory'], health: 'http://127.0.0.1:3111/livez', timeoutMs: 1000 },
    {
      spawnImpl: () => ({ unref() {} }),
      fetchImpl: async () => { throw new Error('down') },
      sleep: async (ms) => { clock += ms },
      now: () => clock,
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.health, 'timeout')
})

test('the service log tail is classified into a cause instead of a bare timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), `dshgo-svc-${process.pid}-`))
  const logPath = join(dir, 'service.log')
  writeFileSync(logPath, 'agentmemory: curl: not found. Cannot auto-install iii-engine.\n')
  let clock = 0
  const result = await startPluginService(
    { start: ['agentmemory'], health: 'http://127.0.0.1:3111/agentmemory/livez', timeoutMs: 1000 },
    {
      spawnImpl: () => ({ unref() {} }),
      fetchImpl: async () => { throw new Error('down') },
      sleep: async (ms) => { clock += ms },
      now: () => clock,
      logPath,
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.health, 'timeout')
  assert.equal(result.logPath, logPath)
  assert.match(result.detail, /curl/)
  rmSync(dir, { recursive: true, force: true })
})

test('a service that exits before its health check returns at once and says so', async () => {
  const child = new EventEmitter()
  child.unref = () => {}
  child.pid = 4242
  child.kill = () => {}
  const result = await startPluginService(
    { start: ['agentmemory'], health: 'http://127.0.0.1:3111/agentmemory/livez', timeoutMs: 60_000 },
    {
      spawnImpl: () => { setImmediate(() => child.emit('exit', 1)); return child },
      fetchImpl: async () => { throw new Error('down') },
      sleep: async () => { await new Promise((done) => setImmediate(done)) },
      now: () => Date.now(),
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.health, 'exited')
  assert.equal(result.exitCode, 1)
  assert.match(result.reason, /退出/)
})

test('serviceFailureHint only recognizes known causes', () => {
  assert.match(serviceFailureHint('curl: not found'), /curl/)
  assert.match(serviceFailureHint('Cannot find module \'@agentmemory/x\''), /依赖/)
  assert.match(serviceFailureHint('Error: listen EADDRINUSE: address already in use'), /端口/)
  assert.match(serviceFailureHint('agentmemory needs iii-engine v0.25.1'), /iii-engine/)
  assert.equal(serviceFailureHint('something entirely unexpected'), null)
  assert.equal(serviceFailureHint(''), null)
})

test('service health success is reported after a failed first probe', async () => {
  let clock = 0
  let attempts = 0
  const result = await startPluginService(
    { start: ['agentmemory'], health: 'http://127.0.0.1:3111/livez', timeoutMs: 5000 },
    {
      spawnImpl: () => ({ unref() {} }),
      fetchImpl: async () => {
        attempts++
        if (attempts === 1) throw new Error('starting')
        return { ok: true, status: 200 }
      },
      sleep: async (ms) => { clock += ms },
      now: () => clock,
    },
  )
  assert.equal(result.ok, true)
  assert.equal(attempts, 2)
})

test('a declared but never-used data dir is empty, not a problem', () => withFixture(({ home, pluginDir }) => {
  const plugin = pluginOf(home, pluginDir, { dataDirs: [{ path: '~/.never-used' }], secretPaths: [] })
  const result = collectPluginData({ home, plugins: [plugin], staging: join(home, 'stage') })
  assert.deepEqual(result.entries, [])
  assert.deepEqual(result.skippedPlugins, [])
}))
