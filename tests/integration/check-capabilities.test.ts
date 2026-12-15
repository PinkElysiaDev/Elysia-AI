import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Untyped ESM gate script; narrowed via CheckCapabilitiesModule below.
import * as checkCapabilitiesRaw from '../../scripts/check-capabilities.mjs'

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

const {
  auditCapabilities,
  CAPABILITY_MISSING_MANIFEST_CODE,
  CAPABILITY_RULE_CODE,
  CAPABILITY_UNANALYZABLE_CODE,
} = checkCapabilitiesRaw as unknown as CheckCapabilitiesModule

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

  it('fails closed on uncalled parameter-forwarding wrappers without explicit dynamic annotation (M6c/M6d)', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/wrapper.ts': `
        export function wrapTool(
          requiredCapabilities: readonly string[],
          spec: { requiredCapabilities: readonly string[] },
        ) {
          return [
            { name: 'w1', requiredCapabilities },
            { name: 'w2', requiredCapabilities: spec.requiredCapabilities },
            {
              name: 'w3',
              /* check-capabilities: dynamic */
              requiredCapabilities: [getDynamicCap()],
            },
          ]
        }
        declare function getDynamicCap(): string
      `,
    })

    const result = auditCapabilities(rootDir)
    const unanalyzable = result.violations.filter((v) => v.rule === CAPABILITY_UNANALYZABLE_CODE)
    expect(unanalyzable).toHaveLength(2)
  })

  it('catches ghost capabilities passed through same-file, cross-file, destructured/spread factories, class fields, computed keys, and post-init assignments (X1-X9)', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/factory.ts': `
        export function makeCrossFileTool(name: string, caps: readonly string[]) {
          return { name, requiredCapabilities: caps }
        }
      `,
      'packages/a/src/index.ts': `
        import { makeCrossFileTool } from './factory.ts'
        function makeLocalTool(name: string, caps: readonly string[]) {
          return { name, requiredCapabilities: caps }
        }
        function makeSpreadTool({ requiredCapabilities }: { requiredCapabilities: readonly string[] }) {
          return { name: 'spread', ...{ requiredCapabilities } }
        }
        const CAP_KEY = 'requiredCapabilities'
        export class GhostClassTool {
          name = 'class-tool'
          requiredCapabilities = ['ghost:class-field']
        }
        export function mount(): unknown[] {
          const postInit: Record<string, unknown> = { name: 'post-init' }
          postInit.requiredCapabilities = ['ghost:post-assign']
          return [
            makeLocalTool('x1', ['ghost:local-factory']),
            makeCrossFileTool('x2', ['ghost:cross-factory']),
            { name: 'x6', [CAP_KEY]: ['ghost:computed-key'] },
            makeSpreadTool({ requiredCapabilities: ['ghost:spread-shorthand'] }),
            postInit,
          ]
        }
      `,
    })

    const result = auditCapabilities(rootDir)
    const missingMessages = result.violations
      .filter((v) => v.rule === CAPABILITY_RULE_CODE)
      .map((v) => v.message)
    for (const expectedCap of [
      'ghost:local-factory',
      'ghost:cross-factory',
      'ghost:class-field',
      'ghost:computed-key',
      'ghost:post-assign',
      'ghost:spread-shorthand',
    ]) {
      expect(missingMessages.some((msg) => msg.includes(expectedCap))).toBe(true)
    }
  })

  it('blocks same-file block-shadowed catalogs and self-certifying floating tiered objects (CL5-B/CL5-C)', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/index.ts': `
        const TOOL_CAPS = [{ id: 'real:cap', defaultTier: 'member' }]
        function unusedShadow() {
          const TOOL_CAPS = [{ id: 'ghost:shadow-cap', defaultTier: 'admin' }]
          return TOOL_CAPS
        }
        export function mount(
          perms: { registerCapability(spec: unknown): void },
          agent: { registerTool(spec: unknown): void },
        ): void {
          for (const spec of TOOL_CAPS) perms.registerCapability(spec)
          agent.registerTool({ name: 't1', requiredCapabilities: ['ghost:shadow-cap'] })
          agent.registerTool({
            name: 't2',
            requiredCapabilities: ['ghost:self-certified'],
            defaultTier: 'admin',
          })
          void unusedShadow
        }
      `,
    })

    const result = auditCapabilities(rootDir)
    expect(result.registeredCapabilities).toEqual(['real:cap'])
    const missingMessages = result.violations
      .filter((v) => v.rule === CAPABILITY_RULE_CODE)
      .map((v) => v.message)
    expect(missingMessages.some((msg) => msg.includes('ghost:shadow-cap'))).toBe(true)
    expect(missingMessages.some((msg) => msg.includes('ghost:self-certified'))).toBe(true)
  })

  it('closes R6-N9 bypasses: string-literal forgery, mixed dynamic arrays, getters, reassigned/pushed arrays, and .mjs files', () => {
    const rootDir = makeTempRepo({
      'packages/a/src/index.ts': `
        const REAL_CAPS = [{ id: 'real:ok', defaultTier: 'member' }]
        declare function getDynamicCap(): string
        export class GetterTool {
          get requiredCapabilities(): readonly string[] {
            return ['ghost:getter-cap']
          }
        }
        export function mount(
          perms: { registerCapability(spec: unknown): void },
          agent: { registerTool(spec: unknown): void },
        ): void {
          for (const spec of REAL_CAPS) perms.registerCapability(spec)

          // 1. String literal containing the marker on previous line must NOT excuse requiredCapabilities.
          agent.registerTool({
            description: '/* check-capabilities: dynamic */',
            requiredCapabilities: [getDynamicCap()],
          })

          // 2. Mixed array with dynamic marker must STILL audit static elements.
          agent.registerTool({
            name: 'mixed',
            /* check-capabilities: dynamic */
            requiredCapabilities: ['ghost:mixed-static', getDynamicCap()],
          })

          // 3. Reassigned let + pushed array must audit all written values.
          let caps = ['real:ok']
          caps = ['ghost:reassigned']
          caps.push('ghost:pushed')
          agent.registerTool({ name: 'mutated', requiredCapabilities: caps })
        }
      `,
      'packages/a/src/plain.mjs': `
        export function registerJsTool(agent) {
          agent.registerTool({ name: 'js-tool', requiredCapabilities: ['ghost:from-mjs'] })
        }
      `,
    })

    const result = auditCapabilities(rootDir)
    const missingMessages = result.violations
      .filter((v) => v.rule === CAPABILITY_RULE_CODE)
      .map((v) => v.message)
    const unanalyzable = result.violations.filter((v) => v.rule === CAPABILITY_UNANALYZABLE_CODE)

    expect(unanalyzable).toHaveLength(1)
    for (const expectedCap of [
      'ghost:getter-cap',
      'ghost:mixed-static',
      'ghost:reassigned',
      'ghost:pushed',
      'ghost:from-mjs',
    ]) {
      expect(missingMessages.some((msg) => msg.includes(expectedCap))).toBe(true)
    }
  })
})
