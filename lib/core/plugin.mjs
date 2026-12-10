// The plugin's own source bundle: what a reinstall needs and nothing else.
//
// The installed plugin may live anywhere (a link: install keeps its source in a
// work directory), so "publish the plugin" means: copy the source into a private
// bundle, hash it, and only then copy that verified bundle to shared storage.
// Shared storage is never the source of truth: a stale or tampered copy there
// must not change what the report says.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sha256File } from './manifest.mjs'

/** Everything a reinstall needs; test/ and other dev files are deliberately left out. */
export const PLUGIN_BUNDLE_ENTRIES = ['package.json', 'lib', 'bin', 'cordis.patch.yml', 'README.md', 'LICENSE']

/** Never shipped, even when they sit inside a copied entry. */
export const PLUGIN_BUNDLE_SKIP = new Set(['node_modules', 'test', '.git', 'tmp', '.cache', '__pycache__'])

const BUNDLE_FORMAT = 'dsh-go-plugin'
const BUNDLE_FORMAT_VERSION = 1

export function looksLikePlugin(dir) {
  return existsSync(join(dir, 'package.json'))
    && existsSync(join(dir, 'lib', 'index.js'))
    && existsSync(join(dir, 'cordis.patch.yml'))
}

/**
 * Copy the publishable entries of `source` into `dest` (which must exist).
 * Symlinks are dereferenced so the bundle is self-contained after a reinstall.
 */
export function copyPluginBundle(source, dest) {
  for (const name of PLUGIN_BUNDLE_ENTRIES) {
    const from = join(source, name)
    if (!existsSync(from)) continue
    cpSync(from, join(dest, name), { recursive: true, dereference: true })
  }
  pruneBundle(dest)
  return dest
}

/**
 * Pack a verified bundle into an npm-style `.tgz` (`package/` at the root): the
 * shape `dsh plugin add <file.tgz>` and the App's "从本地导入" both expect.
 * Written to `<dest>.part` first and renamed only after the listing checks out.
 */
export function packPluginTarball(bundleDir, destPath, { stageRoot = null } = {}) {
  const stage = stageRoot ?? `${destPath}.stage`
  const part = `${destPath}.part`
  try {
    rmSync(stage, { recursive: true, force: true })
    mkdirSync(join(stage, 'package'), { recursive: true })
    cpSync(bundleDir, join(stage, 'package'), { recursive: true, dereference: true })
    const packed = spawnSync('tar', ['-czf', part, '-C', stage, 'package'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (packed.error) throw new Error(packed.error.message)
    if (packed.status !== 0) throw new Error((packed.stderr || 'tar 打包失败').trim().slice(0, 200))
    const listed = spawnSync('tar', ['-tzf', part], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    if (listed.error) throw new Error(listed.error.message)
    if (listed.status !== 0) throw new Error((listed.stderr || 'tar 校验失败').trim().slice(0, 200))
    const entries = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    if (!entries.includes('package/package.json')) throw new Error('tgz 缺少 package/package.json')
    if (entries.some((name) => !name.startsWith('package/'))) throw new Error('tgz 含 package/ 之外的文件')
    renameSync(part, destPath)
    return { path: destPath, bytes: statSync(destPath).size, entries: entries.length }
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Drop dev-only trees (at any depth) so copy and digest see the same files. */
export function pruneBundle(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const full = join(dir, entry.name)
    if (PLUGIN_BUNDLE_SKIP.has(entry.name)) {
      rmSync(full, { recursive: true, force: true })
      continue
    }
    pruneBundle(full)
  }
  return dir
}

/**
 * Sorted relative paths of every regular file in `dir`. Paths always use `/`
 * so the digest is identical on every platform. Symlinked directories are
 * followed once; a cycle is cut instead of looping forever.
 */
export function listBundleFiles(dir) {
  const files = []
  const seen = new Set()
  const walk = (current, prefix) => {
    let real
    try { real = realpathSync(current) } catch { return }
    if (seen.has(real)) return
    seen.add(real)
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (PLUGIN_BUNDLE_SKIP.has(entry.name)) continue
      const full = join(current, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      let stat
      try { stat = statSync(full) } catch { continue }
      if (stat.isDirectory()) {
        walk(full, rel)
        continue
      }
      if (!stat.isFile()) continue // sockets/FIFOs are never part of a bundle
      files.push({ path: rel, bytes: stat.size })
    }
  }
  walk(dir, '')
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return files
}

/**
 * Content digest of a built bundle: sha256 over the sorted (path, bytes, file
 * sha256) triples. Independent of mtimes, copy order and source directory, so
 * the private copy and the shared copy can be compared byte-for-byte.
 */
export async function bundleDigest(dir) {
  const listed = listBundleFiles(dir)
  const files = []
  const hash = createHash('sha256')
  for (const file of listed) {
    const sha = await sha256File(join(dir, file.path))
    files.push({ path: file.path, bytes: file.bytes, sha256: sha })
    hash.update(`${file.path}\u0000${file.bytes}\u0000${sha}\n`)
  }
  return { sha256: hash.digest('hex'), files }
}

/** Metadata written next to the private bundle and, as a summary, on shared storage. */
export function bundleMetadata(pkg, digest, publishedAt) {
  return {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_FORMAT_VERSION,
    name: typeof pkg.name === 'string' ? pkg.name : null,
    packageVersion: typeof pkg.version === 'string' ? pkg.version : null,
    sha256: digest.sha256,
    files: digest.files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
    publishedAt,
  }
}