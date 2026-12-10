#!/usr/bin/env node
// Smoke test: load the plugin shell with a fake host, trigger the panel buttons,
// and check that the CLI copy under runtime/<version> does the real work.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { encodeLog } from '../lib/core/session.mjs'
import { projectKey, encodeSegment } from '../lib/core/paths.mjs'

const HOME = join(tmpdir(), `dshgo-panel-test-${process.pid}`)
process.env.DSH_HOME = HOME
process.env.DSHGO_PERSISTENT_DIR = join(tmpdir(), `dshgo-persistent-smoke-${process.pid}`)
mkdirSync(join(HOME, 'sessions'), { recursive: true })

const id = 'session-panel-test'
const id2 = 'session-panel-second'
const dir = join(HOME, 'sessions', projectKey('/tmp'), encodeSegment(id))
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'session.v4.jsonl.zstd'), encodeLog({
  header: { type: 'session', version: 4, id, createdAt: 1796000000000, cwd: '/tmp', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  events: [JSON.stringify({ type: 'user/message', seq: 1 })],
  compression: 'zstd',
}))
writeFileSync(join(HOME, 'AGENTS.md'), '# agents\n')

const dir2 = join(HOME, 'sessions', projectKey('/tmp'), encodeSegment(id2))
mkdirSync(dir2, { recursive: true })
writeFileSync(join(dir2, 'session.v4.jsonl.zstd'), encodeLog({
  header: { type: 'session', version: 4, id: id2, createdAt: 1796000000001, cwd: '/tmp', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  events: [JSON.stringify({ type: 'user/message', seq: 1 }), JSON.stringify({ type: 'user/message', seq: 2 })],
  compression: 'zstd',
}))

// a third session, so display order (newest first) differs from sidecar order
const id3 = 'session-panel-third'
const dir3 = join(HOME, 'sessions', projectKey('/tmp'), encodeSegment(id3))
mkdirSync(dir3, { recursive: true })
writeFileSync(join(dir3, 'session.v4.jsonl.zstd'), encodeLog({
  header: { type: 'session', version: 4, id: id3, createdAt: 1796000000002, cwd: '/tmp', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  events: [JSON.stringify({ type: 'user/message', seq: 1 })],
  compression: 'zstd',
}))

const { apply } = await import('../lib/index.js')

const registered = { panels: {}, handlers: {} }
const ctx = {
  inject: (names, fn) => fn({
    dshGo: {
      panel: (panelId, def) => { registered.panels[panelId] = def },
      on: (handlerId, fn) => { registered.handlers[handlerId] = fn },
    },
  }),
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

const backup = registered.panels.backup.actions.backupNow()
assert.equal(typeof backup.toast, 'string')
assert.ok(backup.toast.length <= 40)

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
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
assert.ok(existsSync(join(HOME, 'dsh-go-backup', 'runtime', pkgVersion, 'bin', 'dshgo-backup.mjs')), `runtime copy exists (${pkgVersion})`)

const view2 = registered.panels.backup.view({}, { locale: 'zh-CN' })
const viewText = JSON.stringify(view2)
assert.ok(viewText.includes('备份数量'))
// no raw english phase leaked into the status line
assert.equal(/\bdone\b|\bfailed\b/.test(viewText), false, 'view leaks raw phase: ' + viewText.slice(0, 200))
// status line reports the finished backup in Chinese
assert.ok(viewText.includes('完成'), 'status should say 完成')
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
assert.ok(JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' })).includes('已选'), 'selected row marked')
// cancel must clear the selection, not just toast
const cancelled = registered.panels.backup.actions.restoreNow({}, { value: { confirmed: false } })
assert.equal(cancelled.toast, '已取消')
assert.equal(cancelled.patch.selectedLabel, '未选择备份')
// the App repaints list rows only when the view is re-requested: without refresh the
// row keeps its "已选" marker while the label already says 未选择备份
assert.equal(cancelled.refresh, true, 'cancel must refresh the view, not only patch the label')
assert.equal(JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' })).includes('已选'), false, 'selection cleared')
const restore = registered.panels.backup.actions.restoreNow({}, { value: { confirmed: true } })
assert.equal(typeof restore.toast, 'string')

// delete needs two taps and must not touch the file on the first one
const pickAgain = registered.panels.backup.actions.pick({}, { value: { index: '0' } })
assert.ok(pickAgain.patch.selectedLabel.startsWith('已选择'))
const firstTap = registered.panels.backup.actions.deleteSelected()
assert.equal(firstTap.toast, '再点一次「确认删除所选」')
assert.ok(existsSync(archive), 'first tap must not delete')
const armedView = JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' }))
assert.ok(armedView.includes('确认删除所选'), 'button should ask for confirmation')

const secondTap = registered.panels.backup.actions.deleteSelected()
assert.equal(secondTap.toast, '已删除该备份')
assert.equal(existsSync(archive), false, 'archive deleted')
assert.equal(secondTap.patch.selectedLabel, '未选择备份')
const afterView = registered.panels.backup.view({}, { locale: 'zh-CN' })
assert.ok(!JSON.stringify(afterView).includes('确认删除所选'), 'disarmed after delete')

// the recovery note opens inside the panel (no file-open effect exists in the protocol)
const mainView = registered.panels.backup.view({}, { locale: 'zh-CN' })
const actionsNode = mainView.children.find((node) => node.type === 'actions')
assert.equal(actionsNode.items.length, 4, 'four actions: backup / delete / refresh / note')
assert.ok(actionsNode.items.some((item) => item.action === 'toggleNote'), 'note button present')

const opened = registered.panels.backup.actions.toggleNote()
assert.equal(opened.refresh, true)
const noteViewJson = JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' }))
assert.ok(noteViewJson.includes('恢复说明'), 'note view renders the note')
assert.ok(noteViewJson.includes('dsh plugin --profile web add'), 'note keeps the reinstall steps')
const copied = registered.panels.backup.actions.copyNote()
assert.ok(typeof copied.copy === 'string' && copied.copy.includes('恢复说明'), 'copy carries the note text')
registered.panels.backup.actions.toggleNote()
assert.ok(JSON.stringify(registered.panels.backup.view({}, { locale: 'zh-CN' })).includes('备份数量'), 'back to the panel')

// the delete test removed every archive: make a fresh one for the picker
execFileSync(process.execPath, [new URL('../bin/dshgo-backup.mjs', import.meta.url).pathname, 'export', '--dsh-home', HOME, '--json'], {
  encoding: 'utf8',
  env: { ...process.env, DSHGO_PERSISTENT_DIR: process.env.DSHGO_PERSISTENT_DIR },
})

// pick one session out of the multi-session archive
const repick = registered.panels.backup.actions.pick({}, { value: { index: '0' } })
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
assert.equal(pickerEntry.title, '挑一个会话恢复')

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

rmSync(HOME, { recursive: true, force: true })
rmSync(process.env.DSHGO_PERSISTENT_DIR, { recursive: true, force: true })
console.log('panel smoke test passed')