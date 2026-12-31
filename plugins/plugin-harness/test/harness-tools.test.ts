import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ContentBlockType,
  SandboxMode,
  ToolApprovalMode,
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

const WORKSPACE_TEMP_PREFIX = 'elysia-harness-ws-'
const OUTSIDE_TEMP_PREFIX = 'elysia-harness-out-'
const RM_MAX_RETRIES = 15
const RM_RETRY_DELAY_MS = 100
const RM_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: RM_MAX_RETRIES,
  retryDelay: RM_RETRY_DELAY_MS,
} as const
const TEST_TIMEOUT_MS = 10_000
const BACKGROUND_OUTPUT_WAIT_MS = 600
const MAX_SEARCH_HITS = 5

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
  let workspaceRoot: string
  let outsideRoot: string
  let pathGuard: HarnessPathGuard
  let fileState: SessionFileStateStore
  let jobManager: BackgroundJobManager

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), WORKSPACE_TEMP_PREFIX))
    outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), OUTSIDE_TEMP_PREFIX))
    const defaults = HarnessPluginConfigSchema.parse({})
    pathGuard = new HarnessPathGuard({
      workspaceRoots: [workspaceRoot],
      fallbackRoot: workspaceRoot,
      deniedPaths: defaults.deniedPaths,
      allowOutsideWorkspaceWithApproval: defaults.allowOutsideWorkspaceWithApproval,
    })
    fileState = new SessionFileStateStore(pathGuard.getPrimaryRoot())
    jobManager = new BackgroundJobManager()
  })

  afterEach(async () => {
    jobManager.dispose()
    await fs.rm(workspaceRoot, RM_OPTIONS)
    await fs.rm(outsideRoot, RM_OPTIONS)
  })

  describe('read tool', () => {
    it('formats line numbers, deduplicates unchanged reads, and supports forceRefresh', async () => {
      const target = path.join(workspaceRoot, 'notes.txt')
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
      await fs.writeFile(path.join(workspaceRoot, 'icon.png'), pngBytes)
      await fs.writeFile(path.join(workspaceRoot, 'doc.pdf'), Buffer.from('%PDF-1.4\n'))
      const readTool = createReadTool({ pathGuard, fileState })
      const ctx = createMockRunContext()

      const imageResult = await readTool.execute({ filePath: 'icon.png' }, ctx)
      expect(imageResult.ok).toBe(true)
      const imageBlock = imageResult.content[0]
      expect(imageBlock?.type).toBe(ContentBlockType.IMAGE)
      if (imageBlock?.type === ContentBlockType.IMAGE) {
        expect(imageBlock.mimeType).toBe('image/png')
        expect(imageBlock.dataBase64).toBe(pngBytes.toString('base64'))
      }

      const pdfResult = await readTool.execute({ filePath: 'doc.pdf' }, ctx)
      expect(pdfResult.ok).toBe(true)
      const pdfBlock = pdfResult.content[0]
      expect(pdfBlock?.type).toBe(ContentBlockType.FILE)
      if (pdfBlock?.type === ContentBlockType.FILE) {
        expect(pdfBlock.mimeType).toBe('application/pdf')
        expect(pdfBlock.name).toBe('doc.pdf')
      }
    })

    it('suggests closest sibling filenames on ENOENT and lists directory on EISDIR', async () => {
      await fs.writeFile(path.join(workspaceRoot, 'config.json'), '{}', 'utf8')
      await fs.writeFile(path.join(workspaceRoot, 'tsconfig.json'), '{}', 'utf8')
      const readTool = createReadTool({ pathGuard, fileState })
      const ctx = createMockRunContext()

      const missing = await readTool.execute({ filePath: 'confg.json' }, ctx)
      expect(missing.ok).toBe(false)
      expect(getFirstText(missing.content)).toContain('config.json')

      const directoryResult = await readTool.execute({ filePath: workspaceRoot }, ctx)
      expect(directoryResult.ok).toBe(true)
      expect(directoryResult.metadata?.kind).toBe('directory_listing')
      expect(getFirstText(directoryResult.content)).toContain('config.json')
    })
  })

  describe('write tool', () => {
    it('blocks unread overwrites, stale external changes, and denied secrets.json', async () => {
      const secretsDir = path.join(workspaceRoot, 'data')
      await fs.mkdir(secretsDir, { recursive: true })
      await fs.writeFile(path.join(secretsDir, 'secrets.json'), '{"key":"secret"}', 'utf8')
      const target = path.join(workspaceRoot, 'app.txt')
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
      const target = path.join(workspaceRoot, 'sample.ts')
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
      await fs.writeFile(path.join(workspaceRoot, 'update.txt'), 'one\ntwo\nthree\n', 'utf8')
      await fs.writeFile(path.join(workspaceRoot, 'remove.txt'), 'bye\n', 'utf8')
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
      await expect(fs.access(path.join(workspaceRoot, 'should-not-exist.txt'))).rejects.toThrow()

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
      expect(await fs.readFile(path.join(workspaceRoot, 'added.txt'), 'utf8')).toBe('hello patch\n')
      expect(await fs.readFile(path.join(workspaceRoot, 'update.txt'), 'utf8')).toBe(
        'one\nTWO\nthree\n',
      )
      await expect(fs.access(path.join(workspaceRoot, 'remove.txt'))).rejects.toThrow()
    })
  })

  describe('glob and grep tools', () => {
    it('discovers matching files while skipping node_modules and binary files', async () => {
      await fs.mkdir(path.join(workspaceRoot, 'src'), { recursive: true })
      await fs.mkdir(path.join(workspaceRoot, 'node_modules', 'pkg'), { recursive: true })
      await fs.writeFile(
        path.join(workspaceRoot, 'src', 'a.ts'),
        'export const MAGIC_TOKEN = 42\n',
        'utf8',
      )
      await fs.writeFile(
        path.join(workspaceRoot, 'src', 'bin.dat'),
        Buffer.from([0x4d, 0x00, 0x41, 0x47]),
      )
      await fs.writeFile(
        path.join(workspaceRoot, 'node_modules', 'pkg', 'index.ts'),
        'MAGIC_TOKEN inside node_modules\n',
        'utf8',
      )

      const globTool = createGlobTool({ pathGuard, fileState })
      const grepTool = createGrepTool({ pathGuard, fileState })
      const ctx = createMockRunContext()

      const globResult = await globTool.execute({ pattern: '**/*.ts' }, ctx)
      expect(globResult.ok).toBe(true)
      expect(getFirstText(globResult.content)).toBe('src/a.ts')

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
      const subDir = path.join(workspaceRoot, 'sub')
      await fs.mkdir(subDir, { recursive: true })
      const shell = resolveHostShell('auto')
      const shellTool = createShellTool({
        shell,
        config: {
          enabled: true,
          preferredWindowsShell: 'auto',
          defaultTimeoutMs: TEST_TIMEOUT_MS,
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

      const cdCommand = shell.isPowerShell ? 'Set-Location sub' : 'cd sub'
      const first = await shellTool.execute({ command: cdCommand }, ctx)
      expect(first.ok).toBe(true)
      expect(path.resolve(fileState.getCwd('shell-sess')).toLowerCase()).toBe(
        path.resolve(subDir).toLowerCase(),
      )

      const pwdCommand = shell.isPowerShell ? '(Get-Location).Path' : 'pwd'
      const second = await shellTool.execute({ command: pwdCommand }, ctx)
      expect(second.ok).toBe(true)
      expect(getFirstText(second.content).toLowerCase()).toContain('sub')

      const backgroundCommand = shell.isPowerShell
        ? 'Write-Output "bg-start"; Start-Sleep -Seconds 30'
        : 'echo bg-start; sleep 30'
      const started = await shellTool.execute(
        { command: backgroundCommand, runInBackground: true },
        ctx,
      )
      expect(started.ok).toBe(true)
      const jobId = String(started.metadata?.jobId ?? '')
      expect(jobId.startsWith('job_')).toBe(true)

      const listResult = await jobList.execute({}, ctx)
      expect(getFirstText(listResult.content)).toContain(jobId)

      await new Promise((resolve) => setTimeout(resolve, BACKGROUND_OUTPUT_WAIT_MS))
      const outputResult = await jobOutput.execute({ jobId }, ctx)
      expect(outputResult.ok).toBe(true)
      expect(getFirstText(outputResult.content)).toContain('bg-start')

      const killResult = await jobKill.execute({ jobId }, ctx)
      expect(killResult.ok).toBe(true)
      expect(killResult.metadata?.killed).toBe(true)
    })
  })

  describe('interaction & web_search helpers', () => {
    it('supports todo_write and ask_user_question', async () => {
      const todoStore = new SessionTodoStore()
      const todoTool = createTodoWriteTool(todoStore)
      const askTool = createAskUserQuestionTool()
      const ctx = createMockRunContext('interact-sess')

      const todoResult = await todoTool.execute(
        {
          todos: [
            { id: '1', content: 'Inspect files', status: 'completed' },
            { id: '2', content: 'Implement fix', status: 'in_progress', priority: 'high' },
          ],
        },
        ctx,
      )
      expect(todoResult.ok).toBe(true)
      expect(todoStore.getTodos('interact-sess')).toHaveLength(2)
      expect(todoResult.metadata?.kind).toBe('todo_list')

      expect(askTool.stopTurnOnSuccess).toBe(true)
      const askResult = await askTool.execute(
        {
          questions: [{ id: 'q1', question: 'Which shell?', options: ['pwsh', 'bash'] }],
        },
        ctx,
      )
      expect(askResult.ok).toBe(true)
      expect(askResult.metadata?.kind).toBe('ask_user_question')
    })

    it('parses DuckDuckGo Lite HTML results', () => {
      const html = `
        <table>
          <tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Example &amp; Docs</a></td></tr>
          <tr><td class="result-snippet">Fast &lt;reliable&gt; documentation.</td></tr>
        </table>
      `
      const hits = parseDuckDuckGoLiteHtml(html, MAX_SEARCH_HITS)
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

      const config = HarnessPluginConfigSchema.parse({ workspaceRoots: [workspaceRoot] })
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

      const runGuard = async (
        toolName: string,
        resolvedInput: Record<string, unknown>,
        options?: {
          readonly approvalMode?: ToolApprovalMode
          readonly workingDirectory?: string
        },
      ) => {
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
            timeoutMs: TEST_TIMEOUT_MS,
            ...(options?.approvalMode !== undefined ? { approvalMode: options.approvalMode } : {}),
            ...(options?.workingDirectory !== undefined
              ? { workingDirectory: options.workingDirectory }
              : {}),
          } as ToolExecutionContext,
          async (): Promise<ToolPreExecuteDecision> => ({ action: ToolGuardAction.ALLOW }),
        )
      }

      // deniedPaths are ALWAYS hard-denied even under full-control.
      const secretCheck = await runGuard('read', { filePath: path.join(workspaceRoot, '.env') })
      expect(secretCheck.action).toBe(ToolGuardAction.DENY)
      expect(secretCheck.errorCode).toBe(ToolErrorCode.GUARD_DENIED)

      const secretFullControlCheck = await runGuard(
        'read',
        { filePath: path.join(workspaceRoot, 'data', 'secrets.json') },
        { approvalMode: ToolApprovalMode.FULL_CONTROL },
      )
      expect(secretFullControlCheck.action).toBe(ToolGuardAction.DENY)
      expect(secretFullControlCheck.errorCode).toBe(ToolErrorCode.GUARD_DENIED)

      // Outside-workspace read is allowed under auto-approve; outside-workspace write requires approval
      // under auto-approve and is allowed without approval under full-control.
      const outsideReadAuto = await runGuard(
        'read',
        { filePath: path.join(outsideRoot, 'a.txt') },
        { approvalMode: ToolApprovalMode.AUTO_APPROVE },
      )
      expect(outsideReadAuto.action).toBe(ToolGuardAction.ALLOW)

      const outsideWriteAuto = await runGuard(
        'write',
        { filePath: path.join(outsideRoot, 'a.txt'), content: 'hello' },
        { approvalMode: ToolApprovalMode.AUTO_APPROVE },
      )
      expect(outsideWriteAuto.action).toBe(ToolGuardAction.REQUIRE_APPROVAL)

      const outsideWriteFullControl = await runGuard(
        'write',
        { filePath: path.join(outsideRoot, 'a.txt'), content: 'hello' },
        { approvalMode: ToolApprovalMode.FULL_CONTROL },
      )
      expect(outsideWriteFullControl.action).toBe(ToolGuardAction.ALLOW)

      // Session workingDirectory scopes relative paths and authorizes writes inside that directory.
      const scopedOutsideWrite = await runGuard(
        'write',
        { filePath: 'scoped.txt', content: 'ok' },
        {
          approvalMode: ToolApprovalMode.AUTO_APPROVE,
          workingDirectory: outsideRoot,
        },
      )
      expect(scopedOutsideWrite.action).toBe(ToolGuardAction.ALLOW)

      const scopedReadInspect = await pathGuard.inspectPath('scoped.txt', outsideRoot, outsideRoot)
      expect(scopedReadInspect.isOutsideWorkspace).toBe(false)

      const readTool = registeredTools.get('read')
      if (readTool === undefined) throw new Error('Missing registered read tool')
      await fs.writeFile(path.join(outsideRoot, 'scoped-read.txt'), 'from-workdir\n', 'utf8')
      const scopedReadResult = await readTool.execute(
        { filePath: 'scoped-read.txt' },
        { ...createMockRunContext('scoped-sess'), workingDirectory: outsideRoot },
      )
      expect(scopedReadResult.ok).toBe(true)
      expect(getFirstText(scopedReadResult.content)).toContain('from-workdir')

      const shellToolName = registeredTools.has('pwsh') ? 'pwsh' : 'bash'
      const dangerCheck = await runGuard(shellToolName, { command: 'rm -rf /tmp/foo' })
      expect(dangerCheck.action).toBe(ToolGuardAction.REQUIRE_APPROVAL)

      const dangerFullControl = await runGuard(
        shellToolName,
        { command: 'rm -rf /tmp/foo' },
        { approvalMode: ToolApprovalMode.FULL_CONTROL },
      )
      expect(dangerFullControl.action).toBe(ToolGuardAction.ALLOW)

      await fiber.dispose()
    })
  })
})
