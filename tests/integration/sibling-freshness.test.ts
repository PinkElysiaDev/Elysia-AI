import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Untyped ESM script; narrowed via EnsureBuiltModule below.
import * as ensureBuiltRaw from '../../scripts/ensure-built.mjs'
// @ts-expect-error Untyped ESM script; narrowed via SwitchDepModeModule below.
import * as switchDepModeRaw from '../../scripts/switch-dep-mode.mjs'
// @ts-expect-error Untyped ESM script; narrowed via SyncSiblingRefsModule below.
import * as syncSiblingRefsRaw from '../../scripts/sync-sibling-refs.mjs'

interface EnsureBuiltModule {
  findStalePackages(rootDir?: string): Array<{ readonly name: string; readonly reason: string }>
  writeWorkspaceBuildStamps(rootDir?: string): number
  findStaleSiblingDependencies(rootDir?: string): Array<{
    readonly name: string
    readonly kind: string
    readonly siblingRepoRoot: string
    readonly reason: string
  }>
  ensureWorkspaceBuilt(options?: {
    readonly rootDir?: string
    readonly isForce?: boolean
    readonly env?: NodeJS.ProcessEnv
  }): {
    readonly status: string
    readonly exitCode: number
  }
}

interface SyncSiblingRefsModule {
  readonly EXIT_OK: number
  readonly EXIT_ERROR: number
  readonly EXIT_DRIFT: number
  syncSiblingRefs(options?: {
    readonly rootDir?: string
    readonly source?: 'auto' | 'local' | 'remote'
    readonly write?: boolean
    readonly requireFile?: boolean
    readonly allowUnpushed?: boolean
  }): {
    readonly hasFile: boolean
    readonly driftedCount: number
    readonly wroteFile: boolean
  }
}

interface SwitchDepModeModule {
  readonly EXIT_OK: number
  readonly EXIT_ERROR: number
  readonly EXIT_DRIFT: number
  readonly MODE_LINK: 'link'
  readonly MODE_FILE: 'file'
  readonly MODE_SEMVER: 'semver'
  switchDependencyMode(options: {
    readonly rootDir?: string
    readonly mode: 'link' | 'file' | 'semver'
    readonly semverRange?: string
    readonly dryRun?: boolean
  }): { readonly changedFiles: string[] }
  runSwitchDepModeCli(argv?: readonly string[]): number
}

const {
  ensureWorkspaceBuilt,
  findStalePackages,
  findStaleSiblingDependencies,
  writeWorkspaceBuildStamps,
} = ensureBuiltRaw as unknown as EnsureBuiltModule
const { syncSiblingRefs } = syncSiblingRefsRaw as unknown as SyncSiblingRefsModule
const {
  EXIT_DRIFT,
  EXIT_ERROR,
  EXIT_OK,
  MODE_FILE,
  MODE_LINK,
  MODE_SEMVER,
  runSwitchDepModeCli,
  switchDependencyMode,
} = switchDepModeRaw as unknown as SwitchDepModeModule

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function writeJson(filePath: string, value: unknown, mtimeMs?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs)
    fs.utimesSync(filePath, dt, dt)
  }
}

function writeFile(filePath: string, content: string, mtimeMs?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs)
    fs.utimesSync(filePath, dt, dt)
  }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('switch-dep-mode multi-repo specifier switcher', () => {
  it('supports link, file, and semver modes and distinguishes drift exit code from usage error', () => {
    const ecosystemRoot = makeTempDir('elysia-switch-mode-')
    const pluginsRoot = path.join(ecosystemRoot, 'Elysia-Plugins')

    writeJson(path.join(pluginsRoot, 'package.json'), {
      name: '@elysia-ai/plugins-root',
      private: true,
      devDependencies: {
        '@elysia-ai/kernel': 'file:../Elysia-AI/packages/kernel',
        '@elysia-ai/plugin-tts': 'workspace:*',
      },
    })
    writeJson(path.join(pluginsRoot, 'plugins', 'plugin-tts', 'package.json'), {
      name: '@elysia-ai/plugin-tts',
      dependencies: {
        '@elysia-ai/kernel': 'file:../../../Elysia-AI/packages/kernel',
      },
    })
    writeJson(path.join(pluginsRoot, 'apps', 'starter', 'package.json'), {
      name: '@elysia-ai/starter',
      dependencies: {
        '@elysia-ai/plugin-tts': 'file:../../plugins/plugin-tts',
        '@elysia-ai/cli': 'file:../../../Elysia-AI/apps/cli',
      },
    })

    expect(runSwitchDepModeCli(['--mode=bogus', '--root', pluginsRoot])).toBe(EXIT_ERROR)
    expect(runSwitchDepModeCli(['--mode=link', '--check', '--root', pluginsRoot])).toBe(EXIT_DRIFT)

    const linkResult = switchDependencyMode({ rootDir: pluginsRoot, mode: MODE_LINK })
    expect(linkResult.changedFiles).toHaveLength(3)
    expect(runSwitchDepModeCli(['--mode=link', '--check', '--root', pluginsRoot])).toBe(EXIT_OK)

    const rootManifest = JSON.parse(
      fs.readFileSync(path.join(pluginsRoot, 'package.json'), 'utf8'),
    ) as { devDependencies: Record<string, string> }
    expect(rootManifest.devDependencies['@elysia-ai/kernel']).toBe(
      'link:../Elysia-AI/packages/kernel',
    )
    expect(rootManifest.devDependencies['@elysia-ai/plugin-tts']).toBe('workspace:*')

    const starterManifest = JSON.parse(
      fs.readFileSync(path.join(pluginsRoot, 'apps', 'starter', 'package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> }
    expect(starterManifest.dependencies['@elysia-ai/plugin-tts']).toBe('workspace:*')
    expect(starterManifest.dependencies['@elysia-ai/cli']).toBe('link:../../../Elysia-AI/apps/cli')

    switchDependencyMode({ rootDir: pluginsRoot, mode: MODE_SEMVER, semverRange: '^0.2.0' })
    const semverStarter = JSON.parse(
      fs.readFileSync(path.join(pluginsRoot, 'apps', 'starter', 'package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> }
    expect(semverStarter.dependencies['@elysia-ai/cli']).toBe('^0.2.0')

    switchDependencyMode({ rootDir: pluginsRoot, mode: MODE_FILE })
    expect(runSwitchDepModeCli(['--mode=file', '--check', '--root', pluginsRoot])).toBe(EXIT_OK)
  })
})

describe('ensure-built cross-repo sibling freshness & snapshot integrity guard', () => {
  it('fails closed when sibling dist is older than src and when file: snapshot drifts from sibling dist', () => {
    const ecosystemRoot = makeTempDir('elysia-sibling-fresh-')
    const coreRoot = path.join(ecosystemRoot, 'Elysia-AI')
    const pluginsRoot = path.join(ecosystemRoot, 'Elysia-Plugins')
    const kernelDir = path.join(coreRoot, 'packages', 'kernel')

    writeFile(path.join(coreRoot, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    const olderTime = Date.now() - 10_000
    const newerTime = Date.now()
    writeJson(
      path.join(kernelDir, 'package.json'),
      {
        name: '@elysia-ai/kernel',
        exports: { '.': './dist/index.js' },
        scripts: { build: 'tsdown' },
      },
      olderTime,
    )
    writeFile(path.join(kernelDir, 'src', 'index.ts'), 'export const v = 1\n', olderTime)
    writeFile(path.join(kernelDir, 'dist', 'index.js'), 'export const v = 1;\n', newerTime)
    // Without .elysia-build-stamp.json, sibling dist fails closed (R6-N13).
    expect(findStalePackages(coreRoot)[0]?.reason).toContain('.elysia-build-stamp.json')
    expect(writeWorkspaceBuildStamps(coreRoot)).toBe(1)

    writeFile(path.join(pluginsRoot, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
    writeJson(path.join(pluginsRoot, 'package.json'), {
      name: '@elysia-ai/plugins-root',
      devDependencies: {
        '@elysia-ai/kernel': 'file:../Elysia-AI/packages/kernel',
      },
    })

    // Simulate stale file: snapshot inside node_modules (different bytes than sibling dist)
    const installedKernelDir = path.join(pluginsRoot, 'node_modules', '@elysia-ai', 'kernel')
    writeFile(path.join(installedKernelDir, 'dist', 'index.js'), 'export const v = 0;\n', olderTime)

    const driftIssues = findStaleSiblingDependencies(pluginsRoot)
    expect(driftIssues).toHaveLength(1)
    expect(driftIssues[0]?.kind).toBe('stale-file-snapshot')

    const guardOutcome = ensureWorkspaceBuilt({ rootDir: pluginsRoot, env: {} })
    expect(guardOutcome.status).toBe('sibling-stale')
    expect(guardOutcome.exitCode).toBe(1)

    // Matching file: snapshot passes cleanly
    writeFile(path.join(installedKernelDir, 'dist', 'index.js'), 'export const v = 1;\n', newerTime)
    expect(findStaleSiblingDependencies(pluginsRoot)).toHaveLength(0)

    // Extra stray file inside file: snapshot dist/ is detected as stale-file-snapshot
    writeFile(
      path.join(installedKernelDir, 'dist', 'old-chunk.js'),
      'export const stale = 1;\n',
      newerTime,
    )
    const strayFileIssues = findStaleSiblingDependencies(pluginsRoot)
    expect(strayFileIssues).toHaveLength(1)
    expect(strayFileIssues[0]?.kind).toBe('stale-file-snapshot')
    expect(strayFileIssues[0]?.reason).toContain('old-chunk.js')
    fs.unlinkSync(path.join(installedKernelDir, 'dist', 'old-chunk.js'))

    // Touching sibling src newer than sibling dist triggers stale-sibling-dist fail-closed
    writeFile(path.join(kernelDir, 'src', 'index.ts'), 'export const v = 2\n', newerTime + 5_000)
    const staleDistIssues = findStaleSiblingDependencies(pluginsRoot)
    expect(staleDistIssues).toHaveLength(1)
    expect(staleDistIssues[0]?.kind).toBe('stale-sibling-dist')
  })

  it('detects timestamp-preserving edits and missing non-entry chunks via build stamps and resolves --root subdirs', () => {
    const ecosystemRoot = makeTempDir('elysia-build-stamp-')
    const coreRoot = path.join(ecosystemRoot, 'Elysia-AI')
    const pluginsRoot = path.join(ecosystemRoot, 'Elysia-Plugins')
    const kernelDir = path.join(coreRoot, 'packages', 'kernel')
    const pluginTtsDir = path.join(pluginsRoot, 'plugins', 'plugin-tts')
    const fixedTime = Date.now() - 20_000

    writeFile(path.join(coreRoot, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    writeJson(
      path.join(kernelDir, 'package.json'),
      {
        name: '@elysia-ai/kernel',
        exports: { '.': './dist/index.js' },
        scripts: { build: 'tsdown' },
      },
      fixedTime,
    )
    writeFile(path.join(kernelDir, 'src', 'index.ts'), 'export const v = 1\n', fixedTime)
    writeFile(path.join(kernelDir, 'dist', 'index.js'), 'export const v = 1;\n', fixedTime + 5_000)
    writeFile(
      path.join(kernelDir, 'dist', 'chunk-abc.js'),
      'export const c = 1;\n',
      fixedTime + 5_000,
    )

    expect(writeWorkspaceBuildStamps(coreRoot)).toBe(1)
    expect(findStalePackages(coreRoot)).toHaveLength(0)

    // 1. Timestamp-preserving source edit (exact same mtime!) MUST still be detected via content digest.
    writeFile(path.join(kernelDir, 'src', 'index.ts'), 'export const v = 999\n', fixedTime)
    const afterPreserveEdit = findStalePackages(coreRoot)
    expect(afterPreserveEdit).toHaveLength(1)
    expect(afterPreserveEdit[0]?.reason).toContain('digest')

    // Re-stamp and verify deleting a non-entry chunk in dist/ is detected.
    expect(writeWorkspaceBuildStamps(coreRoot)).toBe(1)
    expect(findStalePackages(coreRoot)).toHaveLength(0)
    fs.unlinkSync(path.join(kernelDir, 'dist', 'chunk-abc.js'))
    const afterChunkDelete = findStalePackages(coreRoot)
    expect(afterChunkDelete).toHaveLength(1)
    expect(afterChunkDelete[0]?.reason).toContain('incomplete or modified')

    // 2. switch-dep-mode with --root pointing to a workspace subdirectory resolves enclosing repo root accurately.
    writeFile(path.join(pluginsRoot, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
    writeJson(path.join(pluginTtsDir, 'package.json'), {
      name: '@elysia-ai/plugin-tts',
      dependencies: {
        '@elysia-ai/kernel': '^0.1.0',
      },
    })
    switchDependencyMode({ rootDir: pluginTtsDir, mode: MODE_LINK })
    const updatedPluginPkg = JSON.parse(
      fs.readFileSync(path.join(pluginTtsDir, 'package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> }
    expect(updatedPluginPkg.dependencies['@elysia-ai/kernel']).toBe(
      'link:../../../Elysia-AI/packages/kernel',
    )

    // 3. sync-sibling-refs returns hasFile: false cleanly by default, fails with requireFile, and rejects unsafe repo names.
    expect(syncSiblingRefs({ rootDir: coreRoot }).hasFile).toBe(false)
    expect(() => syncSiblingRefs({ rootDir: coreRoot, requireFile: true })).toThrow(
      /sibling-refs\.json/,
    )
    writeJson(path.join(coreRoot, 'sibling-refs.json'), { '../escape': 'a'.repeat(40) })
    expect(() => syncSiblingRefs({ rootDir: coreRoot, source: 'local' })).toThrow(
      /Unsafe repository name/,
    )
    fs.unlinkSync(path.join(coreRoot, 'sibling-refs.json'))

    // 4. Editing repo-root tsconfig.base.json invalidates workspace build stamps (R6-N13).
    writeFile(path.join(coreRoot, 'tsconfig.base.json'), '{"compilerOptions":{"strict":true}}\n')
    expect(writeWorkspaceBuildStamps(coreRoot)).toBe(1)
    expect(findStalePackages(coreRoot)).toHaveLength(0)
    writeFile(path.join(coreRoot, 'tsconfig.base.json'), '{"compilerOptions":{"strict":false}}\n')
    expect(findStalePackages(coreRoot)).toHaveLength(1)
  })

  it('passes cleanly when sibling dependency is a live symlink/junction pointing to built sibling', () => {
    const ecosystemRoot = makeTempDir('elysia-sibling-link-')
    const coreRoot = path.join(ecosystemRoot, 'Elysia-AI')
    const pluginsRoot = path.join(ecosystemRoot, 'Elysia-Plugins')
    const kernelDir = path.join(coreRoot, 'packages', 'kernel')

    writeFile(path.join(coreRoot, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    const olderTime = Date.now() - 10_000
    const newerTime = Date.now()
    writeJson(
      path.join(kernelDir, 'package.json'),
      {
        name: '@elysia-ai/kernel',
        exports: { '.': './dist/index.js' },
        scripts: { build: 'tsdown' },
      },
      olderTime,
    )
    writeFile(path.join(kernelDir, 'src', 'index.ts'), 'export const v = 1\n', olderTime)
    writeFile(path.join(kernelDir, 'dist', 'index.js'), 'export const v = 1;\n', newerTime)
    expect(writeWorkspaceBuildStamps(coreRoot)).toBe(1)

    writeJson(path.join(pluginsRoot, 'package.json'), {
      name: '@elysia-ai/plugins-root',
      devDependencies: {
        '@elysia-ai/kernel': 'link:../Elysia-AI/packages/kernel',
      },
    })
    const scopeDir = path.join(pluginsRoot, 'node_modules', '@elysia-ai')
    fs.mkdirSync(scopeDir, { recursive: true })
    fs.symlinkSync(kernelDir, path.join(scopeDir, 'kernel'), 'junction')

    expect(findStaleSiblingDependencies(pluginsRoot)).toHaveLength(0)
  })
})
