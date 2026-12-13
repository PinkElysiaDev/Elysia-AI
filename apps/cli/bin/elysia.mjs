#!/usr/bin/env node
import { ExitCode, runCli } from '../dist/bin.js'

const CLI_ARG_OFFSET = 2

void runCli(process.argv.slice(CLI_ARG_OFFSET))
  .then((exitCode) => {
    process.exitCode = exitCode
  })
  .catch((error) => {
    const detail = error instanceof Error ? error.message : String(error)
    process.stderr.write(`CLI 发生未预期错误：${detail}\n`)
    process.exitCode = ExitCode.FATAL_STARTUP
  })
