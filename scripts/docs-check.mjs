#!/usr/bin/env node
/**
 * 文档一致性检查（质量门禁 G6）
 * 见 docs/50-工程/53-文档规范.md §6
 *
 * 用法：node scripts/docs-check.mjs [--fix-report]
 * 退出码：0 全部通过；1 有错误
 */
import { readdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = join(ROOT, 'docs')

const errors = []
const warnings = []
const rel = (p) => relative(ROOT, p).replaceAll('\\', '/')

async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else if (entry.name.endsWith('.md')) out.push(full)
  }
  return out
}

// ---------- 读取基准 ----------
async function loadBaseline() {
  const schema = await readFile(join(DOCS, '30-数据/31-数据库表结构.md'), 'utf8')
  const tables = new Set([...schema.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1]))
  tables.add('_migrations')

  const index = await readFile(join(DOCS, '40-模块/40-索引.md'), 'utf8')
  const services = new Set([...index.matchAll(/`ctx\.(\w+)`/g)].map((m) => m[1]))

  return { tables, services }
}

// ---------- 各项检查 ----------
/** 去掉围栏代码块与行内代码，避免把示例当真正文 */
function stripCode(text) {
  return text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
}

function checkLinks(file, text) {
  text = stripCode(text)
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = m[1]
    if (/^(https?:|mailto:|#)/.test(target)) continue
    const path = target.split('#')[0]
    if (!path) continue
    const abs = resolve(dirname(file), decodeURIComponent(path))
    if (!existsSync(abs)) errors.push(`${rel(file)}: 链接目标不存在 -> ${target}`)
  }
}

const TEMPLATE = [
  '## 1. 一句话职责',
  '## 2. 架构位置与依赖',
  '## 3. 对外 API',
  '## 4. 数据结构',
  '## 5. 生命周期',
  '## 6. 配置项',
  '## 7. 事件与扩展点',
  '## 8. 错误处理与降级',
  '## 9. 与其他模块的边界',
  '## 10. 测试要点',
  '## 11. 反模式',
  '## 12. 未决事项',
]

function checkTemplate(file, text) {
  const relPath = rel(file)
  if (!/docs\/40-模块\/(kernel|protocol|runtime|agent|webui|ops)\//.test(relPath)) return
  for (const h of TEMPLATE) {
    const variants = [h, h.replace(' / ', '/'), h.replace(' / ', '／')]
    if (!variants.some((v) => text.includes(v))) {
      errors.push(`${relPath}: 缺少模板标题 "${h}"`)
    }
  }
}

function checkHeader(file, text) {
  const relPath = rel(file)
  if (relPath.endsWith('README.md')) return
  if (!/^# .+/m.test(text)) errors.push(`${relPath}: 缺少一级标题`)
  if (!relPath.includes('40-索引') && !text.includes('> **一句话**')) {
    warnings.push(`${relPath}: 缺少 "> **一句话**" 头`)
  }
}

const BANNED = [
  /\bassignee\b/i,
  /koishi-plugin-.*兼容/,
  /elsyia/i,
  /elysiajs/i,
]
const BANNED_EXEMPT = [
  'docs/00-总纲/02-六痛点对策.md', // 讲痛点时必须提 assignee
  'docs/00-总纲/03-术语表.md',     // 禁用词表本身
  'docs/10-架构/11-技术选型.md',
  'docs/40-模块/runtime/426-身份服务.md',
]

function checkBannedWords(file, text) {
  const relPath = rel(file)
  if (BANNED_EXEMPT.includes(relPath)) return
  for (const re of BANNED) {
    const m = text.match(re)
    if (m) warnings.push(`${relPath}: 出现禁用词 "${m[0]}"（见术语表 §7）`)
  }
}

// 只抓"整行就是占位符"或标题里带占位符的情况；正文里讨论这些词（如规范文档）不算
const PLACEHOLDER = /^\s*(?:[*_>-]\s*)?(?:TODO|TBD|FIXME|待补充|待定内容)\s*$/m

function checkPlaceholders(file, text) {
  // 仅检查正文（忽略代码块与行内代码里的示例）
  const m = stripCode(text).match(PLACEHOLDER)
  if (m) errors.push(`${rel(file)}: 含占位词 "${m[0]}"（不确定内容请写入未决事项）`)
}

function checkTables(file, text, baseline) {
  const relPath = rel(file)
  // 只看反引号包裹的标识符，且必须是复数形式、不是列名
  for (const m of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
    const word = m[1]
    if (!word.endsWith('s')) continue          // 表名是复数
    if (word.endsWith('_id')) continue          // 列名
    if (word.startsWith('elysia.')) continue    // 文件名
    if (/^(packages|plugins|apps|docs|vendor|tests|scripts)\//.test(word)) continue
    // 外部 API 字段名与常见模块名，不是我们的表
    if (['node_modules', 'child_process', 'prompt_tokens', 'tool_calls', 'parallel_tool_calls', 'cost_micros', 'get_status', 'new_chat_members'].includes(word)) continue
    if (baseline.tables.has(word)) continue
    warnings.push(`${relPath}: 疑似未定义的表名 "${word}"`)
  }
}

// kernel 原语与选择器，不是需要登记的服务
const CTX_PRIMITIVES = new Set([
  'get', 'set', 'on', 'once', 'before', 'after', 'emit', 'plugin', 'effect', 'inject',
  'isolate', 'intercept', 'extend', 'logger', 'root', 'fiber', 'reflect', 'registry',
  'events', 'loader', 'timer', 'setInterval', 'setTimeout', 'clock', 'until', 'effects',
  'filter', 'guild', 'user', 'private', 'channel', 'command', 'xxx', 'session', 'foo',
  'agentLoop', 'effects', 'until', 'patch',
])

function checkServices(file, text, baseline) {
  for (const m of text.matchAll(/`ctx\.([a-z][A-Za-z]+)(?:\(|\b)/g)) {
    const key = m[1]
    if (CTX_PRIMITIVES.has(key)) continue
    if (!baseline.services.has(key)) {
      warnings.push(`${rel(file)}: 服务键 ctx.${key} 未在 40-索引登记`)
    }
  }
}

// ---------- 主流程 ----------
const baseline = await loadBaseline()
const files = (await walk(DOCS)).sort()

for (const file of files) {
  const text = await readFile(file, 'utf8')
  checkLinks(file, text)
  checkTemplate(file, text)
  checkHeader(file, text)
  checkBannedWords(file, text)
  checkPlaceholders(file, text)
  checkTables(file, text, baseline)
  checkServices(file, text, baseline)
}

// README 与 vendor 也算文档
for (const extra of [join(ROOT, 'README.md'), join(ROOT, 'vendor/UPSTREAM.md')]) {
  if (existsSync(extra)) checkLinks(extra, await readFile(extra, 'utf8'))
}

console.log(`扫描 ${files.length} 份文档`)
if (warnings.length) {
  console.log(`\n警告 ${warnings.length} 条：`)
  for (const w of warnings) console.log('  ⚠ ' + w)
}
if (errors.length) {
  console.log(`\n错误 ${errors.length} 条：`)
  for (const e of errors) console.log('  ✘ ' + e)
  process.exit(1)
}
console.log('\n✔ 文档检查通过')
