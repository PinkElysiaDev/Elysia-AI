import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ContentBlockType,
  SandboxMode,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionContext,
  ToolGuardAction,
  type ToolPreExecuteDecision,
  type ToolRunContext,
} from '@elysia-ai/agent'
import { createRootContext } from '@elysia-ai/kernel'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BackgroundJobManager,
  createApplyPatchTool,
  createAskUserQuestionTool,
  createEditTool,
  createEnterPlanModeTool,
  createExitPlanModeTool,
  createGlobTool,
  createGrepTool,
  createJobKillTool,
  createJobListTool,
  createJobOutputTool,
  createReadTool,
  createShellTool,
  createTodoWriteTool,
  createWriteTool,
  FS_NOT_OBSERVED_ERROR_CODE,
  FS_STALE_VERSION_ERROR_CODE,
  HARNESS_FS_READ_CAPABILITY,
  HARNESS_FS_WRITE_CAPABILITY,
  HARNESS_INTERACTION_CAPABILITY,
  HARNESS_SHELL_EXEC_CAPABILITY,
  HARNESS_WEB_SEARCH_CAPABILITY,
  HarnessPathGuard,
  HarnessPluginConfigSchema,
  harnessPlugin,
  matchDangerousCommand,
  parseDuckDuckGoLiteHtml,
  resolveHostShell,
  SessionFileStateStore,
  SessionTodoStore,
} from '../src/index.ts'

function createMockRunContext(sessionId = 'sess-1'): ToolRunContext {
  const controller = new AbortController()
  return {
    sessionId,
    turnId: 'turn-1',
    stepId: 'step-1',
    toolCallId: 'call-1',
    principal: { userId: 'u-1', role: 'admin' },
    signal: controller.signal,
    sandboxMode: SandboxMode.OFF,
    escalated: false,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  }
}

function getFirstText(
  content: readonly { readonly type: string; readonly text?: string }[],
): string {
  const first = content[0]
  return first !== undefined && first.type === 'text' ? (first.text ?? '') : ''
}

describe('@elysia-ai/plugin-harness', () => {
  let tmpRoot: string
  let outsideRoot: string
  let pathGuard: HarnessPathGuard
  let fileState: SessionFileStateStore
  let jobManager: BackgroundJobManager

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-harness-ws-'))
    outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-harness-out-'))
    const defaults = HarnessPluginConfigSchema.parse({})
    pathGuard = new HarnessPathGuard({
      workspaceRoots: [tmpRoot],
      fallbackRoot: tmpRoot,
      deniedPaths: defaults.deniedPaths,
      allowOutsideWorkspaceWithApproval: defaults.allowOutsideWorkspaceWithApproval,
    })
    fileState = new SessionFileStateStore(pathGuard.getPrimaryRoot())
    jobManager = new BackgroundJobManager()
  })

  afterEach(async () => {
    jobManager.dispose()
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
    await fs.rm(outsideRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })

  describe('read tool', () => {
    it('formats line numbers, deduplicates unchanged reads, and supports forceRefresh', async () => {
      const target = path.join(tmpRoot, 'notes.txt')
      await fs.writeFile(target, 'alpha\nbeta\ngamma\n', 'utf8')
      const readTool = createReadTool({ pathGuard, fileState })
      const ctx = createMockRunContext()

      const first = await readTool.execute({ filePath: 'notes.txt' }, ctx)
      expect(first.ok).toBe(true)
      expect(getFirstText(first.content)).toContain('     1\talpha')
      expect(getFirstText(first.content)).toContain('     2\tbeta')

      const second = await readTool.execute({ filePath: 'notes.txt' }, ctx)
      expect(second.ok).toBe(true)
      expect(getFirstText(second.content)).toContain('File unchanged since last read')
      expect(second.metadata?.kind).toBe('file_read_unchanged')

      const refreshed = await readTool.execute({ filePath: 'notes.txt', forceRefresh: true }, ctx)
      expect(refreshed.ok).toBe(true)
      expect(getFirstText(refreshed.content)).toContain('     1\talpha')
    })

    it('returns IMAGE block for PNG files and PDF FILE block', async () => {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      await fs.writeFile(path.join(tmpRoot, 'icon.png'), pngBytes)
      await fs.writeFile(path.join(tmpRoot, 'doc.pdf'), Buffer.from('%PDF-1.4\n'))
      const readTool = createReadTool({ pathGuard, fileState })
      const ctx = createMockRunContext()

      const imgRes = await readTool.execute({ filePath: 'icon.png' }, ctx)
      expect(imgRes.ok).toBe(true)
      const imgBlock = imgRes.content[0]
      expect(imgBlock?.type).toBe(ContentBlockType.IMAGE)
      if (imgBlock?.type === ContentBlockType.IMAGE) {
        expect(imgBlock.mimeType).toBe('image/png')
        expect(imgBlock.dataBase64).toBe(pngBytes.toString('base64'))
      }

      const pdfRes = await readTool.execute({ filePath: 'doc.pdf' }, ctx)
      expect(pdfRes.ok).toBe(true)
      const pdfBlock = pdfRes.content[0]
      expect(pdfBlock?.type).toBe(ContentBlockType.FILE)
      if (pdfBlock?.type === ContentBlockType.FILE) {
        expect(pdfBlock.mimeType).toBe('application/pdf')
        expect(pdfBlock.name).toBe('doc.pdf')
      }
    })

    it('suggests closest sibling filenames on ENOENT and lists directory on EISDIR', async () => {
      await fs.writeFile(path.join(tmpRoot, 'config.json'), '{}', 'utf8')
      await fs.writeFile(path.join(tmpRoot, 'tsconfig.json'), '{}', 'utf8')
      const readTool = createReadTool({ pathGuard, fileState })
      const ctx = createMockRunContext()

      const missing = await readTool.execute({ filePath: 'confg.json' }, ctx)
      expect(missing.ok).toBe(false)
      expect(getFirstText(missing.content)).toContain('config.json')

      const dirRes = await readTool.execute({ filePath: tmpRoot }, ctx)
      expect(dirRes.ok).toBe(true)
      expect(dirRes.metadata?.kind).toBe('directory_listing')
      expect(getFirstText(dirRes.content)).toContain('config.json')
    })
  })

  describe('write tool', () => {
    it('blocks unread overwrites, stale external changes, and denied secrets.json', async () => {
      const secretsDir = path.join(tmpRoot, 'data')
      await fs.mkdir(secretsDir, { recursive: true })
      await fs.writeFile(path.join(secretsDir, 'secrets.json'), '{"key":"secret"}', 'utf8')
      const target = path.join(tmpRoot, 'app.txt')
      await fs.writeFile(target, 'line1\r\nline2\r\n', 'utf8')

      const readTool = createReadTool({ pathGuard, fileState })
      const writeTool = createWriteTool({ pathGuard, fileState, enforceReadBeforeWrite: true })
      const ctx = createMockRunContext()

      const denied = await writeTool.execute({ filePath: 'data/secrets.json', content: '{}' }, ctx)
      expect(denied.ok).toBe(false)
      expect(denied.errorCode).toBe(ToolErrorCode.GUARD_DENIED)

      const unread = await writeTool.execute({ filePath: 'app.txt', content: 'overwrite' }, ctx)
      expect(unread.ok).toBe(false)
      expect(unread.errorCode).toBe(FS_NOT_OBSERVED_ERROR_CODE)

      expect((await readTool.execute({ filePath: 'app.txt' }, ctx)).ok).toBe(true)

      // Mutate externally on disk with different size + bump mtime.
      await fs.writeFile(target, 'line1\r\nline2\r\nexternal-change\r\n', 'utf8')
      const stale = await writeTool.execute({ filePath: 'app.txt', content: 'new' }, ctx)
      expect(stale.ok).toBe(false)
      expect(stale.errorCode).toBe(FS_STALE_VERSION_ERROR_CODE)

      // Reload and write atomically while preserving CRLF line endings.
      expect((await readTool.execute({ filePath: 'app.txt', forceRefresh: true }, ctx)).ok).toBe(
        true,
      )
      const okWrite = await writeTool.execute(
        { filePath: 'app.txt', content: 'updated1\nupdated2\n' },
        ctx,
      )
      expect(okWrite.ok).toBe(true)
      expect(okWrite.metadata?.kind).toBe('file_mutation')
      expect(okWrite.metadata?.operation).toBe('write')
      expect(String(okWrite.metadata?.diff ?? '')).toContain('-external-change')
      expect(await fs.readFile(target, 'utf8')).toBe('updated1\r\nupdated2\r\n')
    })
  })

  describe('edit tool', () => {
    it('supports exact and indentation-flexible matching with unified diff metadata', async () => {
      const target = path.join(tmpRoot, 'sample.ts')
      await fs.writeFile(
        target,
        'export function greet() {\n    const msg = "hello"\n    return msg\n}\n',
        'utf8',
      )
      const readTool = createReadTool({ pathGuard, fileState })
      const editTool = createEditTool({ pathGuard, fileState, enforceReadBeforeWrite: true })
      const ctx = createMockRunContext()

      await readTool.execute({ filePath: 'sample.ts' }, ctx)

      // Indentation-flexible match (0 spaces in oldString vs 4 spaces in file).
      const flex = await editTool.execute(
        {
          filePath: 'sample.ts',
          oldString: 'const msg = "hello"\nreturn msg',
          newString: 'const msg = "hi"\nreturn msg.toUpperCase()',
        },
        ctx,
      )
      expect(flex.ok).toBe(true)
      expect(flex.metadata?.matchStrategy).toBe('indentation_flexible')
      expect(await fs.readFile(target, 'utf8')).toBe(
        'export function greet() {\n    const msg = "hi"\n    return msg.toUpperCase()\n}\n',
      )

      // Exact match follow-up (read-before-edit satisfied by previous edit's observation).
      const exact = await editTool.execute(
        {
          filePath: 'sample.ts',
          oldString: 'greet()',
          newString: 'sayHello()',
        },
        ctx,
      )
      expect(exact.ok).toBe(true)
      expect(exact.metadata?.matchStrategy).toBe('exact')
      expect(String(exact.metadata?.diff ?? '')).toContain('+export function sayHello() {')
    })
  })

  describe('apply_patch tool', () => {
    it('applies transactional Add/Update/Delete and rolls back pre-flight failures cleanly', async () => {
      await fs.writeFile(path.join(tmpRoot, 'update.txt'), 'one\ntwo\nthree\n', 'utf8')
      await fs.writeFile(path.join(tmpRoot, 'remove.txt'), 'bye\n', 'utf8')
      const readTool = createReadTool({ pathGuard, fileState })
      const patchTool = createApplyPatchTool({
        pathGuard,
        fileState,
        enforceReadBeforeWrite: true,
      })
      const ctx = createMockRunContext()

      await readTool.execute({ filePath: 'update.txt' }, ctx)
      await readTool.execute({ filePath: 'remove.txt' }, ctx)

      // Bad patch: second hunk fails, so Add File must NOT be created.
      const failingPatch = [
        '*** Begin Patch',
        '*** Add File: should-not-exist.txt',
        '+nope',
        '*** Update File: update.txt',
        '@@',
        ' non_existent_context',
        '-two',
        '+TWO',
        '*** End Patch',
      ].join('\n')
      const failed = await patchTool.execute({ patch: failingPatch }, ctx)
      expect(failed.ok).toBe(false)
      await expect(fs.access(path.join(tmpRoot, 'should-not-exist.txt'))).rejects.toThrow()

      // Valid patch: adds, updates, and deletes atomically.
      const validPatch = [
        '*** Begin Patch',
        '*** Add File: added.txt',
        '+hello patch',
        '*** Update File: update.txt',
        '@@',
        ' one',
        '-two',
        '+TWO',
        ' three',
        '*** Delete File: remove.txt',
        '*** End Patch',
      ].join('\n')
      const applied = await patchTool.execute({ patch: validPatch }, ctx)
      expect(applied.ok).toBe(true)
      expect(applied.metadata?.kind).toBe('patch_mutation')
      expect(await fs.readFile(path.join(tmpRoot, 'added.txt'), 'utf8')).toBe('hello patch\n')
      expect(await fs.readFile(path.join(tmpRoot, 'update.txt'), 'utf8')).toBe('one\nTWO\nthree\n')
      await expect(fs.access(path.join(tmpRoot, 'remove.txt'))).rejects.toThrow()
    })
  })

  describe('glob and grep tools', () => {
    it('discovers matching files while skipping node_modules and binary files', async () => {
      await fs.mkdir(path.join(tmpRoot, 'src'), { recursive: true })
      await fs.mkdir(path.join(tmpRoot, 'node_modules', 'pkg'), { recursive: true })
      await fs.writeFile(
        path.join(tmpRoot, 'src', 'a.ts'),
        'export const MAGIC_TOKEN = 42\n',
        'utf8',
      )
      await fs.writeFile(
        path.join(tmpRoot, 'src', 'bin.dat'),
        Buffer.from([0x4d, 0x00, 0x41, 0x47]),
      )
      await fs.writeFile(
        path.join(tmpRoot, 'node_modules', 'pkg', 'index.ts'),
        'MAGIC_TOKEN inside node_modules\n',
        'utf8',
      )

      const globTool = createGlobTool({ pathGuard, fileState })
      const grepTool = createGrepTool({ pathGuard, fileState })
      const ctx = createMockRunContext()

      const globRes = await globTool.execute({ pattern: '**/*.ts' }, ctx)
      expect(globRes.ok).toBe(true)
      expect(getFirstText(globRes.content)).toBe('src/a.ts')

      const grepContent = await grepTool.execute({ pattern: 'MAGIC_TOKEN' }, ctx)
      expect(grepContent.ok).toBe(true)
      expect(getFirstText(grepContent.content)).toContain(
        'src/a.ts:1: export const MAGIC_TOKEN = 42',
      )
      expect(getFirstText(grepContent.content)).not.toContain('node_modules')
      expect(getFirstText(grepContent.content)).not.toContain('bin.dat')

      const grepFiles = await grepTool.execute(
        { pattern: 'magic_token', isCaseInsensitive: true, outputMode: 'files_with_matches' },
        ctx,
      )
      expect(grepFiles.ok).toBe(true)
      expect(getFirstText(grepFiles.content)).toBe('src/a.ts')
    })
  })

  describe('shell, dangerous-command guard, and background jobs', () => {
    it('detects dangerous commands across POSIX, PowerShell, and git', () => {
      expect(matchDangerousCommand('rm -rf ./build')).not.toBeNull()
      expect(matchDangerousCommand('Remove-Item -Recurse -Force dist')).not.toBeNull()
      expect(matchDangerousCommand('git reset --hard HEAD~1')).not.toBeNull()
      expect(matchDangerousCommand('git push --force origin main')).not.toBeNull()
      expect(matchDangerousCommand('echo hello world')).toBeNull()
    })

    it('persists session cwd across commands and manages background jobs', async () => {
      const subDir = path.join(tmpRoot, 'sub')
      await fs.mkdir(subDir, { recursive: true })
      const shell = resolveHostShell('auto')
      const shellTool = createShellTool({
        shell,
        config: {
          enabled: true,
          preferredWindowsShell: 'auto',
          defaultTimeoutMs: 10_000,
          promoteOnTimeout: true,
        },
        pathGuard,
        fileState,
        jobManager,
      })
      const jobList = createJobListTool(jobManager)
      const jobOutput = createJobOutputTool(jobManager)
      const jobKill = createJobKillTool(jobManager)
      const ctx = createMockRunContext('shell-sess')

      const cdCmd = shell.isPowerShell ? 'Set-Location sub' : 'cd sub'
      const first = await shellTool.execute({ command: cdCmd }, ctx)
      expect(first.ok).toBe(true)
      expect(path.resolve(fileState.getCwd('shell-sess')).toLowerCase()).toBe(
        path.resolve(subDir).toLowerCase(),
      )

      const pwdCmd = shell.isPowerShell ? '(Get-Location).Path' : 'pwd'
      const second = await shellTool.execute({ command: pwdCmd }, ctx)
      expect(second.ok).toBe(true)
      expect(getFirstText(second.content).toLowerCase()).toContain('sub')

      const bgCmd = shell.isPowerShell
        ? 'Write-Output "bg-start"; Start-Sleep -Seconds 30'
        : 'echo bg-start; sleep 30'
      const started = await shellTool.execute({ command: bgCmd, runInBackground: true }, ctx)
      expect(started.ok).toBe(true)
      const jobId = String(started.metadata?.jobId ?? '')
      expect(jobId.startsWith('job_')).toBe(true)

      const listRes = await jobList.execute({}, ctx)
      expect(getFirstText(listRes.content)).toContain(jobId)

      await new Promise((resolve) => setTimeout(resolve, 600))
      const outRes = await jobOutput.execute({ jobId }, ctx)
      expect(outRes.ok).toBe(true)
      expect(getFirstText(outRes.content)).toContain('bg-start')

      const killRes = await jobKill.execute({ jobId }, ctx)
      expect(killRes.ok).toBe(true)
      expect(killRes.metadata?.killed).toBe(true)
    })
  })

  describe('interaction & web_search helpers', () => {
    it('supports todo_write, enter_plan_mode, exit_plan_mode, and ask_user_question', async () => {
      const todoStore = new SessionTodoStore()
      const todoTool = createTodoWriteTool(todoStore)
      const enterPlan = createEnterPlanModeTool()
      const exitPlan = createExitPlanModeTool()
      const askTool = createAskUserQuestionTool()
      const ctx = createMockRunContext('interact-sess')

      const todoRes = await todoTool.execute(
        {
          todos: [
            { id: '1', content: 'Inspect files', status: 'completed' },
            { id: '2', content: 'Implement fix', status: 'in_progress', priority: 'high' },
          ],
        },
        ctx,
      )
      expect(todoRes.ok).toBe(true)
      expect(todoStore.getTodos('interact-sess')).toHaveLength(2)
      expect(todoRes.metadata?.kind).toBe('todo_list')

      const enterRes = await enterPlan.execute({ reason: 'Need design review' }, ctx)
      expect(enterRes.metadata?.targetMode).toBe('plan')

      expect(exitPlan.stopTurnOnSuccess).toBe(true)
      const exitRes = await exitPlan.execute(
        { title: 'Refactor', summary: 'Split helpers', steps: ['Extract helper', 'Run tests'] },
        ctx,
      )
      expect(exitRes.ok).toBe(true)
      expect(exitRes.metadata?.kind).toBe('plan_transition')
      expect(getFirstText(exitRes.content)).toContain('## Refactor')

      expect(askTool.stopTurnOnSuccess).toBe(true)
      const askRes = await askTool.execute(
        {
          questions: [{ id: 'q1', question: 'Which shell?', options: ['pwsh', 'bash'] }],
        },
        ctx,
      )
      expect(askRes.ok).toBe(true)
      expect(askRes.metadata?.kind).toBe('ask_user_question')
    })

    it('parses DuckDuckGo Lite HTML results', () => {
      const html = `
        <table>
          <tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Example &amp; Docs</a></td></tr>
          <tr><td class="result-snippet">Fast &lt;reliable&gt; documentation.</td></tr>
        </table>
      `
      const hits = parseDuckDuckGoLiteHtml(html, 5)
      expect(hits).toEqual([
        {
          title: 'Example & Docs',
          url: 'https://example.com/docs',
          snippet: 'Fast <reliable> documentation.',
        },
      ])
    })
  })

  describe('harnessPlugin integration', () => {
    it('registers capabilities, HARNESS tools with guidance, and monotonic pre-execute guards', async () => {
      const ctx = createRootContext()
      const registeredTools = new Map<string, ToolEntry>()
      const registeredCapabilities = new Set<string>()

      ctx.provide('agent', {
        registerTool<TInput, TResolved = TInput>(entry: ToolEntry<TInput, TResolved>) {
          registeredTools.set(entry.name, entry as ToolEntry)
          return () => {
            registeredTools.delete(entry.name)
          }
        },
      })
      ctx.provide('permissions', {
        registerCapability(spec: { readonly id: string }) {
          registeredCapabilities.add(spec.id)
          return () => {
            registeredCapabilities.delete(spec.id)
          }
        },
      })

      const config = HarnessPluginConfigSchema.parse({ workspaceRoots: [tmpRoot] })
      const fiber = await ctx.plugin(harnessPlugin, config)

      expect(registeredCapabilities).toEqual(
        new Set([
          HARNESS_FS_READ_CAPABILITY,
          HARNESS_FS_WRITE_CAPABILITY,
          HARNESS_SHELL_EXEC_CAPABILITY,
          HARNESS_INTERACTION_CAPABILITY,
          HARNESS_WEB_SEARCH_CAPABILITY,
        ]),
      )
      for (const tool of registeredTools.values()) {
        expect(tool.category).toBe(ToolCategory.HARNESS)
        expect(tool.guidance?.trim().length).toBeGreaterThan(0)
      }

      const preExecuteListeners = ctx.waterfall as unknown
      expect(preExecuteListeners).toBeDefined()

      const runGuard = async (toolName: string, resolvedInput: Record<string, unknown>) => {
        const entry = registeredTools.get(toolName)
        if (entry === undefined) throw new Error(`Missing tool: ${toolName}`)
        return ctx.waterfall(
          'tools/pre-execute',
          {
            sessionId: 'guard-sess',
            turnId: 't1',
            stepId: 's1',
            toolCallId: 'c1',
            toolName,
            entry,
            principal: { userId: 'u1', role: 'admin' },
            resolvedInput,
            normalizedArgsJson: JSON.stringify(resolvedInput),
            signal: new AbortController().signal,
            sandboxMode: SandboxMode.OFF,
            isEscalated: false,
            timeoutMs: 10_000,
          } as ToolExecutionContext,
          async (): Promise<ToolPreExecuteDecision> => ({ action: ToolGuardAction.ALLOW }),
        )
      }

      const secretCheck = await runGuard('read', { filePath: path.join(tmpRoot, '.env') })
      expect(secretCheck.action).toBe(ToolGuardAction.DENY)
      expect(secretCheck.errorCode).toBe(ToolErrorCode.GUARD_DENIED)

      const outsideCheck = await runGuard('read', { filePath: path.join(outsideRoot, 'a.txt') })
      expect(outsideCheck.action).toBe(ToolGuardAction.REQUIRE_APPROVAL)

      const shellToolName = registeredTools.has('pwsh') ? 'pwsh' : 'bash'
      const dangerCheck = await runGuard(shellToolName, { command: 'rm -rf /tmp/foo' })
      expect(dangerCheck.action).toBe(ToolGuardAction.REQUIRE_APPROVAL)

      await fiber.dispose()
    })
  })
})
