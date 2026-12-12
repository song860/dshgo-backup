// Credential filtering happens entirely in memory, before any staging writes.
// Deliberately conservative: unsupported shapes require manual migration.
import { createRequire } from 'node:module'
import { join } from 'node:path'

function unsafe(reason) {
  const error = new Error(reason)
  error.safeReason = `${reason}，已跳过；请手动迁移`
  throw error
}
const secretKey = /(?:api[-_]?key|(?:^|[-_])(?:key|auth)(?:$|[-_])|token$|secret|password|passwd|credential|authorization|cookie|private[-_]?key|access[-_]?key|client[-_]?key)/i
export function suspiciousContent(text) {
  return /sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|-----BEGIN (?:\w+ )?PRIVATE KEY-----/i.test(text)
    || /(?:api[-_ ]?key|token|secret|password|passwd|authorization|credential)\s*["']?\s*[:=]\s*["']?[^\s"',}]{4,}/i.test(text)
    || /https?:\/\/[^\s/]+:[^\s/]+@/i.test(text)
    || /[?&](?:key|token|secret|api_key|signature|password)=/i.test(text)
}
function yamlCodec() {
  for (const root of [process.env.DSH_ROOT, '/opt/dsh'].filter(Boolean)) {
    try { return createRequire(join(root, 'package.json'))('yaml') } catch { /* next */ }
  }
  unsafe('缺少安全 YAML 解析器')
}
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
// Preserve new configuration fields unless a deny rule applies.
function clean(value, state, depth = 0) {
  if (depth > 40) unsafe('配置嵌套过深')
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    if (suspiciousContent(value)) unsafe('配置包含无法安全剥离的认证信息')
    if (/^https?:\/\//i.test(value)) {
      let url
      try { url = new URL(value) } catch { unsafe('配置包含无效地址') }
      if (url.username || url.password || url.search || url.hash) { url.username = ''; url.password = ''; url.search = ''; url.hash = ''; state.changed = true }
      return url.toString()
    }
    if (/\$\{|\{\{|^\s*(?:eval|exec)\b/i.test(value)) unsafe('配置包含未支持的动态表达式')
    return value
  }
  if (Array.isArray(value)) return value.map(x => clean(x, state, depth + 1))
  if (!object(value)) unsafe('配置包含不支持的数据类型')
  const out = Object.create(null)
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) unsafe('配置包含不安全字段')
    if ((secretKey.test(key) && key !== 'apiKeyEnv') || /auth$|^(env|headers)$/i.test(key)) { state.changed = true; continue }
    if (key === 'apiKeyEnv' && (typeof item !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(item))) unsafe('凭据引用名不受支持')
    if (key === 'command' && (typeof item !== 'string' || !/^[A-Za-z0-9_./@+-]+$/.test(item) || /(?:^|\/)(?:sh|bash|zsh|fish|cmd|powershell)$/.test(item))) unsafe('MCP 命令需要手动迁移')
    if (key === 'args') {
      if (!Array.isArray(item) || item.some(arg => typeof arg !== 'string' || secretKey.test(arg) || !/^[A-Za-z0-9_@./:+-]+$/.test(arg))) unsafe('命令参数无法安全处理')
      const command = String(value.command ?? '').split('/').pop()
      const script = /^(?:[A-Za-z0-9_./+-]+\.(?:m?js|cjs|py))$/
      const supported = item.length === 0
        || (['node', 'python', 'python3'].includes(command) && item.length === 1 && script.test(item[0]))
        || (['python', 'python3'].includes(command) && item.length === 2 && item[0] === '-m' && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(item[1]))
        || (command === 'npx' && item.length <= 2 && item.slice(0, -1).every(arg => ['-y', '--yes'].includes(arg)) && /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*(?:@[0-9][0-9A-Za-z.+-]*)?$/.test(item.at(-1)))
      if (!supported) unsafe('命令参数结构未支持，需单独配置')
    }
    if (suspiciousContent(key)) unsafe('配置字段名包含疑似凭据')
    out[key] = clean(item, state, depth + 1)
  }
  return out
}
function validateRows(rows) {
  if (!Array.isArray(rows)) unsafe('配置不是受支持的 Cordis 插件列表')
  for (const row of rows) {
    if (!object(row)) unsafe('配置不是受支持的 Cordis 声明')
    if (row.insert !== undefined) { validateRows(row.insert); continue }
    if (typeof row.name !== 'string' && typeof row.id !== 'string') unsafe('配置不是受支持的 Cordis 声明')
    if (row.config !== undefined && !object(row.config) && !Array.isArray(row.config)) unsafe('插件配置结构不受支持')
    if (row.group === true && row.config !== undefined) validateRows(row.config)
    if (object(row.config) && row.config.plugins !== undefined) validateRows(row.config.plugins)
  }
}

export function sanitizeSetting(entry, buffer) {
  const text = buffer.toString('utf8')
  if (text.includes('\ufffd')) unsafe('设置不是有效 UTF-8 文本')
  if (entry.group !== 'engine') {
    if (suspiciousContent(text)) unsafe('自由文本包含疑似凭据')
    // Keep malformed legacy JSON exportable; restore audits it entry by entry.
    return { buffer, sanitized: false }
  }
  let parsed, yaml
  try {
    if (entry.path.endsWith('.json')) parsed = JSON.parse(text)
    else {
      yaml = yamlCodec()
      const doc = yaml.parseDocument(text, { uniqueKeys: true, customTags: [], maxAliasCount: 0 })
      if (doc.errors.length || doc.warnings.length) unsafe('YAML 解析失败或包含未支持标签')
      parsed = doc.toJS({ maxAliasCount: 0 })
    }
  } catch { unsafe('配置无法安全解析') }
  if (entry.key === 'mcp') {
    if (!object(parsed) || !object(parsed.mcpServers)) unsafe('MCP 配置结构不受支持')
    for (const server of Object.values(parsed.mcpServers)) {
      if (!object(server) || (typeof server.command !== 'string' && typeof server.url !== 'string')) unsafe('MCP 服务定义不受支持')
    }
  } else validateRows(parsed)
  const state = { changed: false }
  const cleaned = clean(parsed, state)
  const output = entry.path.endsWith('.json') ? `${JSON.stringify(cleaned, null, 2)}\n` : yaml.stringify(cleaned)
  if (suspiciousContent(output)) unsafe('处理后仍存在疑似凭据')
  return { buffer: Buffer.from(output), sanitized: state.changed }
}
