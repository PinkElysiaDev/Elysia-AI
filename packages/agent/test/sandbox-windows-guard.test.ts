import { describe, expect, it } from 'vitest'
import {
  isPathInsideDeniedPaths,
  normalizeWindowsComparablePath,
  normalizeWindowsPathSegment,
  type SandboxFsAdapter,
  type ValidatedSandboxPaths,
} from '../src/tools/sandbox/shared.ts'
import { SandboxErrorCode } from '../src/tools/sandbox/types.ts'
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
    async lstat() {
      throw new Error('not needed')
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
