import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverNativePlugins } from '../../lib/core/plugins.mjs'

function makePackage(dir, pkg) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
  if (pkg.dsh?.bundle?.patch === './cordis.patch.yml') writeFileSync(join(dir, 'cordis.patch.yml'), 'patch: x\n')
  return dir
}

function makeHome(packages, profileExtra = {}) {
  const root = mkdtempSync(join(tmpdir(), `dshgo-plugins-${process.pid}-`))
  const home = join(root, 'home')
  const profile = join(home, 'profiles', 'web')
  mkdirSync(profile, { recursive: true })
  const dependencies = {}
  const bundles = []
  for (const [name, pkg] of Object.entries(packages)) {
    const dir = makePackage(join(root, name.replace(/[@/]/g, '-')), pkg)
    dependencies[name] = `link:${dir}`
    bundles.push(name)
  }
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { ...dependencies, ...(profileExtra.dependencies ?? {}) },
    dsh: { profile: { bundles: [...bundles, ...(profileExtra.bundles ?? [])] } },
  }, null, 2))
  return { home, root }
}

const native = (name) => ({
  name,
  version: '1.0.0',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
  dshGo: { v: 1, title: { zh: name, en: name }, icon: 'archive', contributes: {} },
})
const bundle = (name) => ({
  name,
  version: '1.0.0',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
})

test('a profile bundle without a dshGo block is discovered as a bundle', () => {
  const { home, root } = makeHome({
    'native-thing': native('native-thing'),
    '@local/preset-chat': bundle('@local/preset-chat'),
  })
  const result = discoverNativePlugins({ dshHome: home })
  assert.deepEqual(result.plugins.map((row) => [row.name, row.kind, row.bundle === true]), [
    ['@local/preset-chat', 'local', true],
    ['native-thing', 'local', false],
  ])
  const preset = result.plugins[0]
  assert.deepEqual(preset.contributes, { panels: [], sessionActions: [] })
  assert.equal(preset.restorable, true)
  assert.equal(preset.registered.bundles, true)
  rmSync(root, { recursive: true, force: true })
})

test('official packages and dependencies that are not bundles stay out', () => {
  const { home, root } = makeHome({ 'native-thing': native('native-thing') }, {
    dependencies: {
      '@deepseek-ai/dsh-base': 'link:/nonexistent-deepseek',
      'plain-lib': 'link:/nonexistent-plain',
    },
    bundles: ['@deepseek-ai/dsh-base'],
  })
  const result = discoverNativePlugins({ dshHome: home })
  assert.deepEqual(result.plugins.map((row) => row.name), ['native-thing'])
  assert.ok(result.ignored.some((row) => row.name === '@deepseek-ai/dsh-base' && row.reason === 'official'))
  assert.ok(result.ignored.some((row) => row.name === 'native-thing') === false)
  rmSync(root, { recursive: true, force: true })
})

test('an npm-installed bundle is recorded by version without files', () => {
  const root = mkdtempSync(join(tmpdir(), `dshgo-plugins-npm-${process.pid}-`))
  const home = join(root, 'home')
  const profile = join(home, 'profiles', 'web')
  mkdirSync(profile, { recursive: true })
  const installed = join(profile, 'node_modules', '@local', 'preset-npm')
  makePackage(installed, bundle('@local/preset-npm'))
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { '@local/preset-npm': '^1.0.0' },
    dsh: { profile: { bundles: ['@local/preset-npm'] } },
  }, null, 2))
  const [row] = discoverNativePlugins({ dshHome: home }).plugins
  assert.equal(row.name, '@local/preset-npm')
  assert.equal(row.kind, 'npm')
  assert.equal(row.source, 'npm:@local/preset-npm@1.0.0')
  assert.equal(row.bundle, true)
  rmSync(root, { recursive: true, force: true })
})

test('a bundle whose declared patch file is missing is marked unrestorable', () => {
  const pkg = bundle('@local/preset-broken')
  const { home, root } = makeHome({ '@local/preset-broken': pkg })
  // remove the patch after the directory was written
  const src = join(root, '-local-preset-broken')
  rmSync(join(src, 'cordis.patch.yml'), { force: true })
  const [row] = discoverNativePlugins({ dshHome: home }).plugins
  assert.equal(row.restorable, false)
  assert.match(row.problem, /补丁/)
  rmSync(root, { recursive: true, force: true })
})
