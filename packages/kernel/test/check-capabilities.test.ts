import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

interface CheckCapabilitiesModule {
  readonly CAPABILITY_RULE_CODE: string
  readonly CAPABILITY_UNANALYZABLE_CODE: string
  readonly CAPABILITY_MISSING_MANIFEST_CODE: string
  auditCapabilities(
    rootDir?: string,
    options?: { readonly manifestPaths?: readonly string[] },
  ): {
    readonly registeredCapabilities: string[]
    readonly violations: Array<{
      readonly rule: string
      readonly file: string
      readonly message: string
    }>
  }
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const {
  auditCapabilities,
  CAPABILITY_MISSING_MANIFEST_CODE,
  CAPABILITY_RULE_CODE,
  CAPABILITY_UNANALYZABLE_CODE,
} = (await import(
  pathToFileURL(path.join(REPO_ROOT, 'scripts', 'check-capabilities.mjs')).href
)) as CheckCapabilitiesModule

const tempRoots: string[] = []

function makeTempRepo(files: Readonly<Record<string, string>>): string {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elysia-cap-gate-'))
  tempRoots.push(rootDir)
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(rootDir, relPath)
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, content, 'utf8')
  }
  return rootDir
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('check-capabilities hardened AST gate (R4-N3)', () => {
  it('fails closed on unanalyzable local variable, property access, and shorthand requiredCapabilities', () => {
    const rootDir = makeTempRepo({
      'packages/demo/src/index.ts': `
        declare function buildCaps(): string[]
        declare function buildMeta(): { requiredCapabilities: string[] }
        export function mount(agent: { registerTool(spec: unknown): void }): void {
          const caps = buildCaps()
          agent.registerTool({ name: 't1', requiredCapabilities: caps })

          const meta = buildMeta()
          agent.registerTool({ name: 't2', requiredCapabilities: meta.requiredCapabilities })

          const requiredCapabilities = buildCaps()
          agent.registerTool({ name: 't3', requiredCapabilities })
        }
      `,
    })

    const result = auditCapabilities(rootDir)
    const unanalyzable = result.violations.filter((v) => v.rule === CAPABILITY_UNANALYZABLE_CODE)
    expect(unanalyzable).toHaveLength(3)
  })

  it('prevents cross-file same-name catalog collisions when one file never registers its catalog', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/unregistered.ts': `
        const CAPS = [{ id: 'ghost:cap', defaultTier: 'admin' }]
        export function mountA(agent: { registerTool(spec: unknown): void }): void {
          agent.registerTool({ name: 'ghost', requiredCapabilities: ['ghost:cap'] })
        }
        export { CAPS }
      `,
      'packages/b/src/registered.ts': `
        const CAPS = [{ id: 'real:cap', defaultTier: 'member' }]
        export function mountB(perms: { registerCapability(spec: unknown): void }): void {
          for (const spec of CAPS) {
            perms.registerCapability(spec)
          }
        }
      `,
    })

    const result = auditCapabilities(rootDir)
    expect(result.registeredCapabilities).toEqual(['real:cap'])
    expect(result.violations).toEqual([
      expect.objectContaining({
        rule: CAPABILITY_RULE_CODE,
        message: expect.stringContaining('ghost:cap'),
      }),
    ])
  })

  it('credits imported catalog symbols across files when explicitly imported and registered', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/catalog.ts': `
        export const SHARED_CAPS = [{ id: 'shared:cap', defaultTier: 'member' }]
      `,
      'packages/a/src/index.ts': `
        import { SHARED_CAPS } from './catalog.ts'
        export function mount(
          perms: { registerCapability(spec: unknown): void },
          agent: { registerTool(spec: unknown): void },
        ): void {
          for (const spec of SHARED_CAPS) {
            perms.registerCapability(spec)
          }
          agent.registerTool({ name: 'ok', requiredCapabilities: ['shared:cap'] })
        }
      `,
    })

    const result = auditCapabilities(rootDir)
    expect(result.violations).toEqual([])
    expect(result.registeredCapabilities).toEqual(['shared:cap'])
  })

  it('fails closed when an explicit --manifest path is missing or malformed', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/index.ts': `export const noop = 1\n`,
    })
    const missingManifest = path.join(rootDir, 'dist', 'missing-manifest.json')
    const malformedManifest = path.join(rootDir, 'dist', 'malformed.json')
    fs.mkdirSync(path.dirname(malformedManifest), { recursive: true })
    fs.writeFileSync(malformedManifest, '{"bad": true}', 'utf8')

    const missingResult = auditCapabilities(rootDir, { manifestPaths: [missingManifest] })
    expect(missingResult.violations).toEqual([
      expect.objectContaining({ rule: CAPABILITY_MISSING_MANIFEST_CODE }),
    ])

    const malformedResult = auditCapabilities(rootDir, { manifestPaths: [malformedManifest] })
    expect(malformedResult.violations).toEqual([
      expect.objectContaining({ rule: CAPABILITY_MISSING_MANIFEST_CODE }),
    ])
  })

  it('permits genuine enclosing parameter forwarding and explicit dynamic annotations', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/wrapper.ts': `
        export function wrapTool(requiredCapabilities: readonly string[], spec: { requiredCapabilities: readonly string[] }) {
          return [
            { name: 'w1', requiredCapabilities },
            { name: 'w2', requiredCapabilities: spec.requiredCapabilities },
            /* check-capabilities: dynamic */
            { name: 'w3', requiredCapabilities: [getDynamicCap()] },
          ]
        }
        declare function getDynamicCap(): string
      `,
    })

    const result = auditCapabilities(rootDir)
    expect(result.violations).toEqual([])
  })
})
