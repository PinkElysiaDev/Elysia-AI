import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ExitCode,
  runCli,
  runPluginInstallCommand,
  runPluginListCommand,
  runPluginRemoveCommand,
  runPluginSearchCommand,
} from '../src/bin.ts'
import { runInitCommand } from '../src/commands/init.ts'

function createCapture() {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    writeStdout: (line: string) => {
      stdout.push(line)
    },
    writeStderr: (line: string) => {
      stderr.push(line)
    },
  }
}

describe('elysia plugin CLI commands (list, search, install, remove)', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('lists installed plugins, searches npm directly, installs/removes with config sync, and blocks core removal', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'elysia-cli-plugin-'))
    tempDirs.push(dir)

    const initOut = createCapture()
    const initRes = await runInitCommand({ targetDir: dir, ...initOut })
    expect(initRes.exitCode).toBe(ExitCode.OK)

    // 1) elysia plugin list --json discovers built-in core system plugins
    const listOut = createCapture()
    const listRes = await runPluginListCommand({
      cwd: dir,
      isJsonOutput: true,
      ...listOut,
    })
    expect(listRes.exitCode).toBe(ExitCode.OK)
    const parsedList = JSON.parse(listOut.stdout.join('\n')) as {
      readonly items: readonly { readonly packageName: string }[]
    }
    expect(parsedList.items.some((item) => item.packageName === '@elysia-ai/plugin-webui')).toBe(
      true,
    )

    // 2) elysia plugin search with mock fetch
    const searchOut = createCapture()
    const searchRes = await runPluginSearchCommand({
      cwd: dir,
      query: 'weather',
      registryOverride: 'https://registry.npmjs.org',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            objects: [
              {
                package: {
                  name: 'elysia-ai-plugin-weather',
                  version: '0.3.0',
                  description: 'Weather lookup tool',
                  keywords: ['weather', 'tool'],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      ...searchOut,
    })
    expect(searchRes.exitCode).toBe(ExitCode.OK)
    expect(searchOut.stdout.join('\n')).toContain('elysia-ai-plugin-weather@0.3.0')

    // 3) elysia plugin install appends entry to elysia.config.json preserving comments
    const installOut = createCapture()
    const installRes = await runPluginInstallCommand({
      cwd: dir,
      packageSpec: 'elysia-ai-plugin-weather',
      registryOverride: 'https://registry.npmjs.org',
      commandRunner: async ({ onLine }) => {
        onLine('stdout', '+ elysia-ai-plugin-weather 0.3.0')
        return { exitCode: 0 }
      },
      ...installOut,
    })
    expect(installRes.exitCode).toBe(ExitCode.OK)
    const afterInstallConfig = await readFile(initRes.configPath, 'utf8')
    expect(afterInstallConfig).toContain('elysia-ai-plugin-weather')
    expect(afterInstallConfig).toContain('// 1. JSON Schema 指针')

    // 4) elysia plugin remove rejects protected core plugins
    const protectedOut = createCapture()
    const protectedRes = await runPluginRemoveCommand({
      cwd: dir,
      packageName: '@elysia-ai/plugin-webui',
      ...protectedOut,
    })
    expect(protectedRes.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(protectedOut.stderr.join('\n')).toContain('受保护')

    // 5) elysia plugin remove cleans up community plugin & config entry
    const removeOut = createCapture()
    const removeRes = await runPluginRemoveCommand({
      cwd: dir,
      packageName: 'elysia-ai-plugin-weather',
      commandRunner: async () => ({ exitCode: 0 }),
      ...removeOut,
    })
    expect(removeRes.exitCode).toBe(ExitCode.OK)
    const afterRemoveConfig = await readFile(initRes.configPath, 'utf8')
    expect(afterRemoveConfig).not.toContain('elysia-ai-plugin-weather')

    // 6) CLI help advertises plugin subcommand
    const helpOut = createCapture()
    expect(await runCli(['--help'], { cwd: dir, ...helpOut })).toBe(ExitCode.OK)
    expect(helpOut.stdout.join('\n')).toContain('plugin <list|search|install|remove>')
    await writeFile(path.join(dir, 'done.txt'), 'ok', 'utf8')
  })
})
