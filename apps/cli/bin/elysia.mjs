#!/usr/bin/env node

const CLI_ARG_OFFSET = 2
const EXIT_FATAL_STARTUP = 1

async function main() {
  let cliModule
  try {
    cliModule = await import('../dist/bin.js')
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null ? String(Reflect.get(error, 'code') ?? '') : ''
    if (code === 'ERR_MODULE_NOT_FOUND') {
      process.stderr.write(
        'Elysia CLI 尚未构建（缺少 apps/cli/dist/bin.js）。请先在仓库根目录执行 `pnpm run build` 后重试。\n',
      )
      process.exitCode = EXIT_FATAL_STARTUP
      return
    }
    throw error
  }

  const exitCode = await cliModule.runCli(process.argv.slice(CLI_ARG_OFFSET))
  process.exitCode = exitCode
}

void main().catch((error) => {
  const detail = error instanceof Error ? error.message : String(error)
  process.stderr.write(`CLI 发生未预期错误：${detail}\n`)
  process.exitCode = EXIT_FATAL_STARTUP
})
