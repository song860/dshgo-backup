import test from 'node:test'
import assert from 'node:assert/strict'
import { collectEnvironment, validateEnvironment, planEnvironment, installEnvironment } from '../../lib/core/env.mjs'

const empty = () => ({ os: 'linux', arch: 'x64', node: '24.0.0', dsh: null, apt: [], npm: [], pip: [] })
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
function runner(outputs, calls = []) {
  return (command, args, options) => {
    calls.push({ command, args, options })
    const result = outputs[command]
    if (result instanceof Error) throw result
    return result ?? ok()
  }
}
const fixtures = () => ({
  'apt-mark': ok('curl\ngit\n'),
  'dpkg-query': ok('curl\t7.88.1-10+deb12u1\tinstalled\ngit\t1:2.39.5-1\tinstalled\nlibc6\t2.36-9\tinstalled\nold\t1.0\tconfig-files\n'),
  npm: ok(JSON.stringify({ dependencies: { '@scope/tool': { version: '1.2.3', dependencies: { nested: { version: '2.0.0' } } }, tool: { version: '2.0.0-beta.1' } } })),
  python3: ok('Some_Package==1.2.3\nother.package==2.0rc1\n'),
})

test('apt parse keeps manual installed packages only; npm keeps top-level globals; pip normalizes names', () => {
  const calls = []
  const result = collectEnvironment({ run: runner(fixtures(), calls), dsh: '0.2.2-rc.1' })
  assert.deepEqual(result.apt, [{ name: 'curl', version: '7.88.1-10+deb12u1' }, { name: 'git', version: '1:2.39.5-1' }])
  assert.deepEqual(result.npm, [{ name: '@scope/tool', version: '1.2.3' }, { name: 'tool', version: '2.0.0-beta.1' }])
  assert.deepEqual(result.pip, [{ name: 'other-package', version: '2.0rc1' }, { name: 'some-package', version: '1.2.3' }])
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [
    ['apt-mark', ['showmanual']], ['dpkg-query', ['-W', '-f=${Package}\t${Version}\t${db:Status-Status}\n']],
    ['npm', ['ls', '-g', '--depth=0', '--json']], ['python3', ['-m', 'pip', 'freeze']],
  ])
  for (const { options } of calls) {
    assert.equal(options.shell, false)
    assert.ok(options.timeout > 0)
    assert.ok(options.maxBuffer > 0)
  }
})

test('a failing probe is reported, not fatal, and cannot establish missing packages', () => {
  for (const failure of [{ status: 1, stdout: 'https://user:SECRET@host/path', stderr: 'SECRET' }, { status: null, error: new Error('SECRET'), signal: 'SIGTERM' }, new Error('SECRET')]) {
    const outputs = fixtures()
    outputs.npm = failure
    const current = collectEnvironment({ run: runner(outputs) })
    const saved = { ...empty(), npm: [{ name: 'tool', version: '1.2.3' }] }
    const plan = planEnvironment(saved, current)
    assert.equal(plan.unknown.length, 1)
    assert.equal(plan.missing.length, 0)
    assert.equal(current.probes.npm.ok, false)
    assert.equal(JSON.stringify({ current, plan }).includes('SECRET'), false)
    let called = false
    installEnvironment(plan, { dryRun: false, run() { called = true } })
    assert.equal(called, false)
  }
})

test('bounded output and command failures are unknown; unsupported pip entries skip individually', () => {
  const calls = []
  let outputs = fixtures()
  outputs.npm = ok('x'.repeat(2049))
  let current = collectEnvironment({ run: runner(outputs, calls), timeoutMs: 23, maxOutputBytes: 2048 })
  assert.equal(current.probes.npm.ok, false)
  assert.equal(calls[0].options.timeout, 23)
  assert.equal(calls[0].options.maxBuffer, 2048)
  for (const text of ['secret @ https://user:SECRET@host/pkg.whl', '-e /private/SECRET', 'tool===1.0', 'tool==file:SECRET', 'not a requirement']) {
    outputs = fixtures()
    outputs.python3 = ok(text)
    current = collectEnvironment({ run: runner(outputs) })
    assert.equal(current.probes.pip.ok, true)
    assert.equal(current.probes.pip.skipped, 1)
    assert.deepEqual(current.pip, [])
    assert.equal(JSON.stringify(current).includes('SECRET'), false)
  }
})

test('validation returns a normalized copy, rejects duplicates and unsafe fixed versions without echoing input', () => {
  const value = { ...empty(), npm: [{ name: '@scope/tool', version: '1.2.3' }], pip: [{ name: 'Foo.Bar_baz', version: '1!2.3.post1+local.1' }] }
  const normalized = validateEnvironment(value)
  assert.notEqual(normalized, value)
  assert.equal(normalized.pip[0].name, 'foo-bar-baz')
  for (const version of ['v1.0', '1.0-1', '1.0alpha2', '1.0.post', '1.0.dev', '2!1.0rc1+cpu']) {
    assert.equal(validateEnvironment({ ...empty(), pip: [{ name: 'normal', version }] }).pip[0].version, version)
  }
  assert.equal(value.pip[0].name, 'Foo.Bar_baz')
  const badValues = ['--SECRET', '../SECRET', '/SECRET', 'https://user:SECRET@host', 'file:SECRET', 'git+https://SECRET', '^1.2.3', '*', 'latest', '1.2.3 --SECRET', '1.2.3\n', 'tool\r\n']
  for (const manager of ['apt', 'npm', 'pip']) {
    for (const unsafe of badValues) {
      const candidates = [{ name: 'tool', version: unsafe }, { name: 'tool', version: '1.2.3', source: unsafe }]
      if (unsafe !== 'latest') candidates.push({ name: unsafe, version: '1.2.3' })
      for (const pkg of candidates) {
        assert.throws(() => validateEnvironment({ ...empty(), [manager]: [pkg] }), (error) => error instanceof TypeError && !error.message.includes('SECRET'))
      }
    }
  }
  assert.throws(() => validateEnvironment({ ...empty(), pip: [{ name: 'Foo_Bar', version: '1.0' }, { name: 'foo.bar', version: '1.0' }] }))
  assert.throws(() => validateEnvironment({ ...empty(), node: 'https://SECRET@host' }))
  assert.throws(() => validateEnvironment({ ...empty(), probes: {} }))
})

test('base packages are excluded; installed packages only report differences; missing versions are report-only', () => {
  const saved = { ...empty(), apt: [{ name: 'curl', version: '7.0' }, { name: 'git', version: null }], npm: [
    ...['pnpm', 'npm', 'corepack', 'node', 'nodejs', 'pip', 'setuptools', 'wheel', 'dsh', '@deepseek-ai/dsh'].map((name) => ({ name, version: '1.2.3' })),
    { name: 'same', version: '1.2.3' }, { name: 'different', version: '2.0.0' },
  ], pip: [{ name: 'Some_Name', version: '1.2' }] }
  const current = { ...empty(), npm: [{ name: 'same', version: '1.2.3' }, { name: 'different', version: '1.0.0' }], pip: [{ name: 'some.name', version: '1.1' }] }
  const before = JSON.stringify({ saved, current })
  const plan = planEnvironment(saved, current)
  assert.equal(plan.missing.length, 1)
  assert.equal(plan.missing[0].name, 'curl')
  assert.equal(plan.installed.length, 1)
  assert.equal(plan.different.length, 2)
  assert.equal(plan.different[1].currentVersion, '1.1')
  assert.equal(plan.skipped.length, 11)
  assert.equal(JSON.stringify({ saved, current }), before)
})

test('installed inventory includes automatic apt packages, uses pip freeze --all and needs no apt-mark', () => {
  const calls = []
  const outputs = fixtures()
  outputs['apt-mark'] = new Error('must not be called for installed inventory')
  const current = collectEnvironment({ installed: true, run: runner(outputs, calls) })
  assert.equal(current.probes.apt.ok, true)
  assert.equal(current.apt.some(({ name }) => name === 'libc6'), true)
  assert.equal(current.apt.some(({ name }) => name === 'old'), false)
  assert.equal(calls.some(({ command }) => command === 'apt-mark'), false)
  assert.deepEqual(calls.find(({ command }) => command === 'python3').args, ['-m', 'pip', 'freeze', '--all'])
  const plan = planEnvironment({ ...empty(), apt: [{ name: 'libc6', version: '2.36-9' }] }, current)
  assert.equal(plan.missing.length, 0)
  assert.equal(plan.installed[0].name, 'libc6')
})

test('empty npm inventory is successful and failed target probes remain visible for empty saved inventory', () => {
  const outputs = fixtures()
  outputs.npm = ok('{}')
  const current = collectEnvironment({ run: runner(outputs) })
  assert.deepEqual(current.npm, [])
  assert.equal(current.probes.npm.ok, true)
  outputs.npm = { status: 1, stdout: '', stderr: 'SECRET' }
  const plan = planEnvironment(empty(), collectEnvironment({ installed: true, run: runner(outputs) }))
  assert.equal(plan.probes.npm.ok, false)
  assert.equal(plan.probes.npm.error, 'probe-failed')
  assert.equal(plan.missing.length, 0)
  assert.equal(JSON.stringify(plan).includes('SECRET'), false)
})

test('normal registry metadata never blocks valid npm dependencies; local entries skip individually', () => {
  for (const resolved of ['https://registry.npmjs.org/tool/-/tool-1.2.3.tgz', 'https://my-private.example/custom/download?token=SECRET', 'https://user:SECRET@mirror.example/tool']) {
    const outputs = fixtures()
    outputs.npm = ok(JSON.stringify({ dependencies: { tool: { version: '1.2.3', resolved }, linked: {version:'1.0.0', link:true, resolved:'file:/private/SECRET'} } }))
    const current = collectEnvironment({ run: runner(outputs) })
    assert.deepEqual(current.npm, [{ name: 'tool', version: '1.2.3' }])
    assert.equal(current.probes.npm.ok, true)
    assert.equal(current.probes.npm.skipped, 1)
    assert.equal(JSON.stringify(current).includes('SECRET'), false)
    assert.equal(planEnvironment(current, empty()).missing.some(p => p.name === 'tool'), true)
  }
})
test('one direct pip dependency does not block normal packages or replace an installed direct package', () => {
  const outputs = fixtures()
  outputs.python3 = ok('normal==1.2.3\nlocal @ file:///private/SECRET\n')
  const saved = collectEnvironment({ run: runner(outputs) })
  assert.deepEqual(saved.pip, [{ name:'normal', version:'1.2.3' }])
  assert.equal(saved.probes.pip.ok, true)
  assert.equal(saved.probes.pip.skipped, 1)
  const current = collectEnvironment({ installed:true, run:runner(outputs) })
  const plan = planEnvironment({ ...empty(), pip:[{name:'local',version:'2.0'}] },current)
  assert.equal(plan.missing.length,0)
  assert.equal(plan.different[0].name,'local')
  assert.equal(JSON.stringify(current).includes('SECRET'),false)
})

function installPlan() {
  return planEnvironment({ ...empty(), apt: [{ name: 'curl', version: '1:7.0-1' }], npm: [{ name: '@scope/tool', version: '1.2.3' }], pip: [{ name: 'Some_Pkg', version: '2.0' }] }, empty())
}

test('dry run previews argv arrays and changes nothing, including by default', () => {
  const plan = installPlan()
  const before = JSON.stringify(plan)
  const failRun = () => { assert.fail('dry run must not call the runner') }
  for (const dryRun of [undefined, true]) {
    const result = installEnvironment(plan, { dryRun, run: failRun })
    assert.equal(result.dryRun, true)
    assert.equal(result.commands.length, 3)
    assert.equal(result.results.every((item) => item.status === 'dry-run'), true)
    assert.equal(result.installed, 0)
    assert.equal(result.failed, 0)
  }
  assert.equal(JSON.stringify(plan), before)
})

test('install uses shell:false, fixed argv, and continues after each failure without leaking output', () => {
  const calls = []
  const result = installEnvironment(installPlan(), { dryRun: false, run: runner({
    'apt-get': { status: 1, stdout: 'https://user:SECRET@host', stderr: 'SECRET' },
    npm: new Error('SECRET'), python3: ok('SECRET'),
  }, calls) })
  assert.equal(result.installed, 1)
  assert.equal(result.failed, 2)
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [
    ['apt-get', ['install', '-y', 'curl=1:7.0-1']], ['npm', ['install', '-g', '@scope/tool@1.2.3']], ['python3', ['-m', 'pip', 'install', 'some-pkg==2.0']],
  ])
  assert.equal(calls.every(({ options }) => options.shell === false && options.timeout > 0 && options.maxBuffer > 0), true)
  assert.equal(JSON.stringify(result).includes('SECRET'), false)
})

test('install revalidates untrusted plan entries and never installs on failed probes', () => {
  const plan = installPlan()
  plan.missing.unshift({ manager: 'npm', name: 'tool', version: 'https://user:SECRET@host' })
  plan.missing.push({ manager: 'npm', name: 'node', version: '1.2.3' })
  plan.probes.apt.ok = false
  const calls = []
  const result = installEnvironment(plan, { dryRun: false, run: runner({}, calls) })
  assert.equal(result.failed, 1)
  assert.equal(result.skipped, 2)
  assert.deepEqual(calls.map(({ command }) => command), ['npm', 'python3'])
  assert.equal(JSON.stringify(result).includes('SECRET'), false)
})

// --- package-index bootstrap ------------------------------------------------

const aptPlan = (list) => planEnvironment({ ...empty(), apt: list }, empty())
const failed = (stderr) => ({ status: 100, stdout: '', stderr })

test('an apt index error triggers exactly one apt-get update, then the package is retried', () => {
  const calls = []
  let attempts = 0
  const run = (command, args, options) => {
    calls.push({ command, args, options })
    if (command === 'apt-get' && args[0] === 'update') return ok('Fetched 39.1 MB')
    attempts++
    return attempts === 1 ? failed('E: Unable to locate package curl') : ok('')
  }
  const result = installEnvironment(aptPlan([{ name: 'curl', version: '1:7.0-1' }]), { dryRun: false, run })
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [
    ['apt-get', ['install', '-y', 'curl=1:7.0-1']],
    ['apt-get', ['update']],
    ['apt-get', ['install', '-y', 'curl=1:7.0-1']],
  ])
  assert.deepEqual(calls[1].options.stdio, ['ignore', 'pipe', 'pipe'])
  assert.equal(calls[1].options.shell, false)
  assert.equal(result.installed, 1)
  assert.equal(result.failed, 0)
  assert.equal(result.commands.length, 1, 'the retry is not a second planned command')
  assert.deepEqual(result.results[0].status, 'installed')
  assert.deepEqual(result.aptIndex, { attempted: true, updated: true, error: null })
})

test('a version that no longer matches the index is retried after the update too', () => {
  const calls = []
  let attempts = 0
  const run = (command, args) => {
    calls.push([command, ...args])
    if (args[0] === 'update') return ok('')
    attempts++
    return attempts === 1 ? failed("E: Version '8.5.0-2ubuntu10.16' for 'curl' was not found") : ok('')
  }
  const result = installEnvironment(aptPlan([{ name: 'curl', version: '8.5.0-2ubuntu10.16' }]), { dryRun: false, run })
  assert.deepEqual(calls, [
    ['apt-get', 'install', '-y', 'curl=8.5.0-2ubuntu10.16'],
    ['apt-get', 'update'],
    ['apt-get', 'install', '-y', 'curl=8.5.0-2ubuntu10.16'],
  ])
  assert.equal(result.installed, 1)
})

test('at most one index update per run; every index failure is retried once after it', () => {
  const calls = []
  const run = (command, args) => {
    calls.push([command, ...args])
    if (args[0] === 'update') return ok('')
    return failed('E: Unable to locate package something')
  }
  const result = installEnvironment(aptPlan([
    { name: 'curl', version: '1:7.0-1' }, { name: 'git', version: '1:2.39.5-1' },
  ]), { dryRun: false, run })
  assert.deepEqual(calls, [
    ['apt-get', 'install', '-y', 'curl=1:7.0-1'],
    ['apt-get', 'update'],
    ['apt-get', 'install', '-y', 'curl=1:7.0-1'],
    ['apt-get', 'install', '-y', 'git=1:2.39.5-1'],
    ['apt-get', 'install', '-y', 'git=1:2.39.5-1'],
  ])
  assert.equal(result.failed, 2)
  assert.equal(result.results.every((row) => row.detail === '找不到包，索引可能过期'), true)
})

test('a failure that is not about the index is reported with a reason and never updates', () => {
  const calls = []
  const cases = [
    ['E: Could not resolve archive.ubuntu.com', '网络不可用'],
    ['E: No space left on device', '磁盘空间不足'],
    ['E: Could not open lock file - permission denied', '权限不足'],
    ['E: something odd happened', '命令执行失败'],
  ]
  for (const [stderr, detail] of cases) {
    calls.length = 0
    const result = installEnvironment(aptPlan([{ name: 'curl', version: '1:7.0-1' }]), {
      dryRun: false, run: (command, args) => { calls.push([command, ...args]); return failed(stderr) },
    })
    assert.equal(calls.length, 1)
    assert.equal(result.failed, 1)
    assert.equal(result.results[0].detail, detail)
    assert.equal(result.aptIndex.attempted, false)
    assert.equal(JSON.stringify(result).includes('SECRET'), false)
    assert.equal(JSON.stringify(result).includes('archive.ubuntu.com'), false, 'raw output never leaves')
  }
})

test('a failed index update is reported and does not stop the remaining installs', () => {
  const calls = []
  const run = (command, args) => {
    calls.push([command, ...args])
    if (args[0] === 'update') return failed('E: Temporary failure resolving ports.ubuntu.com')
    return failed('E: Unable to locate package curl')
  }
  const result = installEnvironment(aptPlan([{ name: 'curl', version: '1:7.0-1' }]), { dryRun: false, run })
  assert.equal(calls.length, 2)
  assert.equal(result.failed, 1)
  assert.deepEqual(result.aptIndex, { attempted: true, updated: false, error: 'update-failed' })
  assert.equal(result.results[0].detail, '找不到包，索引可能过期')
})

test('npm and pip failures carry their own reason without echoing the command output', () => {
  const cases = [
    ['npm', [{ name: '@scope/tool', version: '1.2.3' }], 'npm ERR! code E404', 'npm 上找不到这个包或版本'],
    ['npm', [{ name: 'tool', version: '1.2.3' }], 'npm ERR! code ERESOLVE', '依赖版本冲突'],
    ['npm', [{ name: 'tool', version: '1.2.3' }], 'npm ERR! code ETIMEDOUT', '网络不可用'],
    ['pip', [{ name: 'pkg', version: '1.0' }], 'ERROR: No matching distribution found for pkg', 'pip 上找不到这个版本'],
    ['pip', [{ name: 'pkg', version: '1.0' }], 'ERROR: Could not find a version that satisfies the requirement', 'pip 上找不到这个版本'],
  ]
  for (const [manager, list, stderr, detail] of cases) {
    const plan = planEnvironment({ ...empty(), [manager]: list }, empty())
    const result = installEnvironment(plan, { dryRun: false, run: () => failed(stderr) })
    assert.equal(result.results[0].detail, detail)
    assert.equal(JSON.stringify(result).includes('npm ERR'), false)
  }
})

test('a dry run never touches the index even when the plan could need it', () => {
  const plan = aptPlan([{ name: 'curl', version: '1:7.0-1' }])
  const result = installEnvironment(plan, { dryRun: true, run: () => { throw new Error('must not run') } })
  assert.deepEqual(result.aptIndex, { attempted: false, updated: false, error: null })
  assert.equal(result.commands.length, 1)
  assert.equal(result.results[0].status, 'dry-run')
})
