// Archive I/O: plain tar created and read through the system `tar`.
// Every entry is name- and type-checked before extraction; nothing is ever
// executed or followed.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isSafeArchivePath } from './paths.mjs'

const MAX_ENTRIES = 100000
const MAX_BUFFER = 64 * 1024 * 1024

function runTar(args, options = {}) {
  return execFileSync('tar', args, {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
}

function normalizeName(name) {
  let out = name
  while (out.startsWith('./')) out = out.slice(2)
  while (out.endsWith('/')) out = out.slice(0, -1)
  return out
}

/** List entries with their tar type; rejects links, devices and unsafe names. */
export function listEntries(archivePath) {
  const names = runTar(['-tf', archivePath]).split('\n').filter((line) => line !== '')
  const verbose = runTar(['-tvf', archivePath]).split('\n').filter((line) => line !== '')
  if (names.length !== verbose.length) throw new Error('tar 列表与详细信息条目数不一致，归档可能损坏')
  if (names.length > MAX_ENTRIES) throw new Error(`归档条目过多（${names.length} > ${MAX_ENTRIES}）`)
  const entries = []
  for (let i = 0; i < names.length; i++) {
    const name = normalizeName(names[i])
    const type = verbose[i][0]
    if (type !== '-' && type !== 'd') {
      throw new Error(`归档包含不允许的条目类型（${type}）：${name}`)
    }
    if (!isSafeArchivePath(name)) throw new Error(`归档包含不安全路径：${name}`)
    entries.push({ name, type, directory: type === 'd' })
  }
  return entries
}

/** Create a tar from `stagingDir`; `entries` must already exist there. */
export function createArchive(archivePath, stagingDir, entries) {
  const existing = entries.filter((entry) => existsSync(join(stagingDir, entry)))
  if (existing.length === 0) throw new Error('没有可归档的内容')
  runTar(['-cf', archivePath, '-C', stagingDir, '--', ...existing])
  return existing
}

/** Extract into an existing empty directory and verify nothing escaped. */
export function extractArchive(archivePath, destDir) {
  mkdirSync(destDir, { recursive: true })
  runTar(['-xf', archivePath, '-C', destDir, '--no-same-owner', '--no-same-permissions'])
  walk(destDir, destDir)
}

function walk(rootDir, dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(rootDir, full)
      continue
    }
    if (!entry.isFile()) throw new Error(`解包后发现非常规文件：${full}`)
  }
}

/** Read one member as text without extracting (manifest fast path). */
export function readMember(archivePath, name) {
  if (!isSafeArchivePath(name)) throw new Error(`不安全的成员名：${name}`)
  return runTar(['-xOf', archivePath, '--', name])
}

export function fileSize(path) {
  return statSync(path).size
}