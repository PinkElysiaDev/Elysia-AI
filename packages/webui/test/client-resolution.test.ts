import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveDefaultClientDistDirWithSource } from '../src/service.ts'

describe('@elysia-ai/webui Seam 3 client dist resolution (R4-N6)', () => {
  it('resolves @elysia-ai/webui-client via package lookup rather than falling back silently to ../../webui-client/dist', async () => {
    const resolved = await resolveDefaultClientDistDirWithSource()
    expect(resolved.dir).not.toBeNull()
    expect(resolved.source).toBeOneOf(['package-esm', 'host-require'])
    expect(fs.existsSync(path.join(resolved.dir ?? '', 'index.html'))).toBe(true)
  })
})
