import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../../bin/dshgo-backup.mjs', import.meta.url))
const PKG = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'))

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'dshgo-cli-'))
  try {
    return fn(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function spawn(home, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home, DSHGO_PERSISTENT_DIR: join(home, 'shared') },
  })
}

test('--help 与 -h 打印用法并成功退出', () => {
  withHome((home) => {
    for (const flag of ['--help', '-h']) {
      const result = spawn(home, [flag])
      assert.equal(result.status, 0)
      assert.match(result.stdout, /用法：/)
      assert.match(result.stdout, /dshgo-backup \d+\.\d+\.\d+/)
      assert.match(result.stdout, /退出码/)
    }
  })
})

test('--version 与 -V 只输出版本号', () => {
  withHome((home) => {
    for (const flag of ['--version', '-V']) {
      const result = spawn(home, [flag])
      assert.equal(result.status, 0)
      assert.equal(result.stdout.trim(), PKG.version)
    }
  })
})

test('help 与 version 两种写法等价', () => {
  withHome((home) => {
    assert.match(spawn(home, ['help']).stdout, /用法：/)
    assert.equal(spawn(home, ['version']).stdout.trim(), PKG.version)
  })
})

test('帮助与版本不读写备份目录', () => {
  withHome((home) => {
    assert.equal(spawn(home, ['--help']).status, 0)
    assert.equal(spawn(home, ['--version']).status, 0)
    assert.equal(existsSync(join(home, 'dsh-go-backup')), false, 'help/version 不应创建目录')
  })
})

test('export --help 只打印帮助，不创建任务', () => {
  withHome((home) => {
    const result = spawn(home, ['export', '--help'])
    assert.equal(result.status, 0)
    assert.match(result.stdout, /用法：/)
    assert.equal(existsSync(join(home, 'dsh-go-backup')), false)
  })
})

test('未知参数仍然是用法错误', () => {
  withHome((home) => {
    const result = spawn(home, ['--nope'])
    assert.equal(result.status, 3)
    assert.match(result.stderr, /未知参数：--nope/)
    assert.equal(existsSync(join(home, 'dsh-go-backup')), false)
  })
})
