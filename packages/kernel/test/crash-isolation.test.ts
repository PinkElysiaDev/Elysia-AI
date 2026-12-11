import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_CONFIG_NESTING_DEPTH,
  parseConfigOrThrow,
  parseJsoncDocument,
  validateConfigDocument,
} from '../src/config/parser.ts'
import {
  maskConfigForApi,
  maskJsoncTextForApi,
  resolveConfigSecrets,
  SecretStore,
} from '../src/config/secrets.ts'
import {
  type CloseableWatcher,
  ConfigErrorCode,
  ConfigParseError,
  type ConfigReconciledEvent,
  type ConfigService,
  ConfigServiceImpl,
  Context,
  collectEventCallbacks,
  createKernel,
  definePlugin,
  ElysiaError,
  type ElysiaRootConfig,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  ShutdownReason,
} from '../src/index.ts'

declare module 'cordis' {
  interface Events {
    'custom/event'(payload: string): void
    'custom/async-event'(payload: string): Promise<void> | void
    'custom/parallel-event'(payload: string): Promise<void> | void
    'internal/test-fail-loud'(): Promise<void> | void
    'custom/bail'(payload: string): string | undefined
    'custom/serial'(payload: string): Promise<string | undefined> | string | undefined
    'custom/waterfall'(payload: string, next: () => string): string
  }
}

const TEMP_DIR_PREFIX = 'elysia-crash-iso-'
const UTF8_ENCODING = 'utf8'
const CONFIG_FILENAME = 'elysia.config.json'
const SECRETS_FILENAME = 'secrets.json'
const WATCH_DEBOUNCE_MS = 20
const POLL_INTERVAL_MS = 10
const ASYNC_SETTLE_WAIT_MS = 120
const WATCH_EVENT_TIMEOUT_MS = 1_200
const EXPECTED_ISOLATED_ERROR_COUNT = 2
const INITIAL_REV = 1
const INITIAL_WEBUI_PORT = 5140
const DEEP_ATTACK_LAYERS_5000 = 5_000
const DEEP_ATTACK_LAYERS_10000 = 10_000
const ENTRY_CONFIG_BASE_DEPTH = 3
const MAX_ENTRY_CONFIG_NESTED_OBJECTS = MAX_CONFIG_NESTING_DEPTH - ENTRY_CONFIG_BASE_DEPTH
const OVERFLOW_ENTRY_CONFIG_NESTED_OBJECTS = MAX_ENTRY_CONFIG_NESTED_OBJECTS + 1
const EVENT_LISTENER_SECRET = 'sk-event-listener-secret-998877'
const NESTED_SECRET_KEY = 'nested.deep_token'
const NESTED_SECRET_VALUE = 'deep-secret-token-654321'

const createdTempDirs: string[] = []
const activeKernels: KernelHandle[] = []
const activeRejectionHandlers: Array<(reason: unknown) => void> = []

interface CaptureStream {
  readonly lines: string[]
  readonly stream: { write(chunk: string): void }
}

function createCaptureStream(): CaptureStream {
  const lines: string[] = []
  return {
    lines,
    stream: {
      write(chunk: string): void {
        lines.push(chunk)
      },
    },
  }
}

async function createTempWorkspaceDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function createTrackedKernel(rootDir: string, capture?: CaptureStream): KernelHandle {
  const kernel = createKernel({
    rootDir,
    logLevel: LogLevel.INFO,
    logDestination: capture?.stream ?? { write(): void {} },
  })
  activeKernels.push(kernel)
  return kernel
}

function trackUnhandledRejections(): readonly unknown[] {
  const rejections: unknown[] = []
  const handler = (reason: unknown): void => {
    rejections.push(reason)
  }
  activeRejectionHandlers.push(handler)
  process.on('unhandledRejection', handler)
  return rejections
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function waitForCondition(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await delayMs(POLL_INTERVAL_MS)
  }
}

function buildNestedObjectJson(levels: number, leafJson: string): string {
  return `${'{"n":'.repeat(levels)}${leafJson}${'}'.repeat(levels)}`
}

function buildNestedConfigJsonc(extraNestedLevels: number, leafJson: string = '"ok"'): string {
  const nestedValue = buildNestedObjectJson(extraNestedLevels, leafJson)
  return `{
  "schemaVersion": 1,
  "webui": {
    "port": ${String(INITIAL_WEBUI_PORT)}
  },
  "entries": [
    {
      "id": "deep-entry",
      "plugin": "virtual:deep-entry",
      "enabled": true,
      "config": ${nestedValue}
    }
  ]
}
`
}

function buildDeepNestedObject(levels: number, leafValue: unknown): Record<string, unknown> {
  let current: unknown = leafValue
  for (let index = 0; index < levels; index += 1) {
    current = { n: current }
  }
  return current as Record<string, unknown>
}

function buildInMemoryDeepConfig(levels: number): ElysiaRootConfig {
  const baseConfig = parseConfigOrThrow(createBaselineConfigJsonc())
  return {
    ...baseConfig,
    entries: [
      {
        id: 'deep-memory-entry',
        plugin: 'virtual:deep-memory-entry',
        enabled: true,
        config: buildDeepNestedObject(levels, `\${secret:${NESTED_SECRET_KEY}}`),
      },
    ],
  }
}

function createBaselineConfigJsonc(): string {
  return `{
  "schemaVersion": 1,
  "runtime": {
    "prefixes": ["/"],
    "strictSecrets": false
  },
  "webui": {
    "port": ${String(INITIAL_WEBUI_PORT)}
  },
  "entries": []
}
`
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (activeRejectionHandlers.length > 0) {
    const handler = activeRejectionHandlers.pop()
    if (handler) {
      process.off('unhandledRejection', handler)
    }
  }
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
  while (createdTempDirs.length > 0) {
    const dirPath = createdTempDirs.pop()
    if (dirPath) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('Kernel broadcast event listener exception isolation', () => {
  it('isolates synchronous listener exceptions on root and child contexts without interrupting siblings or leaking secrets', async () => {
    const capture = createCaptureStream()
    const kernel = createTrackedKernel('/virtual/elysia-event-isolation', capture)
    kernel.redactor.register(EVENT_LISTENER_SECRET)

    const trace: string[] = []
    let childCtx!: Context
    const childFiber = kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      definePlugin({
        name: 'event-emitter-child',
        apply(ctx) {
          childCtx = ctx
          ctx.on('custom/event', (payload) => {
            trace.push(`child-first:${payload}`)
          })
        },
      }),
    )
    await childFiber

    kernel.root.on('custom/event', (payload) => {
      trace.push(`boom:${payload}`)
      throw new Error(`listener crashed with ${EVENT_LISTENER_SECRET}`)
    })
    kernel.root.on('custom/event', (payload) => {
      trace.push(`sibling-after:${payload}`)
    })

    expect(() => kernel.root.emit('custom/event', 'root-call')).not.toThrow()
    expect(() => childCtx.emit('custom/event', 'child-call')).not.toThrow()

    expect(trace).toEqual([
      'child-first:root-call',
      'boom:root-call',
      'sibling-after:root-call',
      'child-first:child-call',
      'boom:child-call',
      'sibling-after:child-call',
    ])

    await kernel.loggerBridge.flush()
    const errorEntries = kernel.logBuffer
      .queryAfter(0)
      .items.filter((entry) => entry.scope === 'kernel:events' && entry.level === LogLevel.ERROR)
    expect(errorEntries).toHaveLength(EXPECTED_ISOLATED_ERROR_COUNT)
    expect(errorEntries[0]?.fields?.event).toBe('custom/event')

    const serializedLogs = `${JSON.stringify(errorEntries)}${capture.lines.join('')}`
    expect(serializedLogs).not.toContain(EVENT_LISTENER_SECRET)
  })

  it('isolates rejected async broadcast listeners without emitting unhandledRejection', async () => {
    const unhandledRejections = trackUnhandledRejections()
    const kernel = createTrackedKernel('/virtual/elysia-async-event-isolation')
    const observed: string[] = []

    kernel.root.on('custom/async-event', async (payload) => {
      await Promise.resolve()
      throw new Error(`async boom: ${payload}`)
    })
    kernel.root.on('custom/async-event', (payload) => {
      observed.push(`sync-sibling:${payload}`)
    })

    expect(() => kernel.root.emit('custom/async-event', 'ping')).not.toThrow()
    await delayMs(ASYNC_SETTLE_WAIT_MS)

    expect(observed).toEqual(['sync-sibling:ping'])
    expect(unhandledRejections).toEqual([])
    const errorEntries = kernel.logBuffer
      .queryAfter(0)
      .items.filter((entry) => entry.scope === 'kernel:events' && entry.level === LogLevel.ERROR)
    expect(errorEntries).toHaveLength(1)
    expect(errorEntries[0]?.fields?.event).toBe('custom/async-event')
  })

  it('isolates throwing/rejecting ctx.parallel listeners while keeping internal/* fail-loud', async () => {
    const kernel = createTrackedKernel('/virtual/elysia-parallel-isolation')
    const observed: string[] = []

    kernel.root.on('custom/parallel-event', () => {
      throw new Error('sync parallel boom')
    })
    kernel.root.on('custom/parallel-event', async () => {
      await Promise.resolve()
      throw new Error('async parallel boom')
    })
    kernel.root.on('custom/parallel-event', async (payload) => {
      await Promise.resolve()
      observed.push(`healthy:${String(payload)}`)
    })

    await expect(kernel.root.parallel('custom/parallel-event', 'ok')).resolves.toBeUndefined()
    expect(observed).toEqual(['healthy:ok'])
    const parallelErrors = kernel.logBuffer
      .queryAfter(0)
      .items.filter(
        (entry) =>
          entry.scope === 'kernel:events' && entry.fields?.event === 'custom/parallel-event',
      )
    expect(parallelErrors).toHaveLength(2)

    kernel.root.on('internal/test-fail-loud', async () => {
      throw new Error('internal parallel boom')
    })
    await expect(kernel.root.parallel('internal/test-fail-loud')).rejects.toThrow(
      'internal parallel boom',
    )
  })

  it('preserves exception propagation for waterfall, bail, and serial control-flow hooks', async () => {
    const kernel = createTrackedKernel('/virtual/elysia-control-flow-hooks')

    kernel.root.on('custom/bail', () => {
      throw new Error('bail-hook-boom')
    })
    kernel.root.on('custom/serial', async () => {
      throw new Error('serial-hook-boom')
    })
    kernel.root.on('custom/waterfall', () => {
      throw new Error('waterfall-hook-boom')
    })

    expect(() => kernel.root.bail('custom/bail', 'arg')).toThrow('bail-hook-boom')
    await expect(kernel.root.serial('custom/serial', 'arg')).rejects.toThrow('serial-hook-boom')
    expect(() => kernel.root.waterfall('custom/waterfall', 'arg', () => 'inner')).toThrow(
      'waterfall-hook-boom',
    )
  })

  it('does not fail committed config.patch writes when a config/reconciled listener throws', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    await writeFile(configPath, createBaselineConfigJsonc(), UTF8_ENCODING)

    const kernel = createTrackedKernel(workspaceDir)
    const deliveredEvents: ConfigReconciledEvent[] = []
    kernel.root.on('config/reconciled', () => {
      throw new Error('broken config subscriber')
    })
    kernel.root.on('config/reconciled', (event) => {
      deliveredEvents.push(event)
    })

    const configFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: kernel.redactor,
    })
    await Promise.resolve(configFiber)

    const config = kernel.root.get('config', true) as ConfigService
    const patchResult = await config.patch({
      expectedRev: INITIAL_REV,
      actor: 'test:isolation',
      summary: 'update prefixes with broken subscriber',
      edits: [{ path: ['runtime', 'prefixes'], value: ['/', '!'] }],
    })

    expect(patchResult.rev).toBe(INITIAL_REV + 1)
    expect(config.getSnapshot().data.runtime.prefixes).toEqual(['/', '!'])
    expect(deliveredEvents).toHaveLength(1)
    expect(deliveredEvents[0]?.status).toBe('applied')
  })

  it('collectEventCallbacks preserves registration/prepend order and excludes disposed or unloaded fibers', async () => {
    const kernel = createTrackedKernel('/virtual/elysia-collect-order')
    expect(collectEventCallbacks(kernel.root, 'custom/event')).toEqual([])

    const invocationOrder: string[] = []
    const disposeFirst = kernel.root.on('custom/event', (payload) => {
      invocationOrder.push(`first:${payload}`)
    })
    kernel.root.on('custom/event', (payload) => {
      invocationOrder.push(`second:${payload}`)
    })
    kernel.root.on(
      'custom/event',
      (payload) => {
        invocationOrder.push(`prepended:${payload}`)
      },
      { prepend: true },
    )
    const childFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      definePlugin({
        name: 'transient-callback-plugin',
        apply(ctx) {
          ctx.on('custom/event', (payload) => {
            invocationOrder.push(`child:${payload}`)
          })
        },
      }),
    )

    const initialCallbacks = collectEventCallbacks(kernel.root, 'custom/event')
    expect(Object.isFrozen(initialCallbacks)).toBe(true)
    for (const callback of initialCallbacks) callback('v1')
    expect(invocationOrder).toEqual(['prepended:v1', 'first:v1', 'second:v1', 'child:v1'])

    disposeFirst()
    await childFiber.dispose()
    invocationOrder.length = 0
    for (const callback of collectEventCallbacks(kernel.root, 'custom/event')) callback('v2')
    expect(invocationOrder).toEqual(['prepended:v2', 'second:v2'])
  })

  it('collectEventCallbacks respects Context.filter on ctx and explicit thisArg while honoring global hooks', () => {
    const kernel = createTrackedKernel('/virtual/elysia-collect-filter')
    const allowedTag = Symbol('allowedScope')
    const deniedTag = Symbol('deniedScope')
    const allowedCtx = kernel.root.extend({ [allowedTag]: true })
    const deniedCtx = kernel.root.extend({ [deniedTag]: true })
    const seen: string[] = []

    allowedCtx.on('custom/event', (payload) => seen.push(`allowed:${payload}`))
    deniedCtx.on('custom/event', (payload) => seen.push(`denied:${payload}`))
    deniedCtx.on('custom/event', (payload) => seen.push(`global:${payload}`), { global: true })

    const scopedFilterCtx = kernel.root.extend({
      [Context.filter](targetCtx: Context): boolean {
        return Boolean((targetCtx as unknown as Record<symbol, unknown>)[allowedTag])
      },
    })
    for (const callback of collectEventCallbacks(scopedFilterCtx, 'custom/event')) callback('ctx')
    expect(seen).toEqual(['allowed:ctx', 'global:ctx'])

    seen.length = 0
    const filterThisArg = {
      [Context.filter](targetCtx: Context): boolean {
        return Boolean((targetCtx as unknown as Record<symbol, unknown>)[deniedTag])
      },
    }
    for (const callback of collectEventCallbacks(kernel.root, 'custom/event', filterThisArg)) {
      callback('arg')
    }
    expect(seen).toEqual(['denied:arg', 'global:arg'])
  })
})

describe('Config watcher crash resistance and snapshot retention', () => {
  async function mountWatchedConfig(): Promise<{
    readonly kernel: KernelHandle
    readonly config: ConfigService
    readonly configPath: string
    readonly reconciledEvents: ConfigReconciledEvent[]
    readonly triggerWatch: () => void
  }> {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    await writeFile(configPath, createBaselineConfigJsonc(), UTF8_ENCODING)

    let watchListener: ((eventType: string, filename: string | Buffer | null) => void) | undefined
    const kernel = createTrackedKernel(workspaceDir)
    const reconciledEvents: ConfigReconciledEvent[] = []
    kernel.root.on('config/reconciled', (event) => {
      reconciledEvents.push(event)
    })

    const configFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: kernel.redactor,
      shouldWatchDisk: true,
      watchDebounceMs: WATCH_DEBOUNCE_MS,
      watchFn: (_dirPath, listener): CloseableWatcher => {
        watchListener = listener
        return { close(): void {} }
      },
    })
    await Promise.resolve(configFiber)

    return {
      kernel,
      config: kernel.root.get('config', true) as ConfigService,
      configPath,
      reconciledEvents,
      triggerWatch: () => watchListener?.('change', CONFIG_FILENAME),
    }
  }

  it('rejects 5,000-layer nested JSON and corrupt JSONC reloads while retaining previous snapshot', async () => {
    const unhandledRejections = trackUnhandledRejections()
    const { config, configPath, reconciledEvents, triggerWatch } = await mountWatchedConfig()
    const initialSnapshot = config.getSnapshot()
    expect(initialSnapshot.rev).toBe(INITIAL_REV)
    expect(initialSnapshot.data.webui.port).toBe(INITIAL_WEBUI_PORT)

    const deepAttackPayload = `${'['.repeat(DEEP_ATTACK_LAYERS_5000)}${']'.repeat(DEEP_ATTACK_LAYERS_5000)}`
    await writeFile(configPath, deepAttackPayload, UTF8_ENCODING)
    triggerWatch()
    await waitForCondition(() => reconciledEvents.length >= 1, WATCH_EVENT_TIMEOUT_MS)

    expect(reconciledEvents[0]?.status).toBe('rejected')
    expect(reconciledEvents[0]?.issues?.[0]?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)
    expect(config.getSnapshot()).toBe(initialSnapshot)
    expect(unhandledRejections).toEqual([])

    await writeFile(configPath, '{ "schemaVersion": 1, broken', UTF8_ENCODING)
    triggerWatch()
    await waitForCondition(() => reconciledEvents.length >= 2, WATCH_EVENT_TIMEOUT_MS)

    expect(reconciledEvents[1]?.status).toBe('rejected')
    expect(reconciledEvents[1]?.issues?.[0]?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)
    expect(config.getSnapshot()).toBe(initialSnapshot)
    expect(unhandledRejections).toEqual([])
  })

  it('captures unreadable path and EACCES reloadFromDisk rejections with structured error logs and zero unhandledRejection', async () => {
    const unhandledRejections = trackUnhandledRejections()
    const { kernel, config, configPath, triggerWatch } = await mountWatchedConfig()
    const initialSnapshot = config.getSnapshot()

    const logSeqBeforeUnreadable = kernel.logBuffer.queryAfter(0).latestSeq
    await rm(configPath, { force: true })
    await mkdir(configPath)
    triggerWatch()
    await waitForCondition(
      () =>
        kernel.logBuffer
          .queryAfter(logSeqBeforeUnreadable)
          .items.some((entry) => entry.scope === 'config' && entry.level === LogLevel.ERROR),
      WATCH_EVENT_TIMEOUT_MS,
    )

    expect(config.getSnapshot()).toBe(initialSnapshot)
    expect(unhandledRejections).toEqual([])

    await rm(configPath, { recursive: true, force: true })
    await writeFile(
      configPath,
      createBaselineConfigJsonc().replace('"prefixes": ["/"]', '"prefixes": ["!"]'),
      UTF8_ENCODING,
    )
    const eaccesError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    const reloadSpy = vi
      .spyOn(ConfigServiceImpl.prototype, 'reloadFromDisk')
      .mockRejectedValueOnce(eaccesError)
    const logSeqBeforeEacces = kernel.logBuffer.queryAfter(0).latestSeq

    triggerWatch()
    await waitForCondition(
      () =>
        kernel.logBuffer
          .queryAfter(logSeqBeforeEacces)
          .items.some(
            (entry) =>
              entry.scope === 'config' &&
              entry.level === LogLevel.ERROR &&
              entry.message.includes('config watcher error'),
          ),
      WATCH_EVENT_TIMEOUT_MS,
    )

    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect(config.getSnapshot()).toBe(initialSnapshot)
    expect(unhandledRejections).toEqual([])
  })
})

describe('JSONC parser and secret resolver 64-level nesting depth guard', () => {
  it('accepts valid configurations nested exactly up to MAX_CONFIG_NESTING_DEPTH (64)', () => {
    const exactDepth64Jsonc = buildNestedConfigJsonc(
      MAX_ENTRY_CONFIG_NESTED_OBJECTS,
      `"\${secret:${NESTED_SECRET_KEY}}"`,
    )

    const outcome = validateConfigDocument(exactDepth64Jsonc)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return

    const secretResult = resolveConfigSecrets(outcome.config, {
      getSecret: (key) => (key === NESTED_SECRET_KEY ? NESTED_SECRET_VALUE : undefined),
      isStrictSecrets: true,
      rootNode: outcome.rootNode,
      lineStartOffsets: outcome.lineStartOffsets,
    })
    expect(secretResult.issues).toEqual([])
    expect(secretResult.resolvedSecretValues).toEqual([NESTED_SECRET_VALUE])

    const maskedTree = maskConfigForApi(outcome.config)
    expect(JSON.stringify(maskedTree)).not.toContain(NESTED_SECRET_VALUE)
    const maskedText = maskJsoncTextForApi(exactDepth64Jsonc)
    expect(maskedText).toContain(`\${secret:${NESTED_SECRET_KEY}}`)

    // Brackets inside comments and string literals must not trigger false positives.
    const bracketsInStringsAndComments = `// ${'['.repeat(DEEP_ATTACK_LAYERS_5000)}
{
  "schemaVersion": 1,
  "entries": [
    {
      "id": "string-brackets",
      "plugin": "virtual:string-brackets",
      "enabled": true,
      "config": {
        "literal": "${'['.repeat(DEEP_ATTACK_LAYERS_5000)}"
      }
    }
  ]
}`
    expect(validateConfigDocument(bracketsInStringsAndComments).ok).toBe(true)
  })

  it('rejects 65-level, 10,000-level, and mismatched-bracket payloads with structured CONFIG_SYNTAX_ERROR instead of RangeError', () => {
    const depth65Jsonc = buildNestedConfigJsonc(OVERFLOW_ENTRY_CONFIG_NESTED_OBJECTS)
    const depth65Outcome = validateConfigDocument(depth65Jsonc, { filePath: 'deep65.config.json' })
    expect(depth65Outcome.ok).toBe(false)
    if (!depth65Outcome.ok) {
      expect(depth65Outcome.issues[0]?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)
      expect(depth65Outcome.issues[0]?.filePath).toBe('deep65.config.json')
      expect(depth65Outcome.issues[0]?.message).toContain(String(MAX_CONFIG_NESTING_DEPTH))
    }

    const attack10000 = `${'['.repeat(DEEP_ATTACK_LAYERS_10000)}${']'.repeat(DEEP_ATTACK_LAYERS_10000)}`
    const parsed10000 = parseJsoncDocument(attack10000)
    expect(parsed10000.rootNode).toBeUndefined()
    expect(parsed10000.syntaxIssues[0]?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)

    let caughtError: unknown
    try {
      parseConfigOrThrow(attack10000)
    } catch (error: unknown) {
      caughtError = error
    }
    expect(caughtError).toBeInstanceOf(ConfigParseError)
    expect(caughtError).not.toBeInstanceOf(RangeError)
    expect((caughtError as ConfigParseError).code).toBe(ConfigErrorCode.SYNTAX_ERROR)

    // Mismatched-bracket stack smuggling (`{"a":{],` repeated 5,000 times) must also fail safely.
    const mismatchedPayload = '{"a":{],'.repeat(DEEP_ATTACK_LAYERS_5000)
    const mismatchedOutcome = validateConfigDocument(mismatchedPayload)
    expect(mismatchedOutcome.ok).toBe(false)
    if (!mismatchedOutcome.ok) {
      expect(mismatchedOutcome.issues[0]?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)
    }
  })

  it('guards resolveConfigSecrets, maskConfigForApi, maskJsoncTextForApi, and SecretStore against deeply nested objects without RangeError', async () => {
    const depth65Resolution = resolveConfigSecrets(
      buildInMemoryDeepConfig(OVERFLOW_ENTRY_CONFIG_NESTED_OBJECTS),
      { getSecret: () => NESTED_SECRET_VALUE, isStrictSecrets: true },
    )
    expect(depth65Resolution.issues).toHaveLength(1)
    expect(depth65Resolution.issues[0]?.code).toBe(ConfigErrorCode.VALIDATION_FAILED)
    expect(depth65Resolution.issues[0]?.jsonPointer).toContain('/entries/0/config')

    const overDeepConfig = buildInMemoryDeepConfig(DEEP_ATTACK_LAYERS_5000)
    const resolution = resolveConfigSecrets(overDeepConfig, {
      getSecret: () => NESTED_SECRET_VALUE,
      isStrictSecrets: true,
    })
    expect(resolution.issues.length).toBeGreaterThan(0)
    expect(resolution.issues[0]?.code).toBe(ConfigErrorCode.VALIDATION_FAILED)
    expect(resolution.issues[0]?.jsonPointer).toContain('/entries/0/config')

    expect(() => maskConfigForApi(overDeepConfig)).not.toThrow()
    const deepJsonc = `${'['.repeat(DEEP_ATTACK_LAYERS_5000)}${']'.repeat(DEEP_ATTACK_LAYERS_5000)}`
    expect(() => maskJsoncTextForApi(deepJsonc)).not.toThrow()

    const workspaceDir = await createTempWorkspaceDir()
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    await writeFile(secretsPath, deepJsonc, UTF8_ENCODING)
    const store = new SecretStore({ filePath: secretsPath })
    await expect(store.load()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ElysiaError && error.code === ConfigErrorCode.VALIDATION_FAILED,
    )
  })
})
