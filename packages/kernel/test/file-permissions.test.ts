import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type FilePermissionExecFn,
  inspectOwnerOnlyFilePermissions,
  tightenOwnerOnlyFilePermissions,
} from '../src/config/file-permissions.ts'

const createdTempDirs: string[] = []

afterEach(async () => {
  for (const dirPath of createdTempDirs.splice(0)) {
    await fs.rm(dirPath, { recursive: true, force: true })
  }
})

async function createTempFile(name: string, content = '{}'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-perms-test-'))
  createdTempDirs.push(dir)
  const filePath = path.join(dir, name)
  await fs.writeFile(filePath, content, 'utf8')
  return filePath
}

describe('Cross-platform owner-only file permissions (R2-N2)', () => {
  it('detects missing files cleanly on all platforms', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-perms-missing-'))
    createdTempDirs.push(dir)
    const result = await inspectOwnerOnlyFilePermissions(path.join(dir, 'nope.json'))
    expect(result.status).toBe('missing')
  })

  it('invokes SID-based icacls and flags inherited/broad Windows ACEs via mocked executor', async () => {
    const filePath = await createTempFile('secrets.json')
    const calls: Array<{ readonly file: string; readonly args: readonly string[] }> = []
    let isTightened = false

    const mockExec: FilePermissionExecFn = async (file, args) => {
      calls.push({ file, args })
      if (file === 'whoami') {
        return { stdout: '"DESKTOP\\alice","S-1-5-21-100-200-300-1001"\r\n', stderr: '' }
      }
      if (file === 'icacls' && args.includes('/inheritance:r')) {
        isTightened = true
        return { stdout: 'Successfully processed 1 files\r\n', stderr: '' }
      }
      if (file === 'icacls' && !isTightened) {
        return {
          stdout: [
            `${filePath} BUILTIN\\Users:(I)(RX)`,
            '             NT AUTHORITY\\SYSTEM:(I)(F)',
            '             DESKTOP\\alice:(I)(F)',
          ].join('\r\n'),
          stderr: '',
        }
      }
      return {
        stdout: [`${filePath} NT AUTHORITY\\SYSTEM:(F)`, '             DESKTOP\\alice:(F)'].join(
          '\r\n',
        ),
        stderr: '',
      }
    }

    const before = await inspectOwnerOnlyFilePermissions(filePath, {
      platform: 'win32',
      execFileFn: mockExec,
    })
    expect(before.status).toBe('loose')
    expect(before.detail).toContain('BUILTIN\\Users')

    await tightenOwnerOnlyFilePermissions(filePath, {
      platform: 'win32',
      execFileFn: mockExec,
    })
    const tightenCall = calls.find(
      (entry) => entry.file === 'icacls' && entry.args.includes('/inheritance:r'),
    )
    expect(tightenCall?.args).toEqual([
      filePath,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-21-100-200-300-1001:(F)',
      '/grant:r',
      '*S-1-5-18:(F)',
    ])

    const after = await inspectOwnerOnlyFilePermissions(filePath, {
      platform: 'win32',
      execFileFn: mockExec,
    })
    expect(after.status).toBe('ok')
  })

  it.runIf(process.platform === 'win32')(
    'tightens and verifies real Windows NTFS ACL on host filesystem',
    async () => {
      const filePath = await createTempFile('live-secrets.json', '{"secrets":{}}')
      const before = await inspectOwnerOnlyFilePermissions(filePath)
      expect(before.status).toBe('loose')

      await tightenOwnerOnlyFilePermissions(filePath)

      const after = await inspectOwnerOnlyFilePermissions(filePath)
      expect(after.status).toBe('ok')
    },
  )
})
