#!/usr/bin/env node
// Smoke test: load the plugin shell with a fake host, trigger the panel buttons,
// and check that the CLI copy under runtime/<version> does the real work.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { encodeLog } from '../lib/core/session.mjs'
import { projectKey, encodeSegment } from '../lib/core/paths.mjs'

const HOME = join(tmpdir(), `dshgo-panel-test-${process.pid}`)
process.env.HOME = join(HOME, 'user-home')
mkdirSync(process.env.HOME, { recursive: true })
process.env.DSH_HOME = HOME
// Simulate a copy interrupted after the CLI entry was created.
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const runtimeDir = join(HOME, 'dsh-go-backup', 'runtime', pkgVersion)
mkdirSync(join(runtimeDir, 'bin'), { recursive: true })
writeFileSync(join(runtimeDir, 'bin', 'dshgo-backup.mjs'), 'throw Error("incomplete copy")\n')
process.env.DSHGO_PERSISTENT_DIR = join(tmpdir(), `dshgo-persistent-smoke-${process.pid}`)
mkdirSync(join(HOME, 'sessions'), { recursive: true })

// sessions point at a real workspace: the scope view estimates it, and the
// workspace restore entry needs a path it can put back
const WS = join(tmpdir(), `dshgo-panel-ws-${process.pid}`)
mkdirSync(join(WS, 'src'), { recursive: true })
writeFileSync(join(WS, 'src', 'index.js'), 'export const x = 1\n')

const userEvent = (id, seq) => JSON.stringify({
  type: 'user/message', seq, time: 1796000000000 + seq, surfaceOp: 'append',
  data: { id: `${id}-${seq}`, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: '测试' }] },
})
const id = 'session-panel-test'
const id2 = 'session-panel-second'
const dir = join(HOME, 'sessions', projectKey(WS), encodeSegment(id))
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'session.v4.jsonl.zstd'), encodeLog({
  header: { type: 'session', version: 4, id, createdAt: 1796000000000, cwd: WS, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  events: [userEvent(id, 0)],
  compression: 'zstd',
}))
writeFileSync(join(HOME, 'AGENTS.md'), '# agents\n')

const dir2 = join(HOME, 'sessions', projectKey(WS), encodeSegment(id2))
mkdirSync(dir2, { recursive: true })
writeFileSync(join(dir2, 'session.v4.jsonl.zstd'), encodeLog({
  header: { type: 'session', version: 4, id: id2, createdAt: 1796000000001, cwd: WS, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  events: [userEvent(id2, 0), userEvent(id2, 1)],
  compression: 'zstd',
}))

// a third session, so display order (newest first) differs from sidecar order
const id3 = 'session-panel-third'
const dir3 = join(HOME, 'sessions', projectKey(WS), encodeSegment(id3))
mkdirSync(dir3, { recursive: true })
writeFileSync(join(dir3, 'session.v4.jsonl.zstd'), encodeLog({
  header: { type: 'session', version: 4, id: id3, createdAt: 1796000000002, cwd: WS, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  events: [userEvent(id3, 0)],
  compression: 'zstd',
}))

// 7.7: an archived session stays out of the default export but is counted.
const id4 = 'session-panel-archived'
const dir4 = join(HOME, 'sessions', projectKey(WS), encodeSegment(id4))
mkdirSync(dir4, { recursive: true })
writeFileSync(join(dir4, 'session.v4.jsonl.zstd'), encodeLog({
  header: { type: 'session', version: 4, id: id4, createdAt: 1796000000003, cwd: WS, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  events: [userEvent(id4, 0)],
  compression: 'zstd',
}))
mkdirSync(join(HOME, 'storages'), { recursive: true })
writeFileSync(join(HOME, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: [], archivedSessionIds: [id4] },
  tables: { workspaces: {} },
}, null, 2))

const { apply } = await import('../lib/index.js')

// The host registry: the panel may call it after a restore to make the new
// directory show up in the app's workspace list (no hand-written JSON).
let registryEnabled = false
const fakeRegistry = {
  created: [],
  fail: null,
  async create(path) {
    if (fakeRegistry.fail !== null) throw new Error(fakeRegistry.fail)
    fakeRegistry.created.push(path)
    return { path }
  },
}
const hostCtx = (registered) => ({
  dshGo: {
    panel: (panelId, def) => { registered.panels[panelId] = def },
    on: (handlerId, fn) => { registered.handlers[handlerId] = fn },
  },
  get: (name) => (registryEnabled && name === 'workspaceRegistry' ? fakeRegistry : undefined),
})

const registered = { panels: {}, handlers: {} }
const ctx = {
  inject: (names, fn) => fn(hostCtx(registered)),
}
apply(ctx)

assert.ok(registered.panels.backup, 'panel registered')
assert.ok(registered.handlers['export-session'], 'session action registered')

const view = registered.panels.backup.view({}, { locale: 'zh-CN' })
assert.equal(view.type, 'stack')
assert.ok(JSON.stringify(view).length < 32768)

const data = {}
registered.panels.backup.data({}, (value) => Object.assign(data, value))
assert.equal(data.selectedLabel, '未选择备份')

const statusFile = () => {
  const jobs = join(HOME, 'dsh-go-backup', 'jobs')
  if (!existsSync(jobs)) return null
  // pick by startedAt, not by directory name: same-second jobs sort randomly
  let best = null
  for (const jobName of readdirSync(jobs)) {
    const file = join(jobs, jobName, 'status.json')
    if (!existsSync(file)) continue
    const status = JSON.parse(readFileSync(file, 'utf8'))
    if (best === null || String(status.startedAt ?? '') > String(best.startedAt ?? '')) best = status
  }
  return best
}

const panelView = () => registered.panels.backup.view({}, { locale: 'zh-CN' })
const detailJson = () => {
  registered.panels.backup.actions.openResult()
  const json = JSON.stringify(panelView())
  registered.panels.backup.actions.closeResult()
  return json
}
const rowsOf = (node) => node.children.filter((child) => child.type === 'list').flatMap((child) => child.items)
const rangeNode = () => {
  const groups = panelView().children.filter(node => node.type === 'options')
  for (const group of groups) {
    assert.ok(group.options.length <= 8, 'native options must not truncate')
    assert.ok(group.selected.every(key => group.options.some(option => option.value === key)))
  }
  return { multi: groups.every(group => group.multi), options: groups.flatMap(group => group.options), selected: groups.flatMap(group => group.selected) }
}

// 「立即备份」opens the scope view now; it must not spawn a job by itself
const backupTapAt = Date.now()
const backup = registered.panels.backup.actions.backupNow()
assert.equal(backup.refresh, true, 'backup opens the scope view')
// the size walk costs seconds on a phone and the bridge kills an invoke after 3 s,
// so it must never run on the tap's path (that showed up as 连不上插件 on device)
assert.ok(Date.now() - backupTapAt < 500, 'opening the scope view must not walk the disk')
assert.equal(statusFile(), null, 'opening the scope view starts nothing')
const rangeJson = JSON.stringify(panelView())
assert.ok(rangeJson.includes('备份范围'), `scope view rendered: ${rangeJson.slice(0, 160)}`)
assert.ok(rangeJson.includes('统计中'), 'sizes start as 统计中, not as a stale zero')
const rangeLabels = await (async () => {
  const until = Date.now() + 20000
  while (Date.now() < until) {
    const labels = rangeNode().options.map((option) => option.label)
    if (labels.every((label) => !label.includes('统计中'))) return labels
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return []
})()
assert.equal(rangeLabels.length, 9, 'all scope labels arrive in the background')
assert.match(rangeLabels[0], /^会话 3 条（/, 'the session estimate leaves the archived one out')
assert.ok(JSON.stringify(panelView()).includes('含已归档 1 条 · 未开启'), 'the archived count is visible')
assert.deepEqual(rangeNode().options.map((option) => option.value), ['sessions', 'settings', 'preferences', 'engine', 'workspace', 'plugins', 'plugin-data', 'attachments', 'environment'])
assert.equal(rangeNode().multi, true, 'scope options are multi-select')
// First open uses the new default; pending payloads are explicitly marked.
const defaultScope = ['sessions', 'settings']
assert.deepEqual(rangeNode().selected, defaultScope)
assert.ok(!JSON.stringify(panelView()).includes('待接入'))
assert.ok(JSON.stringify(panelView()).includes('含已归档'))
assert.ok(!rangeNode().options.find(option => option.value === 'preferences').label.includes('待接入'))
assert.ok(!rangeNode().options.find(option => option.value === 'engine').label.includes('待接入'))
assert.ok(!rangeNode().options.find(option => option.value === 'attachments').label.includes('待接入'), 'attachments are implemented and measured')
assert.match(rangeNode().options.find(option => option.value === 'plugin-data').label, /^插件数据 \d+ 项/)
assert.match(rangeNode().options.find(option => option.value === 'plugin-data').description, /先勾选插件/)
assert.match(rangeNode().options.find(option => option.value === 'attachments').label, /^附件 \d+ 个/)
assert.ok(rangeNode().options.find(option => option.value === 'environment').label.includes('开始后统计'))
registered.panels.backup.actions.applyPreset({}, { value: { preset: 'full' } })
assert.equal(statusFile(), null, 'selecting full only edits scope')

registered.panels.backup.actions.backupRange({}, { value: ['sessions'] })
assert.deepEqual(rangeNode().selected, ['sessions', 'environment'])
registered.panels.backup.actions.backupEnvironment({}, { value: { values: [] } })
assert.deepEqual(rangeNode().selected, ['sessions'])
registered.panels.backup.actions.backupEnvironment({}, { value: { value: ['environment'] } })
assert.deepEqual(rangeNode().selected, ['sessions', 'environment'])
// Presets only edit the saved choices; the independent archive switch is preserved.
registered.panels.backup.actions.applyPreset({}, { value: { preset: 'full' } })
assert.equal(rangeNode().selected.length, 8, 'full selects every kind except attachments')
assert.equal(statusFile(), null)
registered.panels.backup.actions.toggleIncludeArchived()
assert.equal(JSON.parse(readFileSync(join(HOME, 'dsh-go-backup', 'panel.json'), 'utf8')).includeArchived, true)
registered.panels.backup.actions.applyPreset({}, { value: { preset: 'quick' } })
assert.deepEqual(rangeNode().selected, defaultScope)
assert.ok(JSON.stringify(panelView()).includes('含已归档 1 条 · 已开启'))
registered.panels.backup.actions.backupRange({}, { value: ['sessions', 'attachments'] })
registered.panels.backup.actions.backupRange({}, { value: ['attachments', 'settings'] })
assert.deepEqual(rangeNode().selected, ['settings'], 'removing sessions clears attachment selection')
assert.ok(JSON.stringify(panelView()).includes('先勾选会话'))
const archiveToggle = rowsOf(panelView()).find((row) => row.title.startsWith('含已归档'))
assert.equal(archiveToggle.action, undefined, 'dependent archive toggle is not actionable')
assert.match(registered.panels.backup.actions.toggleIncludeArchived().toast, /先勾选会话/)
assert.match(registered.panels.backup.actions.backupRange({}, { value: ['attachments'] }).toast, /先勾选会话/)
assert.deepEqual(rangeNode().selected, ['settings'], 'invalid dependent selection is rejected')
assert.match(registered.panels.backup.actions.backupRange({}, { value: ['plugin-data'] }).toast, /先勾选插件/)
assert.deepEqual(rangeNode().selected, ['settings'], 'an orphan plugin-data tap changes nothing')
registered.panels.backup.actions.backupRange({}, { value: ['plugins', 'plugin-data'] })
assert.deepEqual(rangeNode().selected, ['plugins', 'plugin-data'])
registered.panels.backup.actions.backupRange({}, { value: ['settings'] })
registered.panels.backup.actions.backupRange({}, { value: ['sessions'] })
registered.panels.backup.actions.toggleIncludeArchived()
assert.ok(JSON.stringify(panelView()).includes('含已归档 1 条 · 已开启'))
assert.equal(statusFile(), null, 'only opening the switch starts nothing')
registered.panels.backup.actions.toggleIncludeArchived()
assert.ok(JSON.stringify(panelView()).includes('含已归档 1 条 · 未开启'))
registered.panels.backup.actions.applyPreset({}, { value: { preset: 'quick' } })

// a malformed event must keep the current selection instead of clearing it
registered.panels.backup.actions.backupRange({}, { value: 'nonsense' })
assert.deepEqual(rangeNode().selected, defaultScope, 'bad event keeps the selection')
assert.match(registered.panels.backup.actions.backupRange({}, { value: { values: ['sessions', 'bogus'] } }).toast, /不支持/)
assert.deepEqual(rangeNode().selected, defaultScope, 'unknown values must not silently change the scope')
// tapping a checkbox sends the whole set, in either shape the app may use
registered.panels.backup.actions.backupRange({}, { value: { values: ['sessions'] } })
assert.deepEqual(rangeNode().selected, ['sessions'])
registered.panels.backup.actions.backupRange({}, { value: { values: [] } })
assert.deepEqual(rangeNode().selected, [])
const emptyStart = registered.panels.backup.actions.startBackup()
assert.match(emptyStart.toast, /至少/) // at least one kind
assert.equal(statusFile(), null, 'an empty scope starts nothing')
assert.ok(JSON.stringify(panelView()).includes('备份范围'), 'the empty tap keeps the view open')

// the choice is persisted, so reopening the panel remembers it
const prefsFile = join(HOME, 'dsh-go-backup', 'panel.json')
registered.panels.backup.actions.backupRange({}, { value: { values: ['sessions', 'settings'] } })
assert.deepEqual(JSON.parse(readFileSync(prefsFile, 'utf8')).backupRange, ['sessions', 'settings'])
assert.equal(JSON.parse(readFileSync(prefsFile, 'utf8')).version, 2)

const startTap = registered.panels.backup.actions.startBackup()
assert.equal(typeof startTap.toast, 'string')
assert.equal(startTap.refresh, true)

const deadline = Date.now() + 30000
let status = null
const TERMINAL = new Set(['done', 'failed', 'partial'])
while (Date.now() < deadline) {
  status = statusFile()
  if (status && TERMINAL.has(status.state)) break
  execFileSync('sleep', ['0.2'])
}
assert.ok(status, 'status written')
assert.equal(status.state, 'done', `backup state: ${status.state} ${status.error ?? ''}`)
assert.equal(status.id.startsWith('2026') || /-export-/.test(status.id), true, 'job id came back')

/** A job that reached a terminal state (done or partial) counts as finished. */
const TEMPORAL_OK = (job) => job.state === 'done' || job.state === 'partial'

async function waitForJob(kind, afterIso) {
  const until = Date.now() + 30000
  while (Date.now() < until) {
    const current = statusFile()
    if (current && current.kind === kind && TERMINAL.has(current.state) && (!afterIso || current.startedAt > afterIso)) return current
    execFileSync('sleep', ['0.2'])
  }
  throw new Error(`no ${kind} job finished in time`)
}

// single-copy storage: the mirrored archive lives on shared storage
const archive = status.result.persistentPath
assert.ok(archive && existsSync(archive), 'archive exists on shared storage')
assert.equal(existsSync(join(HOME, 'dsh-go-backup', 'archives', status.result.name)), false, 'private copy removed')
assert.ok(existsSync(join(runtimeDir, '.ready')), 'interrupted copy was rebuilt and marked ready')
assert.ok(existsSync(join(runtimeDir, 'lib', 'core', 'session.mjs')))
const versionView = panelView()
assert.ok(rowsOf(versionView).some(row => row.title === '设置与说明' && row.subtitle.startsWith(`v${pkgVersion} ·`)), 'panel shows package version')
assert.ok(existsSync(join(HOME, 'dsh-go-backup', 'runtime', pkgVersion, 'bin', 'dshgo-backup.mjs')), `runtime copy exists (${pkgVersion})`)
const runtimePackage = join(HOME, 'dsh-go-backup', 'runtime', pkgVersion, 'package.json')
assert.equal(JSON.parse(readFileSync(runtimePackage, 'utf8')).version, pkgVersion, 'runtime manifest matches panel version')

// the picked scope is what the archive carries: no workspace payload here
const sidecarIn = (name) => JSON.parse(readFileSync(
  join(process.env.DSHGO_PERSISTENT_DIR, 'backups', String(name).replace(/\.tar$/, '.json')), 'utf8'))
const firstSidecar = sidecarIn(status.result.name)
assert.equal(firstSidecar.workspaces.length, 0, 'a scope without workspace packs none')
assert.ok(firstSidecar.settings.length >= 1, 'settings were part of the scope')

const view2 = versionView
const viewText = JSON.stringify(view2)
registered.panels.backup.actions.openSettings()
assert.ok(JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' })).includes('备份数量'), 'details live in 设置与说明')
registered.panels.backup.actions.closeSettings()
// no raw english phase leaked into the status line
assert.equal(/\bdone\b|\bfailed\b/.test(viewText), false, 'view leaks raw phase: ' + viewText.slice(0, 200))
// status line reports the finished backup in Chinese
assert.ok(viewText.includes('完成'), 'status should say 完成')
// ... exactly once: the next render drops it instead of keeping a banner
const viewAgain = JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' }))
assert.equal(viewAgain.includes('完成'), false, 'a finished status is painted once, then cleared')
// list rows use short local time, not the UTC ISO stamp
assert.ok(/\d{2}-\d{2} \d{2}:\d{2}/.test(viewText), 'row title should be local time')
const archiveRows = view2.children.find((node) => node.type === 'list').items
for (const row of archiveRows) {
  // the raw filename lives in action args; the painted title must stay short
  assert.equal(/20261208/.test(`${row.title}${row.subtitle}`), false, 'row title should not contain the raw stamp')
}

const pick = registered.panels.backup.actions.pick({}, { value: { index: '0' } })
assert.ok(pick.patch.selectedLabel.startsWith('已选择'))
// the picked row must be visibly marked, and the view must re-render
assert.equal(pick.refresh, true, 'pick should refresh so the marker moves')
const pickedView = registered.panels.backup.view({}, { locale: 'zh-CN' })
const actions = registered.panels.backup.actions
assert.deepEqual(pickedView.children[1].items.map(x => x.label), ['全部恢复', '取消'])
assert.ok(!JSON.stringify(pickedView).includes('openPicker'))
async function previewAll() {
  const effect = actions.previewAll()
  const result = await effect.result(new AbortController().signal)
  assert.equal(result.toast, '请核对恢复范围')
  assert.match(JSON.stringify(registered.panels.backup.view({}, {})), /确认恢复/)
}
await previewAll()
assert.ok(JSON.stringify(pickedView).includes('删除这份备份'), 'selecting shows the restore rows')
const pickedRow = pickedView.children.find((node) => node.type === 'list').items.find((item) => item.tone === 'info')
assert.ok(pickedRow, 'the picked archive is marked by tone')
// cancel must clear the selection, not just toast
const cancelled = registered.panels.backup.actions.restoreNow({}, { value: { confirmed: false } })
assert.equal(cancelled.toast, '已取消')
assert.equal(cancelled.patch.selectedLabel, '未选择备份')
// the App repaints list rows only when the view is re-requested: without refresh the
// row keeps its "已选" marker while the label already says 未选择备份
assert.equal(cancelled.refresh, true, 'cancel must refresh the view, not only patch the label')
assert.equal(JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' })).includes('删除这份备份'), false, 'selection cleared')
const restore = registered.panels.backup.actions.restoreNow({}, { value: { confirmed: true } })
assert.equal(typeof restore.toast, 'string')

// delete needs two taps and must not touch the file on the first one
const pickAgain = registered.panels.backup.actions.pick({}, { value: { index: '0' } })
assert.ok(pickAgain.patch.selectedLabel.startsWith('已选择'))
const firstTap = registered.panels.backup.actions.deleteSelected()
assert.equal(firstTap.toast, '再点一次「确认删除所选」')
assert.ok(existsSync(archive), 'first tap must not delete')
const armedView = JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' }))
assert.ok(armedView.includes('再点一次确认删除'), 'the row asks for confirmation')

const secondTap = registered.panels.backup.actions.deleteSelected()
assert.equal(secondTap.toast, '已删除该备份')
assert.equal(existsSync(archive), false, 'archive deleted')
assert.equal(secondTap.patch.selectedLabel, '未选择备份')
const afterView = registered.panels.backup.view({}, { locale: 'zh-CN' })
assert.ok(!JSON.stringify(afterView).includes('再点一次确认删除'), 'disarmed after delete')

// the recovery note opens inside the panel (no file-open effect exists in the protocol)
const mainView = registered.panels.backup.view({}, { locale: 'zh-CN' })
const actionsNode = mainView.children.find((node) => node.type === 'actions')
assert.equal(actionsNode.items.length, 2, 'two actions: backup / refresh')
assert.ok(mainView.children.some((node) => node.type === 'list' && node.items.some((item) => item.action === 'openSettings')), 'settings entry present')

const opened = registered.panels.backup.actions.openNote()
assert.equal(opened.refresh, true)
const noteViewJson = JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' }))
assert.ok(noteViewJson.includes('恢复说明'), 'note view renders the note')
assert.ok(noteViewJson.includes('装回插件'), 'note keeps the reinstall steps')
assert.ok(noteViewJson.includes('复制完整说明'), 'the full note is one tap away')
const copied = registered.panels.backup.actions.copyNote()
assert.ok(typeof copied.copy === 'string' && copied.copy.includes('恢复说明'), 'copy carries the note text')
registered.panels.backup.actions.closeNote()
assert.ok(JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' })).includes('设置与说明'), 'back to the panel')

// the delete test removed every archive: make a fresh one for the picker
execFileSync(process.execPath, [new URL('../bin/dshgo-backup.mjs', import.meta.url).pathname, 'export', '--dsh-home', HOME, '--json'], {
  encoding: 'utf8',
  env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
})

// pick one session out of the multi-session archive
const repick = registered.panels.backup.actions.pick({}, { value: { index: '0' } })
actions.toggleDetails()
assert.ok(repick.patch.selectedLabel.startsWith('已选择'))
const withPicker = registered.panels.backup.view({}, { locale: 'zh-CN' })
const withPickerActions = withPicker.children.find((node) => node.type === 'actions')
// the protocol caps one actions row at four entries
assert.ok(withPickerActions.items.length <= 4, 'actions stay within the protocol limit')
const pickerEntry = withPicker.children
  .filter((node) => node.type === 'list')
  .flatMap((node) => node.items)
  .find((item) => item.action === 'openPicker')
assert.ok(pickerEntry, 'multi-session archive must offer 挑会话')
assert.equal(pickerEntry.title, '恢复一个会话')

// Reproduce the reported bug: the sidecar keeps scan order, the picker paints
// newest-first. Rewrite the sidecar ascending so the two orders are exact mirrors.
const storeDir = join(process.env.DSHGO_PERSISTENT_DIR, 'backups')
const tars = readdirSync(storeDir).filter((name) => name.endsWith('.tar'))
assert.equal(tars.length, 1, 'one fresh archive')
const sidecarFile = join(storeDir, tars[0].replace(/\.tar$/, '.json'))
const sidecar = JSON.parse(readFileSync(sidecarFile, 'utf8'))
assert.equal(sidecar.sessions.length, 3, 'archive holds three sessions')
assert.equal(sidecar.manifest, undefined, 'the sidecar must not duplicate the manifest')
sidecar.sessions = [...sidecar.sessions].sort((a, b) => a.createdAt - b.createdAt)
writeFileSync(sidecarFile, JSON.stringify(sidecar, null, 2))

const openedPicker = registered.panels.backup.actions.openPicker()
assert.equal(openedPicker.refresh, true)
const pickerView = registered.panels.backup.view({}, { locale: 'zh-CN' })
assert.ok(JSON.stringify(pickerView).includes('选择会话'), 'picker view rendered')
const pickerRows = () => registered.panels.backup.view({}, { locale: 'zh-CN' })
  .children.find((node) => node.type === 'list').items
const markedRows = (rows) => rows.filter((row) => row.trailing === '已选')
const rows = pickerRows()
assert.equal(rows.length, 3, 'picker lists every session of the archive')
assert.equal(rows[0].title, '…el-third', 'newest session painted first')

// tapping the first row must mark the first row, not its mirror in the sidecar
const pickedOne = registered.panels.backup.actions.pickSession({}, { value: rows[0].action.args })
assert.equal(pickedOne.refresh, true, 'picking must repaint the rows')
assert.equal(pickedOne.patch.pickedLabel, `将恢复：${rows[0].title}`, 'label names the tapped session')
const afterPick = markedRows(pickerRows())
assert.equal(afterPick.length, 1, 'exactly one row marked')
assert.equal(afterPick[0].title, rows[0].title, 'marker stays on the tapped row')

// the id travels with the row; an index still resolves against display order
assert.equal(typeof rows[0].action.args.id, 'string')
const byIndex = registered.panels.backup.actions.pickSession({}, { value: { index: '1' } })
assert.equal(byIndex.patch.pickedLabel, `将恢复：${rows[1].title}`, 'index args stay in display order')
assert.equal(markedRows(pickerRows())[0].title, rows[1].title, 'index pick marks that displayed row')

// 0.1.16 and earlier nested a full manifest in the sidecar: those archives stay
// restorable, so the panel must read both shapes
writeFileSync(sidecarFile, JSON.stringify({
  format: sidecar.format,
  formatVersion: sidecar.formatVersion,
  sha256: sidecar.sha256,
  manifest: { createdAt: sidecar.createdAt, sessions: sidecar.sessions, settings: sidecar.settings, totals: sidecar.totals },
}, null, 2))
assert.equal(pickerRows().length, 3, 'a legacy sidecar still lists every session')

const cancelOne = registered.panels.backup.actions.restoreOne({}, { value: { confirmed: false } })
assert.equal(cancelOne.toast, '已取消')
assert.equal(cancelOne.patch.pickedLabel, '未选择会话')

const target = pickerRows()[1]
registered.panels.backup.actions.pickSession({}, { value: target.action.args })
const startedAt = new Date().toISOString()
const startOne = registered.panels.backup.actions.restoreOne({}, { value: { confirmed: true } })
assert.equal(typeof startOne.toast, 'string')

const restoreStatus = await waitForJob('restore', startedAt)
assert.equal(restoreStatus.state, 'done', `restore state: ${restoreStatus.state} ${restoreStatus.error ?? ''}`)
assert.equal(restoreStatus.result.restored, 1, 'exactly one session restored')
assert.equal(restoreStatus.result.sessions.length, 1)
assert.equal(restoreStatus.result.sessions[0].originalId, target.action.args.id, 'the tapped session is the one restored')
assert.ok(restoreStatus.result.unselected > 0, 'untouched sessions reported as unselected')

// settings are restored from their own entry, and must not write session copies
const settingsRows = registered.panels.backup.view({}, { locale: 'zh-CN' }).children
  .filter((node) => node.type === 'list')
  .flatMap((node) => node.items)
const settingsRow = settingsRows.find((item) => item.action?.id === 'restoreSettings')
assert.ok(settingsRow, 'backup with settings offers 恢复设置')
const armed = registered.panels.backup.actions.restoreSettings({}, { value: { scope: 'low' } })
assert.equal(armed.refresh, true)
const armedRow = registered.panels.backup.view({}, { locale: 'zh-CN' }).children
  .filter((node) => node.type === 'list')
  .flatMap((node) => node.items)
  .find((item) => item.action?.id === 'restoreSettings')
assert.match(armedRow.subtitle, /再点一次/)
const settingsStartedAt = new Date().toISOString()
const settingsStart = registered.panels.backup.actions.restoreSettings({}, { value: { scope: 'low' } })
assert.equal(typeof settingsStart.toast, 'string')
const settingsJob = await waitForJob('restore', settingsStartedAt)
assert.equal(settingsJob.result.settingsOnly, true)
assert.equal(settingsJob.result.restored, 0, 'settings-only writes no sessions')
assert.ok(settingsJob.result.settings.restored >= 1, 'settings were restored')

const exportSession = registered.handlers['export-session']({ sessionId: id })
assert.equal(typeof exportSession.toast, 'string')
// wait for it: a running job holds the lock, and the next section exports again
const exportSessionJob = await waitForJob('export-session')
assert.ok(TEMPORAL_OK(exportSessionJob), `export-session finished: ${exportSessionJob.state}`)

// a corrupt sidecar timestamp must not take the whole picker down
const extremeSidecar = JSON.parse(readFileSync(sidecarFile, 'utf8'))
extremeSidecar.manifest.sessions[0].createdAt = 1e20
writeFileSync(sidecarFile, JSON.stringify(extremeSidecar, null, 2))
registered.panels.backup.actions.openPicker()
const extremeView = registered.panels.backup.view({}, { locale: 'zh-CN' })
assert.ok(JSON.stringify(extremeView).includes('选择会话'), 'picker survives an out-of-range timestamp')
registered.panels.backup.actions.closePicker()

// a crashed CLI leaves state=running behind: the panel must repair it instead of
// claiming a task is still going
const staleJob = '20991231-235959-export-dead'
mkdirSync(join(HOME, 'dsh-go-backup', 'jobs', staleJob), { recursive: true })
writeFileSync(join(HOME, 'dsh-go-backup', 'jobs', staleJob, 'status.json'), JSON.stringify({
  id: staleJob,
  kind: 'export',
  label: '备份会话',
  state: 'running',
  phase: 'sessions',
  progress: 40,
  startedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  pid: 999999,
  result: null,
  error: null,
}))
const staleView = JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' }))
assert.equal(staleView.includes('进行中'), false, 'dead job must not claim to be running')
assert.ok(staleView.includes('进程已退出'), 'dead job is reported as interrupted')
const staleStatus = JSON.parse(readFileSync(join(HOME, 'dsh-go-backup', 'jobs', staleJob, 'status.json'), 'utf8'))
assert.equal(staleStatus.state, 'failed', 'status file repaired on disk too')
rmSync(join(HOME, 'dsh-go-backup', 'jobs', staleJob), { recursive: true, force: true })

// a job whose process is alive keeps its progress line on screen
const liveJob = '20991231-235957-export-live'
mkdirSync(join(HOME, 'dsh-go-backup', 'jobs', liveJob), { recursive: true })
writeFileSync(join(HOME, 'dsh-go-backup', 'jobs', liveJob, 'status.json'), JSON.stringify({
  id: liveJob,
  kind: 'export',
  label: '备份会话',
  state: 'running',
  phase: 'sessions',
  progress: 40,
  startedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  pid: process.pid,
  result: null,
  error: null,
}))
const liveView = JSON.stringify(panelView())
assert.ok(liveView.includes('进行中'), 'a live job shows it is running')
assert.ok(liveView.includes('40%'), 'a live job shows progress')
rmSync(join(HOME, 'dsh-go-backup', 'jobs', liveJob), { recursive: true, force: true })

// 7.4: a spawned process can still be booting before it writes CLI state.
const launchJob = 'panel-launch-state'
const launchDir = join(HOME, 'dsh-go-backup', 'jobs', launchJob)
mkdirSync(launchDir, { recursive: true })
const launchFile = join(launchDir, 'status.json')
const launchStatus = {
  id: launchJob, kind: 'restore', label: '恢复备份', state: 'queued', phase: 'queued',
  startedAt: new Date(Date.now() + 1000).toISOString(), updatedAt: '2000-01-01T00:00:00Z',
  pid: process.pid, launch: 'spawned', logFile: null,
}
writeFileSync(launchFile, JSON.stringify(launchStatus))
assert.match(JSON.stringify(panelView()), /启动中/)
assert.equal(JSON.parse(readFileSync(launchFile, 'utf8')).state, 'queued', 'a live startup is never declared failed by age')
writeFileSync(launchFile, JSON.stringify({ ...launchStatus, pid: 999999 }))
panelView()
assert.match(detailJson(), /启动后.*退出/)
assert.equal(JSON.parse(readFileSync(launchFile, 'utf8')).phase, 'startup')
writeFileSync(launchFile, JSON.stringify({ ...launchStatus, pid: null, launch: 'pending' }))
assert.match(JSON.stringify(panelView()), /启动超时/)
assert.equal(JSON.parse(readFileSync(launchFile, 'utf8')).state, 'queued', 'unknown launch result is not proof it never started')
rmSync(launchDir, { recursive: true, force: true })

// Synchronous and asynchronous spawn errors must both persist a real failure.
const realSpawn = childProcess.spawn
try {
  for (const asynchronous of [false, true]) {
    childProcess.spawn = () => {
      const error = new Error('synthetic spawn unavailable')
      if (!asynchronous) throw error
      const child = new EventEmitter()
      child.unref = () => {}
      queueMicrotask(() => child.emit('error', error))
      return child
    }
    syncBuiltinESMExports()
    registered.handlers['export-session']({ sessionId: id })
    await new Promise((resolve) => setImmediate(resolve))
    const status = statusFile()
    assert.equal(status.state, 'failed')
    assert.equal(status.phase, 'startup')
    assert.match(status.error, /synthetic spawn unavailable/)
    assert.ok(status.finishedAt)
    assert.match(detailJson(), /synthetic spawn unavailable/)
  }
} finally {
  childProcess.spawn = realSpawn
  syncBuiltinESMExports()
}

// --- plugin restore entry (phase H) ----------------------------------------
// A fake `dsh` on PATH: the CLI shells out to `dsh plugin add`, and the smoke
// test must see that call without touching a real profile.
const stubDir = join(tmpdir(), `dshgo-smoke-stub-${process.pid}`)
const stubLog = join(stubDir, 'calls.log')
mkdirSync(stubDir, { recursive: true })
writeFileSync(join(stubDir, 'dsh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${stubLog}"\nexit 0\n`)
chmodSync(join(stubDir, 'dsh'), 0o755)
process.env.PATH = `${stubDir}:/usr/local/bin:/usr/bin:/bin`
const stubCalls = () => (existsSync(stubLog) ? readFileSync(stubLog, 'utf8').split('\n').filter(Boolean) : [])

const pluginSrc = join(tmpdir(), `dshgo-smoke-plugin-${process.pid}`)
const profileDir = join(HOME, 'profiles', 'web')
function writeSmokePlugin(name) {
  mkdirSync(join(pluginSrc, name, 'lib'), { recursive: true })
  writeFileSync(join(pluginSrc, name, 'package.json'), JSON.stringify({
    name,
    version: '0.3.0',
    type: 'module',
    main: 'lib/index.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    engines: { dsh: '>=0.2.1-rc.2 <0.3.0-0 || ^0.3.0-rc.1', node: '>=22.15.0' },
    dshGo: { v: 1, contributes: { panels: [{ id: `${name}-panel` }] } },
  }, null, 2))
  writeFileSync(join(pluginSrc, name, 'lib', 'index.js'), 'export const name = 1\n')
  writeFileSync(join(pluginSrc, name, 'cordis.patch.yml'), 'patch: "1.0.0"\n')
}
function registerSmokePlugins(names) {
  mkdirSync(profileDir, { recursive: true })
  const dependencies = {}
  for (const name of names) dependencies[name] = `link:${join(pluginSrc, name)}`
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dsh: { profile: { bundles: names } },
    dependencies,
  }, null, 2))
}
function exportWithPlugins() {
  execFileSync(process.execPath, [new URL('../bin/dshgo-backup.mjs', import.meta.url).pathname, 'export', '--with', 'sessions,plugins', '--dsh-home', HOME, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
  })
}
const panelRows = () => registered.panels.backup.view({}, { locale: 'zh-CN' }).children
  .filter((node) => node.type === 'list')
  .flatMap((node) => node.items)
const pluginRowOf = () => panelRows().find((item) => item.action?.id === 'installPlugin')

writeSmokePlugin('local-smoke')
registerSmokePlugins(['local-smoke'])
exportWithPlugins()
// a reinstall looks like this: the archive knows the plugin, the profile does not
rmSync(profileDir, { recursive: true, force: true })

// the sidecar has to carry enough for the panel to say "已存在" before anything runs
const smokeStore = join(process.env.DSHGO_PERSISTENT_DIR, 'backups')
// three exports can land in the same second, and the collision suffix is not
// ordered by time: pick the sidecar that actually carries a plugin
const smokeSidecars = readdirSync(smokeStore)
  .filter((name) => name.endsWith('.json'))
  .map((name) => JSON.parse(readFileSync(join(smokeStore, name), 'utf8')))
  .filter((sidecar) => Array.isArray(sidecar.plugins) && sidecar.plugins.length > 0)
assert.equal(smokeSidecars.length, 1, 'one export carries the plugin')
const smokeSidecar = smokeSidecars[0]
assert.equal(smokeSidecar.plugins.length, 1, 'the sidecar lists the plugin')
assert.equal(smokeSidecar.plugins[0].safeName, 'local-smoke')
assert.equal(smokeSidecar.plugins[0].restorable, true)

registered.panels.backup.actions.pick({}, { value: { index: '0' } })
actions.toggleDetails()
const pluginEntry = panelRows().find((item) => item.action === 'openPlugins')
assert.ok(pluginEntry, 'an archive with plugins offers 恢复插件')
assert.equal(pluginEntry.title, '恢复插件')
assert.match(pluginEntry.subtitle, /1 个/)

const openedPlugins = registered.panels.backup.actions.openPlugins()
assert.equal(openedPlugins.refresh, true)
const pluginViewJson = JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' }))
assert.ok(pluginViewJson.includes('恢复插件'), 'plugin view rendered')
assert.ok(pluginViewJson.length < 32768, 'plugin view stays inside the size budget')
const firstPluginRow = pluginRowOf()
assert.ok(firstPluginRow, 'plugin row painted')
assert.equal(firstPluginRow.title, 'local-smoke')
assert.match(firstPluginRow.subtitle, /本地源码/)
assert.equal(/已存在/.test(firstPluginRow.subtitle), false, 'no conflict before the payload is installed')

// one tap arms; only the second one installs
const armedPlugin = registered.panels.backup.actions.installPlugin({}, { value: firstPluginRow.action.args })
assert.match(armedPlugin.toast, /再点一次/)
assert.match(pluginRowOf().subtitle, /再点一次/, 'the armed row says so')
assert.equal(stubCalls().length, 0, 'arming installs nothing')

const pluginStartedAt = new Date().toISOString()
const installTap = registered.panels.backup.actions.installPlugin({}, { value: firstPluginRow.action.args })
assert.equal(typeof installTap.toast, 'string')
const installJob = await waitForJob('restore', pluginStartedAt)
assert.equal(installJob.state, 'done', `plugin install job: ${installJob.state} ${installJob.error ?? ''}`)
assert.equal(installJob.result.plugins.installed, 1)
assert.ok(existsSync(join(HOME, 'dsh-go', 'plugins', 'local-smoke', 'package.json')), 'plugin payload installed')
assert.ok(stubCalls().some((line) => /^plugin --profile web add /.test(line)), 'dsh plugin add ran')

// now the payload exists: the row must say so instead of offering a silent relink
assert.match(pluginRowOf().subtitle, /已存在 · 将跳过（命令行 --force 可覆盖）/)
const refusedInstall = registered.panels.backup.actions.installPlugin({}, { value: pluginRowOf().action.args })
assert.match(refusedInstall.toast, /--force/, 'the panel says where the override lives')
registered.panels.backup.actions.closePlugins()
assert.ok(JSON.stringify(panelView()).includes('按需恢复'), 'back from the plugin view')

// 全部恢复 is the literal one-tap restore: data first, then the plugins in the
// archive (an already installed copy is skipped, never overwritten)
writeSmokePlugin('local-second')
registerSmokePlugins(['local-smoke', 'local-second'])
exportWithPlugins()
rmSync(profileDir, { recursive: true, force: true })
registered.panels.backup.actions.pick({}, { value: { index: '0' } })
await previewAll()
const callsBeforeFull = stubCalls().length
const fullStartedAt = new Date().toISOString()
const fullStart = registered.panels.backup.actions.restoreNow({}, { value: { confirmed: true } })
assert.equal(typeof fullStart.toast, 'string')
const fullJob = await waitForJob('restore', fullStartedAt)
assert.ok(fullJob.result, `full restore finished: ${fullJob.state} ${fullJob.error ?? ''}`)
assert.equal(existsSync(join(HOME, 'dsh-go', 'plugins', 'local-second', 'package.json')), true, '全部恢复 installs the plugin')
assert.ok(stubCalls().length > callsBeforeFull, '全部恢复 ran dsh plugin add')
assert.ok(fullJob.result.needRestart.some((line) => line.includes('插件')), 'the restart is asked for')

// --- scope with workspace, and the workspace restore entry (phase I) -------
registered.panels.backup.actions.backupNow()
const scopeForWorkspace = registered.panels.backup.actions.backupRange({}, { value: { values: ['sessions', 'workspace'] } })
assert.equal(scopeForWorkspace.refresh, true)
assert.ok(JSON.stringify(panelView()).includes('工作区'), 'the scope view counts workspaces')
const wsStartedAt = new Date().toISOString()
registered.panels.backup.actions.startBackup()
const wsExport = await waitForJob('export', wsStartedAt)
assert.ok(TEMPORAL_OK(wsExport), `workspace export: ${wsExport.state} ${wsExport.error ?? ''}`)
const wsSidecar = sidecarIn(wsExport.result.name)
assert.equal(wsSidecar.workspaces.length, 1, 'the workspace went into the archive')
assert.equal(wsSidecar.workspaces[0].originalPath, WS)

// select by name: same-second exports make an index unreliable
const pickedWs = registered.panels.backup.actions.pick({}, { value: { file: wsExport.result.name } })
actions.toggleDetails()
assert.ok(pickedWs.patch.selectedLabel.startsWith('已选择'))
const wsRow = rowsOf(panelView()).find((item) => item.action === 'openWorkspaces')
assert.ok(wsRow, 'an archive with workspaces offers 恢复工作区')
assert.match(wsRow.subtitle, /1 个/)

// the original path exists with content: the plan writes beside it, never into it
const openedWs = registered.panels.backup.actions.openWorkspaces()
assert.equal(openedWs.refresh, true)
assert.ok(JSON.stringify(panelView()).includes('恢复工作区'), 'workspace view rendered')
assert.ok(rowsOf(panelView()).some((item) => item.action?.id === 'toggleOverwrite'), 'an occupied target offers the overwrite toggle')
assert.equal(rowsOf(panelView()).some((item) => item.action?.id === 'toggleInPlace'), false, 'a non-empty target has no in-place toggle')
assert.equal(rowsOf(panelView()).filter((item) => item.title === WS).length, 1, 'each workspace is listed with its path')

const wsRestoreStart = new Date().toISOString()
const wsStart = registered.panels.backup.actions.restoreWorkspaces({}, { value: { confirmed: true } })
assert.equal(typeof wsStart.toast, 'string')
const wsJob = await waitForJob('restore', wsRestoreStart)
assert.ok(TEMPORAL_OK(wsJob), `workspace restore: ${wsJob.state} ${wsJob.error ?? ''}`)
assert.equal(wsJob.result.workspaces.restored, 1)
assert.equal(wsJob.result.restored, 0, 'a workspace-only restore writes no session')
assert.match(wsJob.result.workspacePaths[0], /-restored-\d{8}-\d{6}$/)
assert.ok(existsSync(join(wsJob.result.workspacePaths[0], 'src', 'index.js')), 'the files came back beside the original')
assert.ok(existsSync(join(WS, 'src', 'index.js')), 'the original directory is untouched')

// a new machine: the original path is gone, so it lands exactly there
rmSync(WS, { recursive: true, force: true })
registered.panels.backup.actions.openWorkspaces()
assert.equal(rowsOf(panelView()).some((item) => item.action?.id === 'toggleOverwrite'), false, 'nothing to overwrite')
assert.ok(JSON.stringify(panelView()).includes(WS), 'the preview names the original path')
const freshStart = new Date().toISOString()
registered.panels.backup.actions.restoreWorkspaces({}, { value: { confirmed: true } })
const freshJob = await waitForJob('restore', freshStart)
assert.equal(freshJob.result.workspacePaths[0], WS, 'a missing original path is restored as-is')
assert.ok(existsSync(join(WS, 'src', 'index.js')))

// an empty leftover directory: the panel offers to fill it in place
rmSync(WS, { recursive: true, force: true })
mkdirSync(WS, { recursive: true })
registered.panels.backup.actions.openWorkspaces()
const inPlaceRow = rowsOf(panelView()).find((item) => item.action?.id === 'toggleInPlace')
assert.ok(inPlaceRow, 'an empty target offers in-place restore')
const toggledInPlace = registered.panels.backup.actions.toggleInPlace()
assert.equal(toggledInPlace.refresh, true)
assert.match(rowsOf(panelView()).find((item) => item.action?.id === 'toggleInPlace').subtitle, /已开启/)
const inPlaceStart = new Date().toISOString()
registered.panels.backup.actions.restoreWorkspaces({}, { value: { confirmed: true } })
const inPlaceJob = await waitForJob('restore', inPlaceStart)
assert.equal(inPlaceJob.result.workspacePaths[0], WS, 'the empty directory is filled in place')
assert.ok(existsSync(join(WS, 'src', 'index.js')))
registered.panels.backup.actions.closeWorkspaces()

// 全部恢复 is --all: workspace first, then sessions, then the default settings,
// then whatever plugins the archive carries (this one has none)
const allStart = new Date().toISOString()
await previewAll()
registered.panels.backup.actions.restoreNow({}, { value: { confirmed: true } })
const allJob = await waitForJob('restore', allStart)
assert.equal(allJob.result.workspaces.restored, 1, '全部恢复 restores the workspace')
assert.ok(allJob.result.restored >= 1, '全部恢复 restores sessions afterwards')
assert.equal(existsSync(join(HOME, 'dsh-go', 'plugins', 'local-second', 'package.json')), true, 'an installed plugin is left in place')

// 25 workspaces would blow the view budget: only 20 rows plus a hint
const manySidecar = sidecarIn(wsExport.result.name)
manySidecar.workspaces = Array.from({ length: 25 }, (_, index) => ({
  key: `w${index + 1}`,
  originalPath: join(tmpdir(), `dshgo-missing-ws-${process.pid}-${index}`),
  files: 0,
  bytes: 0,
  skipped: [],
}))
writeFileSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups', `${String(wsExport.result.name).replace(/\.tar$/, '')}.json`), JSON.stringify(manySidecar))
actions.pick({}, { value: { file: wsExport.result.name } })
actions.toggleDetails()
registered.panels.backup.actions.openWorkspaces()
const budgetJson = JSON.stringify(panelView())
assert.ok(budgetJson.length < 32768, 'the workspace view stays inside the size budget')
assert.ok(budgetJson.includes('只列出前 20'), 'the hint points the rest at the CLI')
assert.equal(rowsOf(panelView()).filter((item) => String(item.title ?? '').includes('dshgo-missing-ws-')).length, 20)
registered.panels.backup.actions.closeWorkspaces()

// the CLI skips a workspace nested inside another; the preview must say so
// rather than promise a landing path the restore will never write
const nestedSidecar = sidecarIn(wsExport.result.name)
nestedSidecar.workspaces = [
  { key: 'w2', originalPath: WS, files: 9, bytes: 2048 },
  { key: 'w1', originalPath: join(WS, 'nested'), files: 2, bytes: 1024 },
]
writeFileSync(join(process.env.DSHGO_PERSISTENT_DIR, 'backups', `${String(wsExport.result.name).replace(/\.tar$/, '')}.json`), JSON.stringify(nestedSidecar))
registered.panels.backup.actions.openWorkspaces()
const nestedJson = JSON.stringify(panelView())
assert.ok(nestedJson.includes('包含在'), 'a nested workspace is marked as skipped')
assert.ok(nestedJson.includes('--workspace w1'), 'the skipped row says how to restore it alone')
assert.equal(nestedJson.includes('nested-restored'), false, 'a skipped row promises no landing path')
registered.panels.backup.actions.closeWorkspaces()

// a restarted engine reloads the last scope from disk, in canonical order
writeFileSync(prefsFile, JSON.stringify({ backupRange: ['plugins', 'workspace'] }))
const registered2 = { panels: {}, handlers: {} }
const fresh = await import(`../lib/index.js?restart=${Date.now()}`)
fresh.apply({ inject: (names, fn) => fn(hostCtx(registered2)) })
registered2.panels.backup.actions.backupNow()
const freshRange = registered2.panels.backup.view({}, { locale: 'zh-CN' }).children.find((node) => node.type === 'options')
assert.deepEqual(freshRange.selected, ['workspace', 'plugins'], 'the saved scope comes back in canonical order')
assert.equal(JSON.parse(readFileSync(prefsFile, 'utf8')).version, 2, 'a legacy panel file is migrated on reload')
assert.equal(JSON.parse(readFileSync(prefsFile, 'utf8')).includeArchived, false)

// R5: an archive that never reached shared storage must say so, loudly
const privateOnlyJob = '20991231-235959-export-private'
mkdirSync(join(HOME, 'dsh-go-backup', 'jobs', privateOnlyJob), { recursive: true })
writeFileSync(join(HOME, 'dsh-go-backup', 'jobs', privateOnlyJob, 'status.json'), JSON.stringify({
  id: privateOnlyJob,
  kind: 'export',
  label: '备份 2 类',
  state: 'done',
  phase: 'done',
  progress: 100,
  startedAt: '2099-12-31T23:59:59.000Z',
  updatedAt: '2099-12-31T23:59:59.000Z',
  pid: 1,
  result: { name: `${privateOnlyJob}.tar`, persistentPath: null, warnings: ['共享存储不可写'] },
  error: null,
}))
const privateView = JSON.stringify(panelView())
assert.ok(privateView.includes('只在私有目录'), 'a private-only archive is called out')
assert.ok(privateView.includes('卸载 App 会一起丢'), 'the callout says what is at stake')
rmSync(join(HOME, 'dsh-go-backup', 'jobs', privateOnlyJob), { recursive: true, force: true })

// a finished restore has to say where it landed: the app's workspace list is
// a separate registry and nothing gets added to it automatically
const restoreJob = '20991231-235958-restore-landed'
const landedWs = join(tmpdir(), `dshgo-landed-ws-${process.pid}`)
mkdirSync(join(HOME, 'dsh-go-backup', 'jobs', restoreJob), { recursive: true })
writeFileSync(join(HOME, 'dsh-go-backup', 'jobs', restoreJob, 'status.json'), JSON.stringify({
  id: restoreJob,
  kind: 'restore',
  label: '恢复工作区',
  state: 'done',
  phase: 'done',
  progress: 100,
  startedAt: '2099-12-31T23:59:58.000Z',
  updatedAt: '2099-12-31T23:59:58.000Z',
  pid: 1,
  result: {
    restored: 0,
    workspacePaths: [landedWs],
    workspaces: { restored: 1, failed: 0, skipped: 1 },
    needRestart: ['工作区未单独恢复：/root/workspace/dshgo-backup（已包含在工作区 w2）'],
  },
  error: null,
}))
actions.cancelSelection()
assert.doesNotMatch(JSON.stringify(panelView()), /落点与提醒|恢复完成/)
assert.ok(rowsOf(panelView()).some(row => row.action === 'openHistory'))
const landedJson = detailJson()
assert.ok(landedJson.includes(landedWs), 'the detail view names the directory the restore wrote')
assert.ok(landedJson.includes('添加工作区'), 'and says the app list needs a manual add')
const copiedRow = registered.panels.backup.actions.copyPath({}, { value: { path: landedWs } })
assert.equal(copiedRow.copy, landedWs, 'tapping the row copies the path')
assert.equal(copiedRow.toast, '路径已复制')
assert.equal(registered.panels.backup.actions.copyPath({}, {}).toast, '没有可复制的路径')
rmSync(join(HOME, 'dsh-go-backup', 'jobs', restoreJob), { recursive: true, force: true })

// with the host registry available the panel adds the directory itself
const autoJob = '20991231-235956-restore-auto'
const autoWs = join(tmpdir(), `dshgo-auto-ws-${process.pid}`)
mkdirSync(autoWs, { recursive: true })
mkdirSync(join(HOME, 'dsh-go-backup', 'jobs', autoJob), { recursive: true })
writeFileSync(join(HOME, 'dsh-go-backup', 'jobs', autoJob, 'status.json'), JSON.stringify({
  id: autoJob,
  kind: 'restore',
  label: '恢复工作区',
  state: 'done',
  phase: 'done',
  progress: 100,
  startedAt: '2099-12-31T23:59:57.000Z',
  updatedAt: '2099-12-31T23:59:57.000Z',
  pid: 1,
  result: { restored: 0, workspacePaths: [autoWs], workspaces: { restored: 1, failed: 0, skipped: 0 } },
  error: null,
}))
registryEnabled = true
panelView()
const pendingJson = detailJson()
assert.match(pendingJson, /正在加入/)
await new Promise((resolve) => setTimeout(resolve, 20))
const addedJson = detailJson()
assert.ok(addedJson.includes('已加入 App 的工作区列表'), 'the landing directory is added to the host registry')
assert.deepEqual(fakeRegistry.created, [autoWs], 'the host create() got the restored path')

// a refused create falls back to the manual instruction instead of lying
const failedJob = '20991231-235955-restore-refused'
const refusedWs = join(tmpdir(), `dshgo-refused-ws-${process.pid}`)
mkdirSync(refusedWs, { recursive: true })
mkdirSync(join(HOME, 'dsh-go-backup', 'jobs', failedJob), { recursive: true })
writeFileSync(join(HOME, 'dsh-go-backup', 'jobs', failedJob, 'status.json'), JSON.stringify({
  id: failedJob,
  kind: 'restore',
  label: '恢复工作区',
  state: 'done',
  phase: 'done',
  progress: 100,
  startedAt: '2099-12-31T23:59:58.000Z',
  updatedAt: '2099-12-31T23:59:58.000Z',
  pid: 1,
  result: { restored: 0, workspacePaths: [refusedWs], workspaces: { restored: 1, failed: 0, skipped: 0 } },
  error: null,
}))
fakeRegistry.fail = '路径不存在'
panelView()
await new Promise((resolve) => setTimeout(resolve, 20))
const refusedJson = detailJson()
assert.ok(refusedJson.includes('自动加入失败'), 'a refused create says so')
assert.ok(refusedJson.includes('添加工作区'), 'and keeps the manual instruction')
fakeRegistry.fail = null

// a landing directory the user already deleted is not an error to shout about
const goneJob = '20991231-235959-restore-gone'
const goneWs = join(tmpdir(), `dshgo-gone-ws-${process.pid}`)
mkdirSync(join(HOME, 'dsh-go-backup', 'jobs', goneJob), { recursive: true })
writeFileSync(join(HOME, 'dsh-go-backup', 'jobs', goneJob, 'status.json'), JSON.stringify({
  id: goneJob,
  kind: 'restore',
  label: '恢复工作区',
  state: 'done',
  phase: 'done',
  progress: 100,
  startedAt: '2099-12-31T23:59:59.000Z',
  updatedAt: '2099-12-31T23:59:59.000Z',
  pid: 1,
  result: { restored: 0, workspacePaths: [goneWs], workspaces: { restored: 1, failed: 0, skipped: 0 } },
  error: null,
}))
fakeRegistry.created = []
panelView()
await new Promise((resolve) => setTimeout(resolve, 20))
const goneJson = detailJson()
assert.ok(goneJson.includes('已经不在了'), 'a deleted landing directory gets a plain explanation')
assert.deepEqual(fakeRegistry.created, [], 'a missing directory is never handed to the registry')

// the outcome is remembered on disk, so reopening the panel (or a restart)
// neither re-adds the directory nor claims it is still working
const prefsAfter = JSON.parse(readFileSync(prefsFile, 'utf8'))
assert.equal(prefsAfter.restoreRegistrations?.[autoJob], 'added', 'the added restore is remembered')
assert.equal(prefsAfter.restoreRegistrations?.[failedJob], 'failed', 'the refused one is remembered too')
assert.equal(prefsAfter.restoreRegistrations?.[goneJob], 'gone', 'and so is a directory that vanished')
fakeRegistry.created = []
const restarted = { panels: {}, handlers: {} }
const freshPanel = await import(`../lib/index.js?again=${Date.now()}`)
freshPanel.apply({ inject: (names, fn) => fn(hostCtx(restarted)) })
const reopenedJson = JSON.stringify(restarted.panels.backup.view({}, { locale: 'zh-CN' }))
assert.deepEqual(fakeRegistry.created, [], 'a reopened panel does not re-add an already handled restore')
assert.doesNotMatch(reopenedJson, /恢复完成|正在加入/)
restarted.panels.backup.actions.openResult()
assert.match(JSON.stringify(restarted.panels.backup.view()), /目录已经不在/)
restarted.panels.backup.actions.closeResult()

rmSync(join(HOME, 'dsh-go-backup', 'jobs', autoJob), { recursive: true, force: true })
rmSync(join(HOME, 'dsh-go-backup', 'jobs', failedJob), { recursive: true, force: true })
rmSync(join(HOME, 'dsh-go-backup', 'jobs', goneJob), { recursive: true, force: true })

// the switch is a local preference: it survives a scope change, and back
const prefsBefore = JSON.parse(readFileSync(prefsFile, 'utf8'))
registered.panels.backup.actions.toggleAutoRegister()
const prefsOff = JSON.parse(readFileSync(prefsFile, 'utf8'))
assert.equal(prefsOff.autoRegisterWorkspaces, false, 'turning auto-add off is saved')
assert.deepEqual([...prefsOff.backupRange].sort(), [...prefsBefore.backupRange].sort(), 'the saved scope survives the switch')
registered.panels.backup.actions.toggleAutoRegister()
assert.equal(JSON.parse(readFileSync(prefsFile, 'utf8')).autoRegisterWorkspaces, true, 'and turning it back on')

// 7.6: terminal restore result uses separate native rows, with full errors in details.
const summaryJob = '20991231-235959-summary'
const summaryDir = join(HOME, 'dsh-go-backup', 'jobs', summaryJob)
mkdirSync(summaryDir, { recursive: true })
writeFileSync(join(summaryDir, 'status.json'), JSON.stringify({
  id: summaryJob, kind: 'restore', state: 'partial', phase: 'done',
  startedAt: '2100-01-01T00:00:00.000Z', updatedAt: '2100-01-01T00:00:00.000Z',
  result: { restored: 195, workspaces: { restored: 2, failed: 1 }, workspacePaths: [autoWs] },
  error: '一项恢复失败，请查看详情。',
}))
// Registration is remembered by the ordinary panel data path.
actions.cancelSelection()
assert.match(JSON.stringify(panelView()), /关闭提醒/)
assert.match(JSON.stringify(panelView()), /部分完成/)

await new Promise((resolve) => setTimeout(resolve, 20))
const resultCard = panelView().children.find((child) => child.type === 'stack' && child.children?.[0]?.text === '部分完成')
assert.ok(resultCard, 'short result title is a separate text row')
const resultLines = resultCard.children.filter((child) => child.type === 'text').map((child) => child.text)
assert.equal(resultLines[0], '部分完成')
assert.ok(!resultLines[0].includes('·'))
assert.equal(resultLines[1], '工作区 2 · 会话 195')
assert.ok(resultLines[1].length < 28)
assert.equal(resultLines[2], '已加入工作区列表')
assert.equal(resultLines[3], '一项恢复失败，请查看详情。')
assert.ok(resultLines.every((line) => !line.includes('…')))
const longReason = '本次恢复失败，请核对归档并重新尝试。'.repeat(10)
writeFileSync(join(summaryDir, 'status.json'), JSON.stringify({
  id: summaryJob, kind: 'restore', state: 'failed', phase: 'verify',
  startedAt: '2100-01-01T00:00:00.000Z', updatedAt: '2100-01-01T00:00:00.000Z', error: longReason,
}))
const failedView = panelView()
assert.match(JSON.stringify(panelView()), /关闭提醒/)
const failureCard = failedView.children.find((child) => child.type === 'stack' && child.children?.[0]?.text === '恢复失败')
assert.ok(failureCard.children.some((child) => child.text === '恢复时发生错误，请查看详情。'))
assert.ok(detailJson().includes(longReason), 'full failure belongs to details')
{
const dismiss = rowsOf(failedView).find(row => row.action?.id === 'dismissNotice')
actions.dismissNotice({}, { value: dismiss.action.args })
assert.doesNotMatch(JSON.stringify(panelView()), /恢复失败|关闭提醒/)
const restarted = { panels: {}, handlers: {} }
apply({ inject: (_, fn) => fn(hostCtx(restarted)) })
const reopened = restarted.panels.backup
assert.doesNotMatch(JSON.stringify(reopened.view()), /恢复失败|关闭提醒/)
reopened.actions.openHistory()
const historyRows = rowsOf(reopened.view())
assert.equal(historyRows[0].action.args.jobId, summaryJob)
assert.ok(historyRows.length <= 20 && historyRows.length > 1)
reopened.actions.openResult({}, { value: historyRows[0].action.args })
assert.match(JSON.stringify(reopened.view()), /本次恢复失败/)
reopened.actions.closeResult()
assert.equal(reopened.view().title, '任务记录')
reopened.actions.openResult({}, { value: historyRows[1].action.args })
assert.doesNotMatch(JSON.stringify(reopened.view()), /本次恢复失败|armRollback/)
assert.ok(reopened.actions.armRollback().toast)
reopened.actions.closeResult()
reopened.actions.closeHistory()
for (const kind of ['restore', 'rollback', 'export', 'export-session']) {
  const job = { id: summaryJob, kind, startedAt: '2100-01-01T00:00:00.000Z', updatedAt: new Date().toISOString(), pid: process.pid }
  const writeJob = state => writeFileSync(join(summaryDir, 'status.json'), JSON.stringify({ ...job, state }))
  writeJob('running')
  assert.match(JSON.stringify(reopened.view()), /进行中/)
  writeJob('done')
  assert.match(JSON.stringify(reopened.view()), /完成/)
  assert.doesNotMatch(JSON.stringify(reopened.view()), /恢复完成|回滚完成|查看任务详情|查看恢复详情/)
  const fresh = { panels: {}, handlers: {} }
  apply({ inject: (_, fn) => fn(hostCtx(fresh)) })
  assert.doesNotMatch(JSON.stringify(fresh.panels.backup.view()), /恢复完成|回滚完成|查看任务详情|查看恢复详情/)
}
}
writeFileSync(join(summaryDir, 'status.json'), JSON.stringify({
  id: summaryJob, kind: 'export', state: 'partial', logFile: 'sample.log',
  startedAt: '2100-01-01T00:00:00.000Z', updatedAt: '2100-01-01T00:00:00.000Z',
  result: {
    bytes: 2048, sessions: 2, environment: { count: 129 },
    plugins: [{ name: '@song860/dshgo-backup', bundle: false }, { name: '@local/dsh-chat-preset', bundle: true }],
    pluginData: { files: 5 },
    warnings: ['插件 reasonix-token-hud-dshgo 是 npm 包（1.0.0-android），只记录版本不打包源码，恢复时需要联网'], settingsSkipped: [{ label: '预设', reason: '未写入' }],
  },
}))
const exportDetail = JSON.parse(detailJson())
assert.equal(exportDetail.children.find(child => child.type === 'callout').tone, 'warn')
assert.deepEqual(exportDetail.children.find(child => child.type === 'keyValue').items, [['归档大小', '2 KB'], ['会话', '2 条'], ['插件与预设', '2 个 · 预设/扩展包 1 个'], ['插件数据', '5 个文件'], ['依赖清单', '129 项']])
const warningLines = exportDetail.children.filter(child => child.type === 'text' && /^(提示 ·|· )/.test(child.text)).map(child => child.text)
assert.deepEqual(warningLines, ['提示 · 1 条', '· 插件 reasonix-token-hud-dshgo 是 npm 包（1.0.0-android），只记录版本不打包源码，恢复时需要联网'])
assert.ok(warningLines.every(line => !line.includes('…')), 'warnings show the full text')
const logAction = rowsOf(exportDetail).find(row => row.title === '复制日志路径').action
assert.equal(registered.panels.backup.actions[logAction.id]({}, { value: logAction.args }).copy, join(HOME, 'dsh-go-backup', 'logs', 'sample.log'))
rmSync(summaryDir, { recursive: true, force: true })

// 7.7: starting with the switch on passes --include-archived; the archived log is packed.
registered.panels.backup.actions.backupNow()
registered.panels.backup.actions.backupRange({}, { value: { values: ['sessions'] } })
registered.panels.backup.actions.toggleIncludeArchived()
assert.equal(JSON.parse(readFileSync(prefsFile, 'utf8')).includeArchived, true, 'includeArchived is persisted')
const beforeArchivedJob = statusFile()?.startedAt ?? ''
assert.equal(registered.panels.backup.actions.startBackup().toast, '备份已开始')
const archivedUntil = Date.now() + 30000
let archivedStatus = null
while (Date.now() < archivedUntil) {
  const current = statusFile()
  if (current && current.kind === 'export' && TERMINAL.has(current.state)
    && String(current.startedAt) > String(beforeArchivedJob)) { archivedStatus = current; break }
  execFileSync('sleep', ['0.2'])
}
assert.ok(archivedStatus, 'the archived-inclusive backup finished')
assert.equal(archivedStatus.state, 'done', `archived backup state: ${archivedStatus.error ?? ''}`)
assert.equal(archivedStatus.result.archivedSkipped, 0)
const archivedSidecar = sidecarIn(archivedStatus.result.name)
assert.ok(archivedSidecar.sessions.some((session) => session.originalId === id4),
  'the archived session is packed when the switch is on')
assert.equal(archivedStatus.result.sessions, archivedSidecar.sessions.length)

// 7.8: the actual reduced CLI runtime backs up safe settings and exposes skipped entries.
mkdirSync(join(process.env.HOME, '.agents'), { recursive: true })
const settingSecret = 'sk-SYNTHETICPanelSetting123456'
writeFileSync(join(process.env.HOME, '.agents/AGENTS.md'), 'synthetic personal preference')
writeFileSync(join(process.env.HOME, '.agents/AGENTS.local.md'), `token: ${settingSecret}`)
writeFileSync(join(HOME, 'cordis.patch.yml'), `- id: llm-pi-ai\n  config:\n    providers:\n      sample:\n        apiKeyEnv: SAMPLE_API_KEY\n        headers: {Authorization: '${settingSecret}'}\n        models: [{id: test}]\n`)
registered.panels.backup.actions.backupNow()
registered.panels.backup.actions.backupRange({}, { value: ['preferences', 'engine'] })
assert.ok(JSON.stringify(panelView()).includes('归档未加密'))
const settingsBackupAt = statusFile()?.startedAt ?? ''
assert.equal(registered.panels.backup.actions.startBackup().toast, '备份已开始')
const settingsBackup = await waitForJob('export', settingsBackupAt)
assert.equal(settingsBackup.state, 'partial')
assert.equal(settingsBackup.result.settingsSkipped[0].key, 'agents-local')
assert.ok(!JSON.stringify(settingsBackup).includes(settingSecret))
assert.ok(!readFileSync(settingsBackup.result.archive).includes(Buffer.from(settingSecret)))
registered.panels.backup.actions.openResult()
assert.ok(JSON.stringify(panelView()).includes('自由文本包含疑似凭据'))
registered.panels.backup.actions.closeResult()
registered.panels.backup.actions.pick({}, { value: { file: settingsBackup.result.name } })
actions.toggleDetails()
assert.ok(rowsOf(panelView()).some(row => row.title === '恢复个人偏好'))
assert.ok(rowsOf(panelView()).some(row => row.title === '恢复引擎设置'))
writeFileSync(join(process.env.HOME, '.agents/AGENTS.md'), 'previous personal preference')
registered.panels.backup.actions.restoreSettings({}, { value: { scope: 'preferences' } })
assert.ok(JSON.stringify(panelView()).includes('将覆盖：个人偏好'))
assert.ok(JSON.stringify(panelView()).includes('原副本'))
const personalRestoreAt = statusFile()?.startedAt ?? ''
registered.panels.backup.actions.restoreSettings({}, { value: { scope: 'preferences' } })
const personalRestore = await waitForJob('restore', personalRestoreAt)
assert.equal(personalRestore.result.restored, 0)
assert.equal(personalRestore.result.settings.restored, 1)
const personalRow = personalRestore.result.settingResults.find(row => row.key === 'agents-home')
assert.equal(personalRow.backupSaved, true)
assert.equal(readFileSync(personalRow.previous, 'utf8'), 'previous personal preference')
registered.panels.backup.actions.openResult()
assert.ok(JSON.stringify(panelView()).includes('原副本已保存'))
registered.panels.backup.actions.closeResult()
registered.panels.backup.actions.restoreSettings({}, { value: { scope: 'engine' } })
assert.ok(JSON.stringify(panelView()).includes('不会恢复认证信息或自动重启'))
const engineRestoreAt = statusFile()?.startedAt ?? ''
registered.panels.backup.actions.restoreSettings({}, { value: { scope: 'engine' } })
const engineRestore = await waitForJob('restore', engineRestoreAt)
assert.equal(engineRestore.result.settings.restored, 1)
assert.ok(!readFileSync(join(HOME, 'cordis.patch.yml'), 'utf8').includes(settingSecret))
actions.pick({}, { value: { file: settingsBackup.result.name } })
await previewAll()
assert.match(JSON.stringify(panelView()), /个人偏好.*引擎设置/)
actions.restoreNow({}, { value: { confirmed: true } })
const fullSettings = await waitForJob('restore', engineRestore.startedAt)
assert.equal(fullSettings.result.settings.restored, 2)

// 7.10 real CLI preview and confirmation use isolated package-manager stubs.
const envBin = join(HOME, 'env-bin')
mkdirSync(envBin, { recursive: true })
const envCalls = join(HOME, 'env-calls.log')
for (const command of ['apt-mark', 'dpkg-query', 'apt-get', 'npm', 'python3']) {
  writeFileSync(join(envBin, command), String.raw`#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
if (args.includes('install')) { fs.appendFileSync(${JSON.stringify(envCalls)}, JSON.stringify(args)+'\n'); process.exit(0); }
process.stdout.write(${JSON.stringify(command)} === 'npm' ? (process.env.DSHGO_PANEL_ENV_TARGET === '1' ? '{}' : '{"dependencies":{"demo-tool":{"version":"1.2.3"}}}') : '');
`)
  chmodSync(join(envBin, command), 0o755)
}
process.env.PATH = `${envBin}:${process.env.PATH}`
registered.panels.backup.actions.backupNow()
registered.panels.backup.actions.backupRange({}, { value: [] })
registered.panels.backup.actions.backupEnvironment({}, { value: ['environment'] })
const envStartAt = statusFile()?.startedAt ?? ''
registered.panels.backup.actions.startBackup()
const envBackup = await waitForJob('export', envStartAt)
assert.equal(envBackup.state, 'done', JSON.stringify(envBackup))
assert.equal(envBackup.result.environment.count, 1)
registered.panels.backup.actions.pick({}, { value: { file: envBackup.result.name } })
actions.toggleDetails()
assert.ok(rowsOf(panelView()).some(row => row.title === '检查依赖清单'))
process.env.DSHGO_PANEL_ENV_TARGET = '1'
const beforePreview = statusFile().id
const effect = registered.panels.backup.actions.openEnvironment()
assert.ok(effect.pending)
await effect.result(new AbortController().signal)
assert.equal(statusFile().id, beforePreview, 'preview starts no restore job')
assert.equal(existsSync(envCalls), false)
let envView = JSON.stringify(panelView())
assert.match(envView, /缺失 1 项/)
assert.match(envView, /demo-tool/)
assert.match(envView, /npm · 1.2.3/)
assert.match(envView, /确认安装缺失项/)
assert.match(registered.panels.backup.actions.installDependencies({}, { value: { confirmed: false } }).toast, /取消/)
assert.equal(existsSync(envCalls), false)
const envInstallAt = statusFile().startedAt
registered.panels.backup.actions.installDependencies({}, { value: { confirmed: true } })
const envInstalled = await waitForJob('restore', envInstallAt)
assert.equal(envInstalled.result.environment.installation.installed, 1, JSON.stringify(envInstalled))
assert.deepEqual(JSON.parse(readFileSync(envCalls, 'utf8').trim()), ['install', '-g', 'demo-tool@1.2.3'])
registered.panels.backup.actions.openResult()
assert.match(JSON.stringify(panelView()), /依赖缺失 1 项/)
registered.panels.backup.actions.openEnvironmentResult()
assert.match(JSON.stringify(panelView()), /已安装/)
assert.ok(!JSON.stringify(panelView()).includes('installDependencies'), 'report cannot install without a new preview')
registered.panels.backup.actions.closeEnvironment()
registered.panels.backup.actions.closeResult()
actions.pick({}, { value: { file: envBackup.result.name } })
await previewAll()
assert.match(JSON.stringify(panelView()), /依赖缺失 1 项/)
actions.fullDependencies()
assert.doesNotMatch(JSON.stringify(panelView()), /installDependencies/)
actions.closeEnvironment()
const beforeFull = statusFile().startedAt
actions.restoreNow({}, { value: { confirmed: true } })
const restoredEnv = await waitForJob('restore', beforeFull)
assert.equal(restoredEnv.result?.environment?.installation?.installed, 1, JSON.stringify(restoredEnv))
delete process.env.DSHGO_PANEL_ENV_TARGET

// 7.11: the result view shows every step, names what stopped, and rolls back
// only after an explicit confirmation.
const stepJob = '21000101-000000-restore-steps'
const stepDir = join(HOME, 'dsh-go-backup', 'jobs', stepJob)
mkdirSync(stepDir, { recursive: true })
writeFileSync(join(stepDir, 'status.json'), JSON.stringify({
  id: stepJob, kind: 'restore', label: '恢复备份', state: 'partial', phase: 'done', progress: 100,
  startedAt: '2100-01-01T00:00:00.000Z', updatedAt: '2100-01-01T00:00:00.000Z', pid: 1,
  result: {
    restoreId: 'restore-7-11',
    restored: 1,
    steps: [
      { id: 'workspace', label: '工作区', requested: false, action: 'skipped', reason: '本次未选择', counts: {} },
      { id: 'sessions', label: '会话', requested: true, action: 'partial', counts: { restored: 1, skipped: 1 }, reason: '1 条会话缺少工作区' },
      { id: 'settings', label: '基础设置', requested: true, action: 'done', counts: { restored: 2 }, reason: null },
    ],
    outcome: { state: 'partial', reason: '1 条会话缺少工作区', nothingRestored: false },
  },
  error: null,
}))
registered.panels.backup.actions.openResult()
let stepView = panelView()
assert.ok(JSON.stringify(stepView).includes('各步骤结果'), 'step results are listed')
assert.ok(JSON.stringify(stepView).includes('1 条会话缺少工作区'), 'the step reason is visible')
assert.ok(!JSON.stringify(stepView).includes('"id":"rollbackRestore"'), 'one tap only opens the confirmation')
assert.equal(registered.panels.backup.actions.armRollback().refresh, true)
stepView = panelView()
assert.ok(JSON.stringify(stepView).includes('"id":"rollbackRestore"'), 'rollback needs a second explicit tap')
assert.match(JSON.stringify(stepView), /恢复后改过或仍在使用的会话保留/)
assert.match(JSON.stringify(stepView), /附件和已装依赖不卸载/)
assert.equal(registered.panels.backup.actions.cancelRollback().toast, '已取消')
registered.panels.backup.actions.closeResult()
rmSync(stepDir, { recursive: true, force: true })

const rollbackJob = '21000101-000001-rollback-card'
const rollbackDir = join(HOME, 'dsh-go-backup', 'jobs', rollbackJob)
mkdirSync(rollbackDir, { recursive: true })
writeFileSync(join(rollbackDir, 'status.json'), JSON.stringify({
  id: rollbackJob, kind: 'rollback', label: '回滚恢复', state: 'partial', phase: 'done', progress: 100,
  startedAt: '2100-01-01T00:00:01.000Z', updatedAt: '2100-01-01T00:00:01.000Z', pid: 1,
  result: {
    removedSessions: ['session-a'], settings: [{ key: 'ui', action: 'rolled-back' }],
    keptSessions: [{ id: 'session-b', reason: '恢复后会话已有新消息，已保留' }],
    keptSettings: [], attachmentsKept: 2, dependenciesKept: 0,
  },
  error: null,
}))
const rollbackView = JSON.stringify(panelView())
assert.match(rollbackView, /部分回滚/)
assert.match(rollbackView, /保留已改动或仍在使用的项目 1 项/)
assert.match(rollbackView, /附件 2 个、已安装依赖 0 项保留不卸载/)
rmSync(rollbackDir, { recursive: true, force: true })

rmSync(stubDir, { recursive: true, force: true })
rmSync(pluginSrc, { recursive: true, force: true })
// restores put siblings next to WS (and 全部恢复 adds one more): drop them all
for (const name of readdirSync(tmpdir())) {
  if (name.startsWith(`dshgo-panel-ws-${process.pid}`)) rmSync(join(tmpdir(), name), { recursive: true, force: true })
}
rmSync(autoWs, { recursive: true, force: true })
rmSync(refusedWs, { recursive: true, force: true })
rmSync(HOME, { recursive: true, force: true })
rmSync(process.env.DSHGO_PERSISTENT_DIR, { recursive: true, force: true })
console.log('panel smoke test passed')
