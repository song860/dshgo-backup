import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { SETTINGS, auditSettingContent, exportSettings, restoreSettings, rollbackSettings } from '../../lib/core/settings.mjs'
const auditModule = { auditSettingContent }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'backup-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dshHome = join(root, 'dsh'), home = join(root, 'home'), staging = join(root, 'stage'), rollbackDir = join(root, 'rollback')
  for (const path of [dshHome, home, staging]) mkdirSync(path)
  const put = (root, path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  const report = []
  return { root, dshHome, home, staging, rollbackDir, put, report,
    exp(keys, kinds) { return exportSettings(dshHome, staging, keys, { home, kinds, report }) },
    restore(settings, options = {}) { return restoreSettings({ dshHome, home, extractedDir: staging, rollbackDir, settings, ...options }) },
  }
}

test('preferences export both files under a separate home prefix; missing files skip', t => {
  const f = fixture(t)
  assert.deepEqual(f.exp(undefined, ['preferences']), [])
  f.put(f.home, '.agents/AGENTS.md', '偏好中文')
  f.put(f.home, '.agents/AGENTS.local.md', '本地偏好')
  const rows = f.exp(undefined, ['preferences'])
  assert.deepEqual(rows.map(x => x.key), ['agents-home', 'agents-local'])
  assert.equal(rows[0].base, 'home')
  assert.equal(rows[0].path, 'settings/_home/.agents/AGENTS.md')
  assert.equal(readFileSync(join(f.staging, rows[0].path), 'utf8'), '偏好中文')
})

test('preferences restore is explicit, saves original and can roll back', t => {
  const f = fixture(t)
  f.put(f.home, '.agents/AGENTS.md', 'incoming')
  const rows = f.exp(undefined, ['preferences'])
  f.put(f.home, '.agents/AGENTS.md', 'local')
  assert.equal(f.restore(rows)[0].action, 'skipped')
  const result = f.restore(rows, { allowPreferences: true })[0]
  assert.equal(result.action, 'restored')
  assert.equal(readFileSync(result.previous, 'utf8'), 'local')
  assert.equal(result.backupSaved, true)
  assert.equal(readFileSync(join(f.home, '.agents/AGENTS.md'), 'utf8'), 'incoming')
  rollbackSettings(f.dshHome, f.rollbackDir, { home: f.home })
  assert.equal(readFileSync(join(f.home, '.agents/AGENTS.md'), 'utf8'), 'local')
})

for (const parent of [true, false]) test(`preferences refuse symlink ${parent ? 'parent' : 'target'} on export and restore`, t => {
  const f = fixture(t)
  f.put(f.home, '.agents/AGENTS.md', 'incoming')
  const rows = f.exp(undefined, ['preferences'])
  const other = join(f.root, 'other'); mkdirSync(other)
  if (parent) { rmSync(join(f.home, '.agents'), { recursive: true }); symlinkSync(other, join(f.home, '.agents')) }
  else { rmSync(join(f.home, '.agents/AGENTS.md')); f.put(other, 'text', 'local'); symlinkSync(join(other, 'text'), join(f.home, '.agents/AGENTS.md')) }
  assert.deepEqual(f.exp(undefined, ['preferences']), [])
  assert.equal(f.restore(rows, { allowPreferences: true })[0].action, 'failed')
})

for (const patch of [{ target: '../../outside' }, { base: 'dshHome' }, { path: 'settings/AGENTS.md' }]) test(`settings metadata cannot redirect writes ${JSON.stringify(patch)}`, t => {
  const f = fixture(t); f.put(f.home, '.agents/AGENTS.md', 'incoming')
  const rows = f.exp(undefined, ['preferences'])
  assert.equal(f.restore([{ ...rows[0], ...patch }], { allowPreferences: true })[0].action, 'failed')
})

test('engine group includes sanitized patch and MCP; values never enter staging or report', t => {
  const f = fixture(t), secret = 'sk-SYNTHETICsecret123456'
  f.put(f.dshHome, 'cordis.patch.yml', `- name: '@deepseek-ai/dsh-llm-api-openai'\n  config:\n    apiKey: ${secret}\n    endpoint: https://example.com/v1\n    models:\n      - id: test\n`)
  f.put(f.dshHome, 'mcp-servers.json', JSON.stringify({ futureOptions: { enabled: true, password: secret }, mcpServers: { sample: { command: 'node', args: ['server.js'], env: { API_TOKEN: secret }, headers: { Authorization: `Bearer ${secret}` } } } }))
  const rows = f.exp(undefined, ['engine'])
  assert.deepEqual(JSON.parse(readFileSync(join(f.staging, rows.find(x => x.key === 'mcp').path), 'utf8')).futureOptions, { enabled: true })
  assert.deepEqual(rows.map(x => x.key), ['root-patch', 'mcp'])
  const text = rows.map(x => readFileSync(join(f.staging, x.path), 'utf8')).join('\n')
  assert.ok(!text.includes(secret)); assert.ok(!JSON.stringify(f.report).includes(secret))
  assert.match(text, /sample/); assert.match(text, /example.com/)
  assert.ok(rows.every(x => x.sanitized === true))
  assert.ok(f.restore(rows).every(x => x.action === 'skipped'))
  assert.ok(f.restore(rows, { allowEngine: true }).every(x => x.action === 'restored'))
})

test('explicit settings keys override group selection', t => {
  const f = fixture(t); f.put(f.dshHome, 'AGENTS.md', 'base'); f.put(f.home, '.agents/AGENTS.md', 'personal')
  assert.deepEqual(f.exp(['agents'], ['preferences']).map(x => x.key), ['agents'])
})

test('suspicious free text and unknown engine structures skip with a safe entry report', t => {
  const f = fixture(t), secret = 'sk-SYNTHETICsecret123456'
  f.put(f.home, '.agents/AGENTS.md', `api_key = ${secret}`)
  f.put(f.dshHome, 'cordis.patch.yml', `strange: ${secret}`)
  assert.deepEqual(f.exp(undefined, ['preferences', 'engine']), [])
  assert.deepEqual(f.report.map(x => x.key), ['root-patch', 'agents-home'])
  assert.ok(f.report.every(x => x.action === 'skipped' && x.reason))
  assert.ok(!JSON.stringify(f.report).includes(secret))
})

test('corrupt archived JSON fails only its entry and parsing errors do not echo contents', t => {
  const f = fixture(t)
  f.put(f.staging, 'settings/dsh-go/ui.json', '{"secret":BROKEN_SYNTHETIC')
  f.put(f.staging, 'settings/AGENTS.md', 'base')
  const result = f.restore([{ key: 'ui', target: 'dsh-go/ui.json' }, { key: 'agents', target: 'AGENTS.md' }])
  assert.deepEqual(result.map(x => x.action), ['failed', 'restored'])
  assert.ok(!JSON.stringify(result).includes('BROKEN_SYNTHETIC'))
})

test('real Cordis insert/provider/preset trees retain references and omit credentials and comments', t => {
  const f = fixture(t), secret = 'SYNTHETIC_comment_credential'
  f.put(f.dshHome, 'profiles/web/cordis.patch.yml', `# ${secret}\n- id: llm-pi-ai\n  config:\n    providers:\n      sample:\n        api: openai-completions\n        apiKeyEnv: SAMPLE_API_KEY\n        baseURL: https://example.com/v1\n        headers:\n          X-Private: ${secret}\n        models:\n          - id: model-test\n            contextWindow: 32000\n- insert:\n    - id: preset-custom\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n        id: custom\n        name: Custom\n        plugins:\n          - name: '@deepseek-ai/dsh-mcp-client'\n            config:\n              transport: stdio\n              command: node\n              args: [server.js]\n              env:\n                HIDDEN: ${secret}\n`)
  const rows = f.exp(undefined, ['engine'])
  assert.equal(rows.length, 1, JSON.stringify(f.report))
  const text = readFileSync(join(f.staging, rows[0].path), 'utf8')
  assert.match(text, /SAMPLE_API_KEY/)
  assert.match(text, /preset-custom/)
  assert.match(text, /server.js/)
  assert.ok(!text.includes(secret))
  assert.equal(rows[0].sanitized, true)
})

test('camelCase auth fields are removed without dropping sibling options', t => {
  const f = fixture(t)
  f.put(f.dshHome, 'cordis.patch.yml', '- id: mcp\n  config:\n    unknownAuth: opaque-value\n    newFeature: true\n')
  const [row] = f.exp(undefined, ['engine'])
  const text = readFileSync(join(f.staging, row.path), 'utf8')
  assert.match(text, /newFeature: true/)
  assert.doesNotMatch(text, /unknownAuth|opaque-value/)
})

for (const body of [
  '- id: mcp\n  config:\n    command: bash\n    args: [-c, echo]\n',
  '- id: mcp\n  config:\n    command: node\n    args: [server.js, --password, opaque-value]\n',
  '- id: test\n  config: !!js SYNTHETIC_PARSER_SECRET\n',
  '- id: test\n  config: &config {name: okay}\n- id: other\n  config: *config\n',
  '- id: test\n  config: {name: okay, name: SYNTHETIC_PARSER_SECRET}\n',
]) test('unsafe YAML structures skip without copying or echoing input', t => {
  const f = fixture(t)
  f.put(f.dshHome, 'cordis.patch.yml', body)
  assert.deepEqual(f.exp(undefined, ['engine']), [])
  assert.equal(existsSync(join(f.staging, 'settings/cordis.patch.yml')), false)
  assert.equal(f.report[0].key, 'root-patch')
  assert.ok(!JSON.stringify(f.report).includes('SYNTHETIC_PARSER_SECRET'))
})

test('one unreadable or unsafe setting does not block an independent preference', t => {
  const f = fixture(t)
  f.put(f.home, '.agents/AGENTS.md', 'token: SYNTHETICsecretvalue')
  f.put(f.home, '.agents/AGENTS.local.md', 'safe local preference')
  assert.deepEqual(f.exp(undefined, ['preferences']).map(x => x.key), ['agents-local'])
  assert.equal(f.report[0].key, 'agents-home')
})

test('a failed rollback record prevents replacing an existing preference', t => {
  const f = fixture(t)
  f.put(f.home, '.agents/AGENTS.md', 'incoming')
  const rows = f.exp(undefined, ['preferences'])
  f.put(f.home, '.agents/AGENTS.md', 'local')
  const result = f.restore(rows, { allowPreferences: true, onBeforeWrite(row) {
    assert.equal(row.action, 'prepared')
    assert.equal(readFileSync(row.previous, 'utf8'), 'local')
    assert.equal(readFileSync(join(f.home, '.agents/AGENTS.md'), 'utf8'), 'local')
    throw new Error('无法写回滚台账')
  } })
  assert.equal(result[0].action, 'failed')
  assert.equal(readFileSync(join(f.home, '.agents/AGENTS.md'), 'utf8'), 'local')
})

test('known credential paths are absent from the settings whitelist', () => {
  assert.ok(SETTINGS.every(x => !/credentials|\.env|secret/i.test(x.path)))
})

test('dsh 0.2.2 engine fields export: presets, selection, providers; credentials stripped', t => {
  const f = fixture(t)
  f.put(f.dshHome, 'profiles/web/cordis.patch.yml', [
    '- id: model', '  name: 模型', '  config:',
    '    provider: openai', '    model: gpt', '    apiKey: sk-abcdefgh12345678',
    '    rememberLastSelection: true', '    linkOpening: in-app',
    '    searchProvider: exa', '    fetchProvider: jina',
    '- id: presets', '  name: 预设', '  config:',
    '    defaultPreset: standard', '    presets:',
    '      read-only: { sandbox: read-only, approval: never }',
    '      full: { sandbox: danger-full-access, approval: never }', '',
  ].join('\n'))
  const rows = f.exp(['profile-patch'])
  assert.equal(rows.length, 1, 'the engine config is no longer skipped')
  const text = readFileSync(join(f.staging, rows[0].path), 'utf8')
  assert.match(text, /rememberLastSelection/)
  assert.match(text, /searchProvider/)
  assert.match(text, /presets:/)
  assert.match(text, /read-only/)
  assert.ok(!text.includes('sk-abcdefgh'), 'a credential value never reaches staging')
  assert.ok(!text.includes('apiKey'), 'the credential key is removed too')
  assert.equal(rows[0].sanitized, true)
})

test('new engine and preset fields survive export and restore without nested credentials', t => {
  const f = fixture(t)
  const path = SETTINGS.find(row => row.key === 'profile-patch').path
  f.put(f.dshHome, path, '- id: x\n  config:\n    future: [{newOption: true, apiKey: synthetic-private}]\n    presets:\n      自定义: { newMode: fast, refreshToken: synthetic-private }\n')
  const rows = f.exp(['profile-patch'])
  assert.equal(rows.length, 1)
  const text = readFileSync(join(f.staging, rows[0].path), 'utf8')
  assert.match(text, /newOption: true/)
  assert.match(text, /newMode: fast/)
  assert.doesNotMatch(text, /synthetic-private|apiKey|refreshToken/)
  f.put(f.dshHome, path, '[]')
  assert.equal(f.restore(rows, { allowEngine: true })[0].action, 'restored')
  assert.equal(readFileSync(join(f.dshHome, path), 'utf8'), text)
})

test('unsafe commands remain blocked inside presets', t => {
  const f = fixture(t)
  f.put(f.dshHome, 'profiles/web/cordis.patch.yml', '- id: x\n  name: x\n  config:\n    presets:\n      odd: { sandbox: read-only, command: bash }\n')
  assert.deepEqual(f.exp(['profile-patch']), [])
  assert.ok(f.report.some((row) => row.action === 'skipped'))
})

test('URLs in a setting are not mistaken for missing local paths', () => {
  const { auditSettingContent } = auditModule
  const entry = { path: 'profiles/web/cordis.patch.yml' }
  const urlOnly = Buffer.from('baseURL: https://opencode.ai/zen/go/v1\nmodel: x\n')
  assert.deepEqual(auditSettingContent(entry, urlOnly).warnings, [])
  // http, ws and a URL with a port and query must be equally quiet
  const more = Buffer.from([
    'url: http://127.0.0.1:3111/agentmemory/counts?x=1',
    'engine: ws://127.0.0.1:49134',
    'docs: https://iii.dev/docs',
  ].join('\n'))
  assert.deepEqual(auditSettingContent(entry, more).warnings, [])
  // a real missing local path is still reported
  const mixed = Buffer.from('baseURL: https://opencode.ai/zen/go/v1\nscript: /root/definitely-missing/run.sh\n')
  assert.deepEqual(auditSettingContent(entry, mixed).warnings, ['引用的路径不存在：/root/definitely-missing/run.sh'])
})
