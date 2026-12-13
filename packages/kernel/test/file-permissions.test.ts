import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type FilePermissionExecFn,
  inspectOwnerOnlyFilePermissions,
  inspectWindowsSddl,
  resolveWindowsSystemBinary,
  tightenOwnerOnlyFilePermissions,
} from '../src/config/file-permissions.ts'
import { SecretStore } from '../src/config/secrets.ts'

const createdTempDirs: string[] = []

afterEach(async () => {
  for (const dirPath of createdTempDirs.splice(0)) {
    await fs.rm(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

async function createTempFile(
  name: string,
  content = '{}',
  dirPrefix = 'elysia-perms-test-',
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), dirPrefix))
  createdTempDirs.push(dir)
  const filePath = path.join(dir, name)
  await fs.writeFile(filePath, content, 'utf8')
  return filePath
}

describe('Cross-platform owner-only file permissions (R2-N2, R3-N2, R3-N3)', () => {
  it('detects missing files cleanly on all platforms', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-perms-missing-'))
    createdTempDirs.push(dir)
    const result = await inspectOwnerOnlyFilePermissions(path.join(dir, 'nope.json'))
    expect(result.status).toBe('missing')
  })

  it('invokes absolute System32 binaries and audits both SDDL and legacy icacls output', async () => {
    const filePath = await createTempFile('secrets.json')
    const calls: Array<{ readonly file: string; readonly args: readonly string[] }> = []
    let isTightened = false
    const expectedWhoami = resolveWindowsSystemBinary('whoami.exe')
    const expectedIcacls = resolveWindowsSystemBinary('icacls.exe')

    const mockExec: FilePermissionExecFn = async (file, args) => {
      calls.push({ file, args })
      if (file === expectedWhoami) {
        return { stdout: '"DESKTOP\\alice","S-1-5-21-100-200-300-1001"\r\n', stderr: '' }
      }
      if (file === expectedIcacls && args.includes('/inheritance:r')) {
        isTightened = true
        return { stdout: 'Successfully processed 1 files\r\n', stderr: '' }
      }
      if (file === expectedIcacls && !isTightened) {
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
      (entry) => entry.file === expectedIcacls && entry.args.includes('/inheritance:r'),
    )
    expect(tightenCall?.args).toEqual([
      filePath,
      '/inheritance:r',
      '/remove',
      '*S-1-5-32-544',
      '/remove',
      '*S-1-5-32-545',
      '/remove',
      '*S-1-5-11',
      '/remove',
      '*S-1-1-0',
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

  it('parses UTF-16LE SDDL DACLs independently of Windows locale or codepage', () => {
    const ownerSid = 'S-1-5-21-100-200-300-1001'
    const broadSddl = `\uFEFF秘密 文件.json\r\nD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ownerSid})`
    const broadResult = inspectWindowsSddl(broadSddl, ownerSid)
    expect(broadResult.status).toBe('loose')
    expect(broadResult.detail).toContain('BA')

    const unprotectedSddl = `secrets.json\r\nD:AI(A;;FA;;;SY)(A;;FA;;;${ownerSid})`
    expect(inspectWindowsSddl(unprotectedSddl, ownerSid).status).toBe('loose')

    const cleanSddl = `\uFEFF秘密 文件.json\r\nD:PAI(A;;FA;;;SY)(A;;FA;;;${ownerSid})`
    expect(inspectWindowsSddl(cleanSddl, ownerSid).status).toBe('ok')

    // Windows Server often includes O:/G: prefixes and trailing S:(ML;...) SACL labels on the same line,
    // and abbreviates built-in local Administrator RID -500 as LA in SDDL.
    const adminOwnerSid = 'S-1-5-21-100-200-300-500'
    const serverSddl = `secrets.json\r\nO:BAG:SYD:P(A;;FA;;;LA)(A;;FA;;;SY)S:(ML;;NW;;;LW)`
    expect(inspectWindowsSddl(serverSddl, adminOwnerSid)).toMatchObject({ status: 'ok' })
  })

  it.runIf(process.platform === 'win32')(
    'tightens and verifies real Windows NTFS ACL on CJK+space paths even when a shadowed whoami leads PATH (R3-N2, R3-N3)',
    async () => {
      // Simulate Git Bash / MSYS2 placing an incompatible `whoami` ahead of System32 in PATH.
      const shadowDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-shadow-path-'))
      createdTempDirs.push(shadowDir)
      await fs.writeFile(path.join(shadowDir, 'whoami.cmd'), '@echo off\r\nexit /b 99\r\n', 'utf8')
      await fs.writeFile(path.join(shadowDir, 'whoami.exe'), 'not-a-valid-pe', 'utf8')

      const originalPath = process.env.PATH
      process.env.PATH = `${shadowDir}${path.delimiter}${originalPath ?? ''}`
      try {
        const cjkFilePath = await createTempFile(
          '密钥 配置.json',
          '{"secrets":{}}',
          'elysia-权限 测试-',
        )
        const before = await inspectOwnerOnlyFilePermissions(cjkFilePath)
        expect(before.status).toBe('loose')

        await tightenOwnerOnlyFilePermissions(cjkFilePath)

        const after = await inspectOwnerOnlyFilePermissions(cjkFilePath)
        expect(after).toEqual({ status: 'ok', detail: expect.any(String) })
      } finally {
        process.env.PATH = originalPath
      }
    },
  )

  it('preserves disk and memory consistency when permission tightening fails before rename (R3-N4)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-secret-atomic-'))
    createdTempDirs.push(dir)
    const secretsPath = path.join(dir, 'secrets.json')
    const failingExec: FilePermissionExecFn = async () => {
      throw new Error('simulated icacls failure')
    }

    const store = new SecretStore({
      filePath: secretsPath,
      platform: 'win32',
      execFileFn: failingExec,
    })

    await expect(store.set('api_key', 'top-secret-value')).rejects.toThrow(
      'simulated icacls failure',
    )
    expect(store.get('api_key')).toBeUndefined()
    // Target secrets file must NOT exist on disk, and no orphan .tmp file may remain
    const remainingFiles = await fs.readdir(dir)
    expect(remainingFiles).toEqual([])
  })
})
