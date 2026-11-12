#!/usr/bin/env node
/**
 * 依赖方向检查（质量门禁 G3）
 * 见 docs/10-架构/13-依赖规则.md §8
 *
 * 检查项：
 *  1. 包依赖是否在白名单内
 *  2. 只有 packages/kernel 允许直接依赖 @elysia-ai/cordis*
 *  3. 源码中不得出现跨包 internal 路径 import
 *  4. packages/* 运行时依赖总数上限
 *
 * 用法：node scripts/check-deps.mjs
 * 退出码：0 通过；1 有违规
 */
import { readdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME_DEP_LIMIT = 25

/** 包名 → 允许依赖的包名集合（'*' 表示不限） */
const ALLOW = {
  '@elysia-ai/shared': [],
  '@elysia-ai/kernel': ['@elysia-ai/shared', 'cordis-vendor'],
  '@elysia-ai/config': ['@elysia-ai/kernel', '@elysia-ai/shared'],
  '@elysia-ai/loader': ['@elysia-ai/kernel', '@elysia-ai/config', '@elysia-ai/shared'],
  '@elysia-ai/hmr': ['@elysia-ai/loader', '@elysia-ai/config', '@elysia-ai/kernel'],
  '@elysia-ai/protocol': ['@elysia-ai/kernel', '@elysia-ai/shared'],
  '@elysia-ai/database': ['@elysia-ai/kernel', '@elysia-ai/shared'],
  '@elysia-ai/runtime': ['@elysia-ai/protocol', '@elysia-ai/database', '@elysia-ai/kernel', '@elysia-ai/shared'],
  '@elysia-ai/llm': ['@elysia-ai/kernel', '@elysia-ai/shared'],
  '@elysia-ai/agent': ['@elysia-ai/llm', '@elysia-ai/database', '@elysia-ai/kernel', '@elysia-ai/shared', '@elysia-ai/protocol'],
  '@elysia-ai/observability': ['@elysia-ai/kernel', '@elysia-ai/shared'],
  '@elysia-ai/webui': ['@elysia-ai/kernel', '@elysia-ai/config', '@elysia-ai/observability', '@elysia-ai/shared'],
  '@elysia-ai/webui-client': [],
  '@elysia-ai/elysia': '*',
}

const errors = []
const warnings = []

async function walk(dir, filter) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', '.git', 'tests'].includes(entry.name)) continue
      out.push(...(await walk(full, filter)))
    } else if (filter(entry.name)) out.push(full)
  }
  return out
}

async function collectPackages() {
  const roots = [join(ROOT, 'packages'), join(ROOT, 'plugins'), join(ROOT, 'apps')]
  const pkgs = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const json = join(root, entry.name, 'package.json')
      if (!existsSync(json)) continue
      const data = JSON.parse(await readFile(json, 'utf8'))
      pkgs.push({ dir: join(root, entry.name), name: data.name, data })
    }
  }
  return pkgs
}

const pkgs = await collectPackages()

if (pkgs.length === 0) {
  console.log('未发现 packages/ plugins/ apps/ 下的包（代码尚未开始），跳过依赖检查。')
  process.exit(0)
}

// 1 + 2：依赖白名单与 vendor 直连
for (const pkg of pkgs) {
  const deps = Object.keys(pkg.data.dependencies ?? {})
  const isKernel = pkg.name === '@elysia-ai/kernel'

  for (const dep of deps) {
    if (dep.startsWith('@elysia-ai/cordis')) {
      if (!isKernel) errors.push(`${pkg.name}: 直接依赖 ${dep}（只允许 kernel 这样做）`)
      continue
    }
    const allow = ALLOW[pkg.name]
    if (allow === '*') continue
    if (!allow) {
      if (pkg.name.startsWith('@elysia-ai/plugin-')) {
        if (!['@elysia-ai/elysia', '@elysia-ai/shared'].includes(dep) && dep.startsWith('@elysia-ai/')) {
          errors.push(`${pkg.name}: 插件只允许依赖框架公开包，实际依赖 ${dep}（应为 peerDependency）`)
        }
        continue
      }
      warnings.push(`${pkg.name}: 未在 13-依赖规则 登记，跳过多余检查`)
      continue
    }
    if (dep.startsWith('@elysia-ai/') && !allow.includes(dep)) {
      errors.push(`${pkg.name}: 依赖 ${dep} 不在白名单 ${JSON.stringify(allow)}`)
    }
  }

  // 插件不得把框架包写进 dependencies
  if (pkg.name.startsWith('@elysia-ai/plugin-')) {
    for (const dep of deps) {
      if (dep === '@elysia-ai/elysia') {
        errors.push(`${pkg.name}: @elysia-ai/elysia 必须是 peerDependencies 而非 dependencies`)
      }
    }
  }
}

// 3：跨包 internal import
const sourceFiles = []
for (const base of ['packages', 'plugins', 'apps']) {
  sourceFiles.push(...(await walk(join(ROOT, base), (n) => n.endsWith('.ts') || n.endsWith('.tsx'))))
}
for (const file of sourceFiles) {
  const text = await readFile(file, 'utf8')
  for (const m of text.matchAll(/from\s+['"](@elysia-ai\/[^'"]*\/internal\/[^'"]*)['"]/g)) {
    errors.push(`${relative(ROOT, file)}: 跨包 internal 导入 ${m[1]}`)
  }
  if (!relative(ROOT, file).replaceAll('\\', '/').startsWith('packages/kernel/')) {
    for (const m of text.matchAll(/from\s+['"](@elysia-ai\/cordis[^'"]*)['"]/g)) {
      errors.push(`${relative(ROOT, file)}: 直接导入 vendor 包 ${m[1]}（应经 @elysia-ai/kernel）`)
    }
  }
}

// 4：运行时依赖数量
const runtimeDeps = new Set()
for (const pkg of pkgs) {
  if (!pkg.name.startsWith('@elysia-ai/')) continue
  for (const dep of Object.keys(pkg.data.dependencies ?? {})) {
    if (!dep.startsWith('@elysia-ai/')) runtimeDeps.add(dep)
  }
}
if (runtimeDeps.size > RUNTIME_DEP_LIMIT) {
  warnings.push(`运行时第三方依赖 ${runtimeDeps.size} 个，超过上限 ${RUNTIME_DEP_LIMIT}：${[...runtimeDeps].join(', ')}`)
}

console.log(`检查 ${pkgs.length} 个包、${sourceFiles.length} 个源文件`)
if (warnings.length) {
  console.log(`\n警告 ${warnings.length} 条：`)
  for (const w of warnings) console.log('  ⚠ ' + w)
}
if (errors.length) {
  console.log(`\n错误 ${errors.length} 条：`)
  for (const e of errors) console.log('  ✘ ' + e)
  process.exit(1)
}
console.log('\n✔ 依赖方向检查通过')
