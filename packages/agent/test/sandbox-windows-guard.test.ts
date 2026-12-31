import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { HostDirectSandboxBackend } from '../src/tools/sandbox/host-direct.ts'
import {
  isPathInsideDeniedPaths,
  normalizeWindowsComparablePath,
  normalizeWindowsPathSegment,
  type ValidatedSandboxPaths,
} from '../src/tools/sandbox/shared.ts'
import {
  SandboxErrorCode,
  type SandboxFsAdapter,
  SandboxMode,
  type SandboxSpawnFn,
} from '../src/tools/sandbox/types.ts'
import { validateWindowsArgumentPaths } from '../src/tools/sandbox/windows-guard.ts'

const WIN_WORKSPACE = 'C:\\workspace'
const WIN_DATA_DIR = 'C:\\workspace\\data'
const WIN_WEBUI_AUTH = 'C:\\workspace\\data\\webui-auth.json'
const WIN_SECRETS = 'C:\\workspace\\data\\secrets.json'

function createMockWinFsAdapter(): SandboxFsAdapter {
  const realMap = new Map<string, string>([
    [WIN_WORKSPACE.toLowerCase(), WIN_WORKSPACE],
    [WIN_DATA_DIR.toLowerCase(), WIN_DATA_DIR],
    [WIN_WEBUI_AUTH.toLowerCase(), WIN_WEBUI_AUTH],
    [WIN_SECRETS.toLowerCase(), WIN_SECRETS],
  ])
  return {
    async realpath(targetPath: string): Promise<string> {
      const canonical = realMap.get(normalizeWindowsComparablePath(targetPath))
      if (canonical === undefined) {
        const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
      return canonical
    },
  }
}

const VALIDATED_PATHS: ValidatedSandboxPaths = Object.freeze({
  resolvedWorkspaceRoot: WIN_WORKSPACE,
  resolvedCwd: WIN_WORKSPACE,
  resolvedDeniedPaths: Object.freeze([WIN_WEBUI_AUTH, WIN_SECRETS]),
})

describe('Windows sandbox denied-path trailing dot, space, and ADS canonicalization (R4-N10)', () => {
  it('strips trailing dots, spaces, and ADS suffixes from every Windows path segment while preserving . and ..', () => {
    expect(normalizeWindowsPathSegment('.')).toBe('.')
    expect(normalizeWindowsPathSegment('..')).toBe('..')
    expect(normalizeWindowsPathSegment('webui-auth.json.')).toBe('webui-auth.json')
    expect(normalizeWindowsPathSegment('webui-auth.json   ')).toBe('webui-auth.json')
    expect(normalizeWindowsPathSegment('webui-auth.json.. . ')).toBe('webui-auth.json')
    expect(normalizeWindowsPathSegment('webui-auth.json::$DATA')).toBe('webui-auth.json')
    expect(normalizeWindowsComparablePath('C:\\workspace\\data.\\webui-auth.json.. ')).toBe(
      'c:\\workspace\\data\\webui-auth.json',
    )
  })

  it('blocks all trailing dot, trailing space, intermediate directory, and ADS bypasses against deniedPaths', async () => {
    const fsAdapter = createMockWinFsAdapter()
    const attackVectors = [
      'data\\webui-auth.json.',
      'data\\webui-auth.json ',
      'data\\webui-auth.json.. ',
      'data\\webui-auth.json. .',
      'data.\\webui-auth.json',
      'data \\webui-auth.json',
      'data. \\webui-auth.json.',
      'data/webui-auth.json.',
      'data./webui-auth.json ',
      'data\\WEBUI-AUTH.JSON.',
      'C:\\workspace\\data\\webui-auth.json.',
      'C:\\workspace\\data.\\secrets.json ',
      'data\\sub.\\..\\webui-auth.json.',
      'data\\webui-auth.json::$DATA',
      'data\\secrets.json:hidden',
    ]

    for (const attackArg of attackVectors) {
      expect(
        isPathInsideDeniedPaths(
          attackArg.startsWith('C:') ? attackArg : `${WIN_WORKSPACE}\\${attackArg}`,
          VALIDATED_PATHS.resolvedDeniedPaths,
          'win32',
        ),
      ).toBe(true)

      await expect(
        validateWindowsArgumentPaths([attackArg], VALIDATED_PATHS, fsAdapter),
      ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    }

    // Bare filename directly inside `data/` cwd with trailing dot/space is also blocked.
    const dataCwdPaths: ValidatedSandboxPaths = Object.freeze({
      resolvedWorkspaceRoot: WIN_WORKSPACE,
      resolvedCwd: WIN_DATA_DIR,
      resolvedDeniedPaths: VALIDATED_PATHS.resolvedDeniedPaths,
    })
    for (const bareAttack of ['webui-auth.json.', 'webui-auth.json ', 'secrets.json..']) {
      await expect(
        validateWindowsArgumentPaths([bareAttack], dataCwdPaths, fsAdapter),
      ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    }

    // Safe workspace files remain allowed.
    await expect(
      validateWindowsArgumentPaths(['src\\index.ts', 'README.md'], VALIDATED_PATHS, fsAdapter),
    ).resolves.toBeUndefined()
  })
})

function createMockSpawnFn(stdoutText: string, exitCode = 0): SandboxSpawnFn {
  return (_command, _args, _options) => {
    const emitter = new EventEmitter()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(emitter, {
      pid: 4242,
      stdout,
      stderr,
      kill: () => true,
    }) as unknown as ChildProcess
    queueMicrotask(() => {
      stdout.end(stdoutText)
      stderr.end('')
      emitter.emit('close', exitCode, null)
    })
    return child
  }
}

describe('HostDirectSandboxBackend controlled mode=off execution & deniedPaths enforcement', () => {
  it('probes hasKernelIsolation=false, executes mode=off with sanitized env, rejects isolated modes, and blocks deniedPaths (including symlinks)', async () => {
    const symlinkPath = 'C:\\workspace\\project\\link-to-secrets.json'
    const baseFs = createMockWinFsAdapter()
    const fsAdapter: SandboxFsAdapter = {
      async realpath(targetPath: string): Promise<string> {
        if (targetPath.toLowerCase() === symlinkPath.toLowerCase()) {
          return WIN_SECRETS
        }
        return baseFs.realpath(targetPath)
      },
    }
    const signal = new AbortController().signal
    const backend = new HostDirectSandboxBackend({
      platform: 'win32',
      workspaceRoot: WIN_WORKSPACE,
      deniedPaths: ['data/secrets.json', '~/forbidden-home', ''],
      fsAdapter,
      spawnFn: createMockSpawnFn('ok-direct'),
    })

    expect(await backend.isAvailable()).toBe(true)
    const probeResult = await backend.probe()
    expect(probeResult.hasKernelIsolation).toBe(false)
    expect(probeResult.supportedModes).toEqual([SandboxMode.OFF])

    // Fails closed if caller attempts isolated mode on host-direct backend.
    await expect(
      backend.exec({
        command: 'node',
        args: ['-v'],
        cwd: WIN_WORKSPACE,
        mode: SandboxMode.READ_ONLY,
        signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })

    // Blocks denied cwd, direct/flag denied path arguments, and symlink targets resolving into deniedPaths.
    await expect(
      backend.exec({
        command: 'node',
        args: ['-e', '1'],
        cwd: WIN_SECRETS,
        mode: SandboxMode.OFF,
        signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })

    await expect(
      backend.exec({
        command: 'node',
        args: ['--config=data\\secrets.json'],
        cwd: WIN_WORKSPACE,
        mode: SandboxMode.OFF,
        signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })

    await expect(
      backend.exec({
        command: 'node',
        args: [symlinkPath],
        cwd: WIN_WORKSPACE,
        mode: SandboxMode.OFF,
        signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })

    // Executes safe mode=off calls cleanly (both with and without per-request deniedPaths).
    const execResult = await backend.exec({
      command: 'node',
      args: ['--version', 'README.md'],
      cwd: WIN_WORKSPACE,
      mode: SandboxMode.OFF,
      signal,
      deniedPaths: ['data/webui-auth.json'],
    })
    expect(execResult.exitCode).toBe(0)
    expect(execResult.stdout).toBe('ok-direct')

    const minimalBackend = new HostDirectSandboxBackend({
      platform: 'win32',
      deniedPaths: [],
      fsAdapter,
      spawnFn: createMockSpawnFn('ok-empty-denied'),
    })
    const minimalResult = await minimalBackend.exec({
      command: 'node',
      args: ['-v'],
      cwd: WIN_WORKSPACE,
      mode: SandboxMode.OFF,
      signal,
    })
    expect(minimalResult.stdout).toBe('ok-empty-denied')
    await expect(backend.killAllActiveProcesses()).resolves.toBeUndefined()
  })
})
