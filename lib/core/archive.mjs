// Archive I/O: plain tar created and read through the system `tar`.
// Every entry is name- and type-checked before extraction; nothing is ever
// executed or followed.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ARCHIVE_ROOT_FILES, ARCHIVE_ROOTS, rootFilesForVersion, rootsForVersion } from './manifest.mjs'
import { isSafeArchivePath } from './paths.mjs'

// v2 budget: 200k workspace files per archive, a 400k-entry tar and a manifest
// that is the bulk of the payload. These must all be raised together, or a
// v2 archive that the exporter just wrote fails its own verification.
export const MAX_ENTRIES = 400000
export const MAX_BUFFER = 128 * 1024 * 1024

function runTar(args, options = {}) {
  try {
    return execFileSync('tar', args, {
      encoding: 'utf8', maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'], ...options,
      env: { ...process.env, LC_ALL: 'C' },
    })
  } catch (error) {
    // execFileSync.message can contain stdout (including raw archive bytes).
    // Report only recognized diagnostic categories, never raw tar output.
    const stderr = String(error.stderr ?? '')
    const reasons = [
      [/does not look like a tar archive/i, '不是有效 tar 归档'],
      [/unexpected (?:EOF|end of file)/i, 'tar 文件截断'],
      [/No space left/i, '空间不足'],
      [/Permission denied/i, '无读取权限'],
      [/Cannot open|No such file/i, '无法打开文件'],
      [/Skipping to next header|invalid|checksum/i, 'tar 头部或校验损坏'],
    ].filter(([pattern]) => pattern.test(stderr)).map(([, label]) => label)
    throw new Error(`tar 读取失败：${reasons.join('；') || `退出码 ${Number.isInteger(error.status) ? error.status : '未知'}`}`)
  }
}

function normalizeName(name) {
  let out = name
  while (out.startsWith('./')) out = out.slice(2)
  while (out.endsWith('/')) out = out.slice(0, -1)
  return out
}

/** List entries with their tar type; rejects links, devices and unsafe names. */
export function listEntries(archivePath) {
  // `literal` keeps non-ASCII member names byte-for-byte: GNU tar otherwise
  // backslash-escapes them, which would turn a Chinese file alias into an
  // "unsafe path" before it ever reaches the manifest.
  const names = runTar(['-tf', archivePath, '--quoting-style=literal']).split('\n').filter((line) => line !== '')
  const verbose = runTar(['-tvf', archivePath, '--quoting-style=literal']).split('\n').filter((line) => line !== '')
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

/**
 * Top-level members to hand to tar: the manifest plus whichever roots exist in
 * staging. Derived from the same whitelist the reader enforces, so an exporter
 * can never write a root the verifier would reject.
 */
export function archiveRootsFor(stagingDir) {
  return [
    'manifest.json',
    ...ARCHIVE_ROOTS.filter((root) => existsSync(join(stagingDir, root))),
    ...ARCHIVE_ROOT_FILES.filter((file) => existsSync(join(stagingDir, file))),
  ]
}

/**
 * Check the member set against the manifest before a single byte is written.
 *
 * - exactly one manifest.json, and it is not a directory;
 * - every member must sit under a whitelisted root and use a safe path;
 * - every file member must be listed in manifest.files, and every listed file
 *   must be present. A tar can carry members the manifest never mentions; the
 *   restore must not write what it cannot account for.
 *
 * The whitelist follows `manifest.formatVersion`: a v1 archive may not carry
 * `workspace/` even though the current writer can produce it.
 */
export function verifyArchiveShape(entries, manifest, { maxEntries = MAX_ENTRIES } = {}) {
  if (entries.length > maxEntries) throw new Error(`归档条目过多（${entries.length} > ${maxEntries}）`)
  const manifests = entries.filter((entry) => entry.name === 'manifest.json')
  if (manifests.length !== 1) throw new Error('归档必须且只能包含一个 manifest.json')
  if (manifests[0].directory) throw new Error('manifest.json 不能是目录')
  const allowedRoots = rootsForVersion(manifest.formatVersion)
  const rootFiles = rootFilesForVersion(manifest.formatVersion)
  const listed = new Set(manifest.files.map((entry) => entry.path))
  const present = new Set()
  const roots = new Set()
  for (const entry of entries) {
    if (entry.name === 'manifest.json') continue
    if (!isSafeArchivePath(entry.name)) throw new Error(`归档包含不安全路径：${entry.name}`)
    const exactFile = rootFiles.includes(entry.name)
    if (exactFile) {
      // The root-file rule is a whole-name match: a directory of that name, or
      // members below it, are not the file and must not pass as if they were.
      if (entry.directory === true) throw new Error(`归档根文件不能是目录：${entry.name}`)
      roots.add(entry.name)
    } else {
      const root = allowedRoots.find((name) => entry.name === name || entry.name.startsWith(`${name}/`))
      if (root === undefined) throw new Error(`归档包含白名单外的条目：${entry.name}`)
      roots.add(root)
      if (entry.directory === true) continue
    }
    if (!listed.has(entry.name)) throw new Error(`归档包含清单未登记的文件：${entry.name}`)
    present.add(entry.name)
  }
  const missing = [...listed].filter((name) => !present.has(name))
  if (missing.length > 0) {
    throw new Error(`归档缺少清单登记的文件：${missing.slice(0, 3).join('、')}${missing.length > 3 ? ' 等' : ''}`)
  }
  return { roots: [...roots] }
}

/**
 * Every directory and regular file under staging, relative, sorted. The export
 * writes this list to a file and lets tar read it (`-T`): a workspace can hold
 * 200k files, far past ARG_MAX, and listing the names means tar archives
 * exactly what the manifest accounts for — nothing is picked up by recursion,
 * and empty directories survive.
 */
export function listStagingEntries(stagingDir) {
  const out = []
  const stack = ['']
  while (stack.length > 0) {
    const rel = stack.pop()
    const dir = rel === '' ? stagingDir : join(stagingDir, rel)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      if (!isDirectory && !isFile) {
        // DT_UNKNOWN on some filesystems: ask the inode instead of guessing
        let stat
        try { stat = lstatSync(join(dir, entry.name)) } catch { throw new Error(`无法读取暂存目录条目：${childRel}`) }
        isDirectory = stat.isDirectory()
        isFile = stat.isFile()
      }
      if (isDirectory) {
        out.push(childRel)
        stack.push(childRel)
        continue
      }
      if (!isFile) throw new Error(`暂存目录里出现非常规文件：${childRel}`)
      out.push(childRel)
    }
  }
  return out.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * Create a tar from `stagingDir`. The member list is generated from the staging
 * tree (manifest.json included) instead of expanding every path on the command
 * line; `--hard-dereference` expands hardlinks so the reader, which only
 * accepts `-` and `d` members, can read the archive back.
 */
export function createArchive(archivePath, stagingDir) {
  const entries = listStagingEntries(stagingDir)
  if (entries.length === 0) throw new Error('没有可归档的内容')
  const listFile = `${archivePath}.files`
  writeFileSync(listFile, entries.map((name) => `${name}\n`).join(''), { mode: 0o600 })
  try {
    runTar(['-cf', archivePath, '-C', stagingDir, '--no-recursion', '--hard-dereference', '--verbatim-files-from', '-T', listFile])
  } finally {
    rmSync(listFile, { force: true })
  }
  return entries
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