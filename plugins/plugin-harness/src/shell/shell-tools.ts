import { type ChildProcess, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ContentBlockType,
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { z } from 'zod'
import { HARNESS_SHELL_EXEC_CAPABILITY } from '../capabilities.ts'
import { type HarnessShellConfig, MAX_SHELL_TIMEOUT_MS, MIN_SHELL_TIMEOUT_MS } from '../config.ts'
import type { SessionFileStateStore } from '../fs/file-state.ts'
import type { HarnessPathGuard } from '../fs/path-guard.ts'
import {
  assertSessionAllowedPath,
  createErrorResult,
  createTextResult,
  errorToToolResult,
  HEX_ENCODING,
  IS_WINDOWS,
  LF,
  UTF8_ENCODING,
} from '../tool-helpers.ts'
import { type BackgroundJobManager, killProcessTree } from './job-manager.ts'
import { buildShellInvocationArgs, type ResolvedShellSpec } from './shell-provider.ts'

const MAX_FOREGROUND_OUTPUT_CHARS = 128 * 1024
const SENTINEL_RANDOM_BYTES = 6
const SENTINEL_PREFIX = 'elysia-cwd-'
const SENTINEL_SUFFIX = '.tmp'
const BOM_PREFIX_PATTERN = /^\uFEFF/
const SPAWN_ERROR_EXIT_CODE = 1

/** Input schema for the shell execution tool (`pwsh` or `bash`). */
export const ShellToolInputSchema = z
  .object({
    command: z.string().min(1).describe('Shell command to execute'),
    cwd: z
      .string()
      .optional()
      .describe('Optional working directory override (defaults to persistent session cwd)'),
    timeoutMs: z
      .number()
      .int()
      .min(MIN_SHELL_TIMEOUT_MS)
      .max(MAX_SHELL_TIMEOUT_MS)
      .optional()
      .describe('Foreground execution timeout in milliseconds'),
    runInBackground: z
      .boolean()
      .optional()
      .describe('Start immediately in background job manager and return jobId'),
    description: z.string().optional().describe('Short label describing what this command does'),
  })
  .strict()

/** Parsed input for the shell execution tool. */
export type ShellToolInput = z.infer<typeof ShellToolInputSchema>

/** Input schema for `job_list`. */
export const JobListInputSchema = z.object({}).strict()

/** Parsed input for `job_list`. */
export type JobListInput = z.infer<typeof JobListInputSchema>

/** Input schema for `job_output`. */
export const JobOutputInputSchema = z
  .object({
    jobId: z.string().min(1).describe('Background job ID returned by shell tool'),
    afterOffset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Character offset to read incrementally from'),
  })
  .strict()

/** Parsed input for `job_output`. */
export type JobOutputInput = z.infer<typeof JobOutputInputSchema>

/** Input schema for `job_kill`. */
export const JobKillInputSchema = z
  .object({
    jobId: z.string().min(1).describe('Background job ID to terminate'),
  })
  .strict()

/** Parsed input for `job_kill`. */
export type JobKillInput = z.infer<typeof JobKillInputSchema>

/** Dependencies required to build shell and background job tools. */
export interface ShellToolsDeps {
  readonly shell: ResolvedShellSpec
  readonly config: HarnessShellConfig
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
  readonly jobManager: BackgroundJobManager
}

function buildShellGuidance(shell: ResolvedShellSpec): string {
  if (shell.isPowerShell) {
    return `You are running ${shell.label} (\`pwsh\`). Use PowerShell syntax (\`;\` instead of \`&&\`, \`Get-ChildItem\`, \`Test-Path\`, \`$env:VAR\`). Working directory persists across foreground calls. Prefer \`read\`/\`edit\`/\`glob\`/\`grep\` over shell commands for file operations.`
  }
  return `You are running ${shell.label} (\`bash\`). Use POSIX/Bash syntax. Working directory persists across foreground calls. Prefer \`read\`/\`edit\`/\`glob\`/\`grep\` over shell commands for file operations.`
}

function appendCapped(
  current: string,
  chunk: string,
): {
  readonly text: string
  readonly isTruncated: boolean
} {
  const combined = current + chunk
  if (combined.length <= MAX_FOREGROUND_OUTPUT_CHARS) {
    return { text: combined, isTruncated: false }
  }
  return {
    text: combined.slice(0, MAX_FOREGROUND_OUTPUT_CHARS),
    isTruncated: true,
  }
}

async function readAndRemoveSentinel(sentinelPath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(sentinelPath, UTF8_ENCODING)
    const cleaned = raw.replace(BOM_PREFIX_PATTERN, '').trim()
    return cleaned.length > 0 ? cleaned : null
  } catch {
    return null
  } finally {
    await fs.unlink(sentinelPath).catch(() => undefined)
  }
}

function spawnShellProcess(
  shell: ResolvedShellSpec,
  args: readonly string[],
  cwd: string,
): ChildProcess {
  return spawn(shell.executable, [...args], {
    cwd,
    detached: !IS_WINDOWS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function startBackgroundShellCommand(
  deps: ShellToolsDeps,
  input: ShellToolInput,
  resolvedCwd: string,
): ToolExecutionResult {
  const args = buildShellInvocationArgs(deps.shell, input.command)
  const child = spawnShellProcess(deps.shell, args, resolvedCwd)
  const snapshot = deps.jobManager.trackChildProcess({
    child,
    command: input.command,
    cwd: resolvedCwd,
    description: input.description,
  })
  return createTextResult(
    `Started background job ${snapshot.jobId} (pid=${String(snapshot.pid ?? 'unknown')}) in ${resolvedCwd}. Use \`job_output\` or \`job_kill\` to manage it.`,
    {
      kind: 'shell_background_started',
      ...snapshot,
    },
  )
}

interface ForegroundRunOutcome {
  readonly exitCode: number | null
  readonly output: string
  readonly isTruncated: boolean
  readonly isPromoted: boolean
  readonly isTimedOut: boolean
  readonly isAborted: boolean
}

function awaitForegroundProcess(
  child: ChildProcess,
  effectiveTimeoutMs: number,
  shouldPromoteOnTimeout: boolean,
  signal: AbortSignal,
): Promise<ForegroundRunOutcome> {
  let output = ''
  let isTruncated = false
  let isSettled = false
  let isPromoted = false
  let isTimedOut = false
  let isAborted = false

  const onData = (chunk: Buffer | string): void => {
    const next = appendCapped(output, chunk.toString(UTF8_ENCODING))
    output = next.text
    isTruncated = isTruncated || next.isTruncated
  }

  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  return new Promise<ForegroundRunOutcome>((resolve) => {
    const finish = (exitCode: number | null): void => {
      resolve({ exitCode, output, isTruncated, isPromoted, isTimedOut, isAborted })
    }

    const timeoutTimer = setTimeout(() => {
      if (isSettled) return
      isTimedOut = true
      isSettled = true
      if (shouldPromoteOnTimeout) {
        isPromoted = true
        child.stdout?.off('data', onData)
        child.stderr?.off('data', onData)
      } else {
        killProcessTree(child)
      }
      finish(null)
    }, effectiveTimeoutMs)

    const onAbort = (): void => {
      if (isSettled) return
      isAborted = true
      isSettled = true
      clearTimeout(timeoutTimer)
      killProcessTree(child)
      finish(null)
    }

    signal.addEventListener('abort', onAbort, { once: true })

    child.once('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timeoutTimer)
      if (isSettled) return
      isSettled = true
      finish(code)
    })

    child.once('error', (error: Error) => {
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timeoutTimer)
      onData(`\n[Spawn error: ${error.message}]\n`)
      if (isSettled) return
      isSettled = true
      finish(SPAWN_ERROR_EXIT_CODE)
    })
  })
}

async function resolvePostCommandCwd(
  deps: ShellToolsDeps,
  sessionId: string,
  resolvedCwd: string,
  sentinelPath: string,
): Promise<string> {
  const nextCwdRaw = await readAndRemoveSentinel(sentinelPath)
  if (nextCwdRaw === null) return resolvedCwd
  const checkNext = await deps.pathGuard.inspectPath(nextCwdRaw, resolvedCwd).catch(() => null)
  if (checkNext === null || checkNext.isDenied) return resolvedCwd
  deps.fileState.setCwd(sessionId, checkNext.realPath)
  return checkNext.realPath
}

function createCwdSentinelPath(): string {
  return path.join(
    os.tmpdir(),
    `${SENTINEL_PREFIX}${crypto.randomBytes(SENTINEL_RANDOM_BYTES).toString(HEX_ENCODING)}${SENTINEL_SUFFIX}`,
  )
}

function promoteProcessToBackground(params: {
  readonly deps: ShellToolsDeps
  readonly child: ChildProcess
  readonly input: ShellToolInput
  readonly resolvedCwd: string
  readonly effectiveTimeoutMs: number
  readonly sentinelPath: string
  readonly partialOutput: string
}): ToolExecutionResult {
  const snapshot = params.deps.jobManager.trackChildProcess({
    child: params.child,
    command: params.input.command,
    cwd: params.resolvedCwd,
    description: params.input.description,
    initialOutput: params.partialOutput,
  })
  // Remove sentinel asynchronously once we no longer wait for foreground exit.
  void fs.unlink(params.sentinelPath).catch(() => undefined)
  const preview =
    params.partialOutput.length > 0 ? `${LF}${LF}Partial output:${LF}${params.partialOutput}` : ''
  return createTextResult(
    `Command exceeded ${String(params.effectiveTimeoutMs)}ms and was promoted to background job ${snapshot.jobId} (pid=${String(snapshot.pid ?? 'unknown')}). Use \`job_output\` with jobId="${snapshot.jobId}" to continue monitoring or \`job_kill\` to stop it.${preview}`,
    {
      kind: 'shell_promoted_background',
      jobId: snapshot.jobId,
      pid: snapshot.pid,
      promotedToBackground: true,
      cwd: params.resolvedCwd,
    },
  )
}

function formatForegroundCompletionResult(
  shellToolName: string,
  activeCwd: string,
  outcome: ForegroundRunOutcome,
): ToolExecutionResult {
  const exitCode = outcome.exitCode ?? 0
  const truncatedSuffix = outcome.isTruncated
    ? `${LF}[Output truncated at ${String(MAX_FOREGROUND_OUTPUT_CHARS)} characters]`
    : ''
  const text = `[exit=${String(exitCode)} cwd=${activeCwd}]${LF}${outcome.output}${truncatedSuffix}`

  return {
    ok: exitCode === 0,
    ...(exitCode !== 0 ? { errorCode: ToolErrorCode.EXECUTION_FAILED } : {}),
    content: [{ type: ContentBlockType.TEXT, text }],
    metadata: {
      kind: 'shell_exec',
      shell: shellToolName,
      exitCode,
      cwd: activeCwd,
      isTruncated: outcome.isTruncated,
    },
  }
}

/**
 * Create the primary shell execution tool honestly named `'pwsh'` or `'bash'`
 * based on the resolved host shell binary.
 */
export function createShellTool(deps: ShellToolsDeps): ToolEntry<ShellToolInput> {
  return {
    name: deps.shell.toolName,
    description: `Execute a command in ${deps.shell.label} with persistent session cwd and background job support.`,
    inputSchema: ShellToolInputSchema,
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [HARNESS_SHELL_EXEC_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.HARNESS,
    guidance: buildShellGuidance(deps.shell),
    tags: ['harness', 'shell', deps.shell.toolName],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        const cwdCheck = await assertSessionAllowedPath(deps, ctx, input.cwd)
        const resolvedCwd = cwdCheck.realPath

        if (input.runInBackground === true) {
          return startBackgroundShellCommand(deps, input, resolvedCwd)
        }

        const effectiveTimeoutMs = input.timeoutMs ?? deps.config.defaultTimeoutMs
        const sentinelPath = createCwdSentinelPath()
        const args = buildShellInvocationArgs(deps.shell, input.command, sentinelPath)
        const child = spawnShellProcess(deps.shell, args, resolvedCwd)

        const outcome = await awaitForegroundProcess(
          child,
          effectiveTimeoutMs,
          deps.config.promoteOnTimeout,
          ctx.signal,
        )

        if (outcome.isPromoted) {
          return promoteProcessToBackground({
            deps,
            child,
            input,
            resolvedCwd,
            effectiveTimeoutMs,
            sentinelPath,
            partialOutput: outcome.output,
          })
        }

        if (outcome.isAborted) {
          await fs.unlink(sentinelPath).catch(() => undefined)
          return createErrorResult(ToolErrorCode.ABORTED, `Command aborted.${LF}${outcome.output}`)
        }

        if (outcome.isTimedOut) {
          await fs.unlink(sentinelPath).catch(() => undefined)
          return createErrorResult(
            ToolErrorCode.EXECUTION_TIMEOUT,
            `Command timed out after ${String(effectiveTimeoutMs)}ms and was terminated.${LF}${outcome.output}`,
          )
        }

        const activeCwd = await resolvePostCommandCwd(
          deps,
          ctx.sessionId,
          resolvedCwd,
          sentinelPath,
        )
        return formatForegroundCompletionResult(deps.shell.toolName, activeCwd, outcome)
      } catch (error: unknown) {
        return errorToToolResult(error)
      }
    },
  }
}

/** Create the `job_list` tool returning tracked background jobs. */
export function createJobListTool(jobManager: BackgroundJobManager): ToolEntry<JobListInput> {
  return {
    name: 'job_list',
    description: 'List active and recently finished background shell jobs.',
    inputSchema: JobListInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_SHELL_EXEC_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `job_list` to inspect running background processes started or promoted by the shell tool.',
    tags: ['harness', 'shell', 'jobs'],
    async execute(): Promise<ToolExecutionResult> {
      const jobs = jobManager.listJobs()
      if (jobs.length === 0) {
        return createTextResult('No background jobs are currently tracked.', {
          kind: 'job_list',
          jobs: [],
        })
      }
      const lines = jobs.map(
        (job) =>
          `- ${job.jobId} [${job.status}] pid=${String(job.pid ?? '-')} exit=${String(job.exitCode ?? '-')} cmd=${job.command}`,
      )
      return createTextResult(lines.join(LF), {
        kind: 'job_list',
        jobs,
      })
    },
  }
}

/** Create the `job_output` tool returning incremental output for a background job. */
export function createJobOutputTool(jobManager: BackgroundJobManager): ToolEntry<JobOutputInput> {
  return {
    name: 'job_output',
    description: 'Read buffered or incremental output from a background shell job.',
    inputSchema: JobOutputInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_SHELL_EXEC_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Pass `nextOffset` from the previous response as `afterOffset` to poll only new output.',
    tags: ['harness', 'shell', 'jobs'],
    async execute(input): Promise<ToolExecutionResult> {
      const slice = jobManager.readOutput(input.jobId, input.afterOffset ?? 0)
      if (slice === null) {
        return createErrorResult(
          ToolErrorCode.NOT_FOUND,
          `Background job "${input.jobId}" was not found.`,
        )
      }
      const truncatedNote = slice.isTruncated
        ? `${LF}[Earlier output rolled off the ring buffer]`
        : ''
      const header = `[job=${slice.jobId} status=${slice.status} exit=${String(slice.exitCode ?? '-')} nextOffset=${String(slice.nextOffset)}]`
      return createTextResult(`${header}${truncatedNote}${LF}${slice.output}`, {
        kind: 'job_output',
        ...slice,
      })
    },
  }
}

/** Create the `job_kill` tool terminating a running background job. */
export function createJobKillTool(jobManager: BackgroundJobManager): ToolEntry<JobKillInput> {
  return {
    name: 'job_kill',
    description: 'Terminate a running background shell job by jobId.',
    inputSchema: JobKillInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_SHELL_EXEC_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `job_kill` to stop background dev servers, watchers, or hung builds when no longer needed.',
    tags: ['harness', 'shell', 'jobs'],
    async execute(input): Promise<ToolExecutionResult> {
      const outcome = jobManager.killJob(input.jobId)
      if (!outcome.found) {
        return createErrorResult(
          ToolErrorCode.NOT_FOUND,
          `Background job "${input.jobId}" was not found.`,
        )
      }
      if (!outcome.killed) {
        return createTextResult(
          `Background job ${input.jobId} is already finished (status=${String(outcome.status)}).`,
          { kind: 'job_kill', jobId: input.jobId, killed: false, status: outcome.status },
        )
      }
      return createTextResult(`Terminated background job ${input.jobId}.`, {
        kind: 'job_kill',
        jobId: input.jobId,
        killed: true,
        status: outcome.status,
      })
    },
  }
}
