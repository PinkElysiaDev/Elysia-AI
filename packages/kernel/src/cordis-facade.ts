import { randomUUID } from 'node:crypto'
import {
  Context,
  CordisError,
  type Events,
  Fiber,
  type Hook,
  type Logger,
  type LoggerService,
  type Plugin,
  Service,
  symbols,
  ValidationError,
} from 'cordis'
import type { z } from 'zod'
import { ElysiaError, ErrorDomain, KernelErrorCode } from './errors.ts'
import { createOtelBridge, type OtelBridge } from './logging/otel-bridge.ts'
import {
  createPinoLogBridge,
  type FiberAttribution,
  type PinoLogBridge,
} from './logging/pino-exporter.ts'
import { createSecretRedactor } from './logging/redactor.ts'
import { createLogRingBuffer } from './logging/ring-buffer.ts'
import type {
  LogContext,
  LogDestinationStream,
  LogLevel,
  LogMethod,
  LogRingBuffer,
  SecretRedactor,
  StructuredLogger,
} from './logging/types.ts'
import {
  createShutdownCoordinator,
  RootChildGroup,
  type ShutdownOptions,
  type ShutdownReport,
} from './shutdown.ts'

/** Cordis internal error code emitted when registering effects on an unloading/disposed fiber. */
const CORDIS_INACTIVE_EFFECT_CODE = 'INACTIVE_EFFECT'

/** HTTP status code mapped to kernel lifecycle registration violations. */
const HTTP_STATUS_INTERNAL_ERROR = 500

/** Diagnostic message thrown when registering effects during kernel shutdown. */
const SHUTDOWN_EFFECT_MESSAGE = 'Cannot create effect while kernel is shutting down'

/** Diagnostic message thrown when registering event listeners during kernel shutdown. */
const SHUTDOWN_LISTENER_MESSAGE = 'Cannot register event listener while kernel is shutting down'

/** Diagnostic message thrown when mounting plugins during kernel shutdown. */
const SHUTDOWN_PLUGIN_MESSAGE = 'Cannot mount plugin while kernel is shutting down'

/** Logger scope used when isolating uncaught broadcast event listener errors. */
const KERNEL_EVENTS_LOGGER_SCOPE = 'kernel:events'

/** Cordis fiber creation event whose synchronous throws drive V6-3b orphan rollback. */
const INTERNAL_PLUGIN_EVENT = 'internal/plugin'

declare module 'cordis' {
  interface Logger {
    /** Emit a `trace`-level structured log record through the kernel log bridge. */
    trace: LogMethod
    /** Emit a `fatal`-level structured log record through the kernel log bridge. */
    fatal: LogMethod
    /** Derive a child structured logger carrying fixed correlation bindings. */
    child(bindings: LogContext & Readonly<Record<string, unknown>>): StructuredLogger
  }

  interface LoggerService {
    /** Emit a `trace`-level structured log record attributed to the caller fiber. */
    trace: LogMethod
    /** Emit a `fatal`-level structured log record attributed to the caller fiber. */
    fatal: LogMethod
  }
}

/** Synchronous or Promise-wrapped value accepted by Elysia-AI plugin lifecycles. */
export type Awaitable<T> = T | Promise<T>

/** Synchronous idempotent cleanup function returned by registration APIs. */
export type Disposable = () => void

/** Synchronous or asynchronous cleanup callback accepted by `ctx.effect` and `orderedEffect`. */
export type AsyncDisposableFn = () => Awaitable<void>

/**
 * Standard cancellation and timeout options passed to asynchronous I/O APIs.
 */
export interface CancellableOptions {
  /** External cancellation signal propagated from caller or lifecycle teardown. */
  readonly signal?: AbortSignal
  /** Optional operation deadline in milliseconds. */
  readonly timeoutMs?: number
}

/**
 * Standard cursor-based pagination request accepted by list query APIs.
 */
export interface PageQuery {
  /** Opaque cursor returned by the previous page (`undefined` for the first page). */
  readonly cursor?: string
  /** Maximum number of items requested for this page. */
  readonly limit?: number
}

/**
 * Standard cursor-based pagination response returned by list query APIs.
 */
export interface PageResult<T> {
  /** Read-only slice of items for the current page. */
  readonly items: readonly T[]
  /** Opaque cursor for fetching the next page, or `null` at the end of the stream. */
  readonly nextCursor: string | null
}

/**
 * Permitted return types from a plugin `apply` function (plain, async, or generator effects).
 */
export type PluginApplyResult =
  | Awaitable<void>
  | Awaitable<AsyncDisposableFn>
  | Iterable<AsyncDisposableFn, void, void>
  | AsyncIterable<AsyncDisposableFn, void, void>

/**
 * Declarative functional plugin contract compatible with Zod v4 and `erasableSyntaxOnly`.
 *
 * @typeParam TConfig - Validated configuration shape inferred from `Config`.
 */
export interface PluginDefinition<TConfig = void> {
  /** Unique human-readable plugin identifier. */
  readonly name: string
  /** Strict required service keys that must be `ACTIVE` before `apply` executes. */
  readonly inject?: readonly string[]
  /** Synchronous Zod v4 configuration schema validated by Cordis Standard Schema support. */
  readonly Config?: z.ZodType<TConfig>
  /** Whether multiple instances of this plugin may be mounted concurrently. */
  readonly reusable?: boolean
  /** Plugin initialization entrypoint invoked once all `inject` services are `ACTIVE`. */
  apply(ctx: Context, config: TConfig): PluginApplyResult
  /** Optional L0 reactive config update hook invoked when only `L0_HOT_READ` fields change. */
  onConfigUpdate?(nextConfig: TConfig): Awaitable<void>
}

/**
 * Union of functional definitions, plain functions, and `Service` constructors accepted
 * by {@link KernelHandle.mountRootChild} and {@link mountRootChild}.
 */
export type KernelPlugin<TConfig = unknown> =
  | PluginDefinition<TConfig>
  | ((ctx: Context, config: TConfig) => PluginApplyResult)
  | (new (
      ctx: Context,
      config: TConfig,
    ) => unknown)

/**
 * Controlled Fiber handle returned when mounting a plugin onto a Cordis context.
 */
export type FiberHandle = Fiber & PromiseLike<Fiber>

/**
 * Generator factory accepted by {@link orderedEffect} to register strictly ordered
 * LIFO cleanup steps inside a single Cordis effect.
 */
export type OrderedEffectGenerator =
  | (() => Generator<AsyncDisposableFn, void, void>)
  | (() => AsyncGenerator<AsyncDisposableFn, void, void>)

/**
 * Options configuring a fresh Elysia-AI kernel instance created by {@link createKernel}.
 */
export interface CreateKernelOptions {
  /** Stable deployment identifier (auto-generated UUID when omitted). */
  readonly deploymentId?: string
  /** Workspace or deployment root directory path. */
  readonly rootDir: string
  /** Optional path to `elysia.config.json`. */
  readonly configPath?: string
  /** Initial minimum log level (defaults to `info`). */
  readonly logLevel?: LogLevel
  /** Capacity of the in-memory circular log buffer (defaults to `1000`). */
  readonly ringBufferSize?: number
  /** Whether human-readable terminal formatting is requested for development logs. */
  readonly prettyLogs?: boolean
  /** Optional custom writable destination stream for Pino NDJSON output. */
  readonly logDestination?: LogDestinationStream
  /** Optional OpenTelemetry bridge overriding the default zero-overhead no-op seam. */
  readonly otelBridge?: OtelBridge
}

/**
 * Managed L0 kernel handle encapsulating the root Cordis {@link Context},
 * secret redaction, circular log buffer, grouped root child fibers, and safe shutdown.
 */
export interface KernelHandle {
  /** Root Cordis {@link Context} guarded by the `shuttingDown` latch. */
  readonly root: Context
  /** Deployment identifier bound to this kernel instance. */
  readonly deploymentId: string
  /** Deployment root directory path. */
  readonly rootDir: string
  /** Optional configuration file path associated with this kernel. */
  readonly configPath: string | undefined
  /** Return `true` once {@link shutdown} has been triggered. */
  readonly isShuttingDown: () => boolean
  /** Two-layer secret redactor scrubbing logs and stack traces. */
  readonly redactor: SecretRedactor
  /** Database-independent circular log buffer serving WebUI diagnostics. */
  readonly logBuffer: LogRingBuffer
  /** Pino + ring-buffer log bridge wired to `root.logger`. */
  readonly loggerBridge: PinoLogBridge
  /** OpenTelemetry tracing seam wired to logging and shutdown flush. */
  readonly otelBridge: OtelBridge
  /**
   * Hot-swap the active {@link OtelBridge} backend (for example from `runtime.otel` config),
   * gracefully shutting down the previously active bridge when replaced.
   */
  configureOtelBridge?(bridge: OtelBridge): Promise<void>
  /**
   * Mount a controlled root child fiber under a deterministic shutdown teardown group.
   *
   * @param group - Lifecycle group (`business`, `database`, or `control-plane`).
   * @param plugin - Plugin definition, plugin function, or `Service` class.
   * @param config - Optional plugin configuration payload.
   * @returns Managed {@link FiberHandle} tracked for reverse-order shutdown disposal.
   * @throws {ElysiaError} With code `KERNEL_INACTIVE_EFFECT` when shutting down.
   */
  mountRootChild<TConfig = unknown>(
    group: RootChildGroup,
    plugin: KernelPlugin<TConfig>,
    config?: TConfig | Record<string, unknown>,
  ): FiberHandle
  /**
   * Execute the idempotent 6-step graceful shutdown sequence without calling `root.fiber.dispose()`.
   *
   * @param options - Optional shutdown reason, exit code, drain hook, and timeouts.
   * @returns Frozen {@link ShutdownReport}.
   */
  shutdown(options?: ShutdownOptions): Promise<ShutdownReport>
}

interface RootChildTracker {
  track(group: RootChildGroup, fiber: FiberHandle): void
  untrack(fiber: Fiber): void
  takeGroup(group: RootChildGroup): readonly FiberHandle[]
}

const guardedFibers = new WeakSet<Fiber>()

type CordisEventCallback = (...args: readonly unknown[]) => unknown

interface CordisEventsInternals {
  _resolve(
    type: 'emit' | 'parallel',
    args: unknown[],
  ): readonly [thisArg: unknown, callbacks: readonly CordisEventCallback[], eventName: unknown]
}

interface ContextFilterTarget {
  readonly [Context.filter]?: (targetCtx: Context) => boolean
}

function resolveContextFilter(
  filterTarget: unknown,
): ((targetCtx: Context) => boolean) | undefined {
  if (
    filterTarget === null ||
    (typeof filterTarget !== 'object' && typeof filterTarget !== 'function')
  ) {
    return undefined
  }
  const candidate = (filterTarget as ContextFilterTarget)[Context.filter]
  return typeof candidate === 'function' ? candidate : undefined
}

function isEventHookMatched(
  hook: Hook,
  filterTarget: unknown,
  filter: ((targetCtx: Context) => boolean) | undefined,
): boolean {
  if (hook.ctx.fiber.uid === null) return false
  if (hook.global || !filter) return true
  return Boolean(filter.call(filterTarget, hook.ctx))
}

/**
 * Collect active event listener callbacks registered for `eventName` on `ctx` in exact
 * dispatch order while respecting Cordis fiber liveness, `global: true` listeners, and
 * `[Context.filter]` scope isolation.
 *
 * Encapsulates Cordis `events._hooks` access strictly inside L0 `@elysia-ai/kernel` so
 * higher layers never reflect on private Cordis internals (Red Line 1).
 *
 * @typeParam K - Event key declared on Cordis {@link Events}.
 * @param ctx - Active Cordis {@link Context} hosting the event registry.
 * @param eventName - Target event key to resolve active callbacks for.
 * @param thisArg - Optional dispatch receiver carrying `[Context.filter]` (defaults to `ctx`).
 * @returns Frozen ordered snapshot of matching event listener callbacks.
 */
export function collectEventCallbacks<K extends keyof Events>(
  ctx: Context,
  eventName: K,
  thisArg?: unknown,
): readonly Events[K][] {
  const hooks = ctx.events._hooks[eventName]
  if (!hooks || hooks.length === 0) {
    return Object.freeze([])
  }
  const filterTarget = thisArg ?? ctx
  const filter = resolveContextFilter(filterTarget)
  const callbacks: Events[K][] = []
  for (const hook of hooks) {
    if (isEventHookMatched(hook, filterTarget, filter)) {
      callbacks.push(hook.callback as Events[K])
    }
  }
  return Object.freeze(callbacks)
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  )
}

function formatEventName(eventName: unknown): string {
  return typeof eventName === 'symbol' ? eventName.toString() : String(eventName)
}

function logEventListenerError(root: Context, eventName: unknown, error: unknown): void {
  root
    .logger(KERNEL_EVENTS_LOGGER_SCOPE)
    .error({ err: error, event: formatEventName(eventName) }, 'event listener error isolated')
}

function invokeIsolatedListener(
  root: Context,
  eventName: unknown,
  callback: CordisEventCallback,
  thisArg: unknown,
  args: readonly unknown[],
): void {
  let result: unknown
  try {
    result = Reflect.apply(callback, thisArg, args)
  } catch (error: unknown) {
    logEventListenerError(root, eventName, error)
    return
  }
  if (!isPromiseLike(result)) return
  void Promise.resolve(result).catch((error: unknown) => {
    logEventListenerError(root, eventName, error)
  })
}

const INTERNAL_EVENT_PREFIX = 'internal/'

function isInternalCordisEvent(eventName: unknown): boolean {
  return typeof eventName === 'string' && eventName.startsWith(INTERNAL_EVENT_PREFIX)
}

async function invokeIsolatedParallelListener(
  root: Context,
  eventName: unknown,
  callback: CordisEventCallback,
  thisArg: unknown,
  args: readonly unknown[],
): Promise<void> {
  try {
    await Reflect.apply(callback, thisArg, args)
  } catch (error: unknown) {
    logEventListenerError(root, eventName, error)
  }
}

function installEventEmitIsolation(root: Context): void {
  const isolatedEmit = function (this: CordisEventsInternals, ...args: unknown[]): void {
    const [thisArg, callbacks, eventName] = this._resolve('emit', args)
    if (eventName === INTERNAL_PLUGIN_EVENT) {
      for (const callback of callbacks) {
        Reflect.apply(callback, thisArg, args)
      }
      return
    }
    for (const callback of callbacks) {
      invokeIsolatedListener(root, eventName, callback, thisArg, args)
    }
  }

  const isolatedParallel = async function (
    this: CordisEventsInternals,
    ...args: unknown[]
  ): Promise<void> {
    const [thisArg, callbacks, eventName] = this._resolve('parallel', args)
    if (isInternalCordisEvent(eventName)) {
      await Promise.all(callbacks.map((callback) => Reflect.apply(callback, thisArg, args)))
      return
    }
    await Promise.all(
      callbacks.map((callback) =>
        invokeIsolatedParallelListener(root, eventName, callback, thisArg, args),
      ),
    )
  }

  Object.defineProperty(root.events, 'emit', {
    value: isolatedEmit,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(root.events, 'parallel', {
    value: isolatedParallel,
    configurable: true,
    writable: true,
  })
}

function createInactiveEffectError(message: string, cause?: unknown): ElysiaError {
  return new ElysiaError({
    code: KernelErrorCode.INACTIVE_EFFECT,
    domain: ErrorDomain.KERNEL,
    message,
    httpStatus: HTTP_STATUS_INTERNAL_ERROR,
    retryable: false,
    cause,
  })
}

function translateCordisLifecycleError(error: unknown): unknown {
  if (error instanceof CordisError && error.code === CORDIS_INACTIVE_EFFECT_CODE) {
    return createInactiveEffectError(error.message, error)
  }
  return error
}

function guardLifecycleMethod<TTarget extends object, TKey extends keyof TTarget>(
  target: TTarget,
  methodKey: TKey,
  shutdownMessage: string,
  isShuttingDown: () => boolean,
): void {
  const originalMethod = target[methodKey]
  if (typeof originalMethod !== 'function') return

  const guardedMethod = function (this: TTarget, ...args: readonly unknown[]): unknown {
    if (isShuttingDown()) {
      throw createInactiveEffectError(shutdownMessage)
    }
    try {
      return Reflect.apply(originalMethod, this, args)
    } catch (error) {
      throw translateCordisLifecycleError(error)
    }
  }

  Object.defineProperty(target, methodKey, {
    value: guardedMethod,
    configurable: true,
    writable: true,
  })
}

function guardFiberEffect(fiber: Fiber, isShuttingDown: () => boolean): void {
  if (guardedFibers.has(fiber)) return
  guardedFibers.add(fiber)
  guardLifecycleMethod(fiber, 'effect', SHUTDOWN_EFFECT_MESSAGE, isShuttingDown)
}

function installKernelLifecycleGuards(
  root: Context,
  isShuttingDown: () => boolean,
  onFiberDisposed: (fiber: Fiber) => void,
): void {
  guardFiberEffect(root.fiber, isShuttingDown)

  // Register before wrapping events.on so every child fiber is guarded prior to apply().
  root.on('internal/plugin', (fiber: Fiber) => {
    if (fiber.uid !== null) {
      guardFiberEffect(fiber, isShuttingDown)
      return
    }
    onFiberDisposed(fiber)
  })

  guardLifecycleMethod(root.events, 'on', SHUTDOWN_LISTENER_MESSAGE, isShuttingDown)
  guardLifecycleMethod(root.registry, 'plugin', SHUTDOWN_PLUGIN_MESSAGE, isShuttingDown)
}

function attachKernelLogger(loggerService: LoggerService, loggerBridge: PinoLogBridge): void {
  // Replace Cordis's default raw in-memory buffer exporter so unredacted records are never retained.
  loggerService.exporters.clear()
  loggerService.exporter(loggerBridge.createCordisExporter())

  const originalInvoke = loggerService[symbols.invoke]
  const wrappedInvoke = function (this: LoggerService, name?: string): Logger {
    const cordisLogger = Reflect.apply(originalInvoke, this, [name]) as Logger
    const fiberRef = cordisLogger.meta?.fiber as WeakRef<FiberAttribution> | undefined
    const scopedLogger = loggerBridge.createScopedLogger(cordisLogger.name, fiberRef)
    cordisLogger.trace = scopedLogger.trace
    cordisLogger.fatal = scopedLogger.fatal
    cordisLogger.child = scopedLogger.child
    return cordisLogger
  }

  Object.defineProperty(loggerService, symbols.invoke, {
    value: wrappedInvoke,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(loggerService, 'trace', {
    value: function (this: LoggerService, ...args: readonly unknown[]): void {
      this().trace(...args)
    },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(loggerService, 'fatal', {
    value: function (this: LoggerService, ...args: readonly unknown[]): void {
      this().fatal(...args)
    },
    configurable: true,
    writable: true,
  })
}

function createRootChildTracker(): RootChildTracker {
  const buckets: Record<RootChildGroup, Set<FiberHandle>> = {
    [RootChildGroup.CONTROL_PLANE]: new Set<FiberHandle>(),
    [RootChildGroup.DATABASE]: new Set<FiberHandle>(),
    [RootChildGroup.BUSINESS]: new Set<FiberHandle>(),
  }
  const fiberToGroup = new WeakMap<Fiber, RootChildGroup>()

  return {
    track(group: RootChildGroup, mountedFiber: FiberHandle): void {
      if (mountedFiber.uid === null) return
      buckets[group].add(mountedFiber)
      const baseFiber = Object.getPrototypeOf(mountedFiber) as Fiber
      fiberToGroup.set(baseFiber, group)
      fiberToGroup.set(mountedFiber, group)
    },
    untrack(fiber: Fiber): void {
      const group = fiberToGroup.get(fiber)
      if (group === undefined) return
      fiberToGroup.delete(fiber)
      for (const candidate of buckets[group]) {
        if (candidate === fiber || Object.getPrototypeOf(candidate) === fiber) {
          buckets[group].delete(candidate)
        }
      }
    },
    takeGroup(group: RootChildGroup): readonly FiberHandle[] {
      const bucket = buckets[group]
      if (bucket.size === 0) return []
      const snapshot = [...bucket]
      bucket.clear()
      return snapshot
    },
  }
}

/**
 * Define a strongly typed functional Elysia-AI plugin with zero decorators or runtime sugar.
 *
 * @param spec - Plugin metadata, optional Zod v4 `Config` schema, and `apply` entry.
 * @returns The same plugin definition preserving configuration type inference.
 */
export function definePlugin<TConfig = void>(
  spec: PluginDefinition<TConfig>,
): PluginDefinition<TConfig> {
  return spec
}

/**
 * Register strictly LIFO-ordered cleanup steps inside a single Cordis generator effect.
 *
 * Cordis disposes multiple top-level `ctx.effect` registrations concurrently via
 * `Promise.all`; folding dependent resources into one generator via `orderedEffect`
 * guarantees deterministic reverse serial rollback on failure or unload.
 *
 * @param ctx - Active Cordis {@link Context} owning the effect.
 * @param generatorFn - Sync generator yielding cleanup callbacks in acquisition order.
 * @param label - Optional diagnostic label visible in `fiber.getEffects()`.
 * @returns Idempotent synchronous/async dispose handle.
 */
export function orderedEffect(
  ctx: Context,
  generatorFn: () => Generator<AsyncDisposableFn, void, void>,
  label?: string,
): () => Promise<void>
/**
 * Register strictly LIFO-ordered cleanup steps inside a single Cordis async generator effect.
 *
 * @param ctx - Active Cordis {@link Context} owning the effect.
 * @param generatorFn - Async generator yielding cleanup callbacks in acquisition order.
 * @param label - Optional diagnostic label visible in `fiber.getEffects()`.
 * @returns Callable PromiseLike dispose handle resolving when setup completes.
 */
export function orderedEffect(
  ctx: Context,
  generatorFn: () => AsyncGenerator<AsyncDisposableFn, void, void>,
  label?: string,
): PromiseLike<() => Promise<void>> & (() => Promise<void>)
export function orderedEffect(
  ctx: Context,
  generatorFn: OrderedEffectGenerator,
  label?: string,
): unknown {
  return ctx.effect(generatorFn, label)
}

interface SwitchableOtelBridge extends OtelBridge {
  replace(nextBridge: OtelBridge): Promise<void>
}

function createSwitchableOtelBridge(initial: OtelBridge): SwitchableOtelBridge {
  let current = initial
  return {
    get isEnabled(): boolean {
      return current.isEnabled
    },
    get tracer() {
      return current.tracer
    },
    getActiveSpanContext() {
      return current.getActiveSpanContext()
    },
    flush(): Promise<void> {
      return current.flush()
    },
    shutdown(): Promise<void> {
      return current.shutdown()
    },
    async replace(nextBridge: OtelBridge): Promise<void> {
      if (nextBridge === current) return
      const previous = current
      current = nextBridge
      if (previous.isEnabled) {
        await previous.shutdown().catch(() => undefined)
      }
    },
  }
}

interface KernelObservability {
  readonly redactor: SecretRedactor
  readonly logBuffer: LogRingBuffer
  readonly otelBridge: SwitchableOtelBridge
  readonly loggerBridge: PinoLogBridge
}

interface KernelHandleDeps {
  readonly root: Context
  readonly options: CreateKernelOptions
  readonly observability: KernelObservability
  readonly isShuttingDown: () => boolean
  readonly tracker: RootChildTracker
  readonly shutdown: (options?: ShutdownOptions) => Promise<ShutdownReport>
}

function reportLogSinkExportError(error: unknown, redactor: SecretRedactor): void {
  const rawMessage = error instanceof Error ? error.message : String(error)
  const safeMessage = redactor.redactString(rawMessage)
  try {
    process.stderr.write(
      `[elysia:logger] log sink write failed (file sink circuit tripped until reconfigured): ${safeMessage}\n`,
    )
  } catch {
    // Stderr itself is unavailable; ring buffer still retains logs.
  }
}

function createKernelObservability(options: CreateKernelOptions): KernelObservability {
  const redactor = createSecretRedactor()
  const logBuffer = createLogRingBuffer(options.ringBufferSize)
  const otelBridge = createSwitchableOtelBridge(options.otelBridge ?? createOtelBridge())
  const loggerBridge = createPinoLogBridge({
    level: options.logLevel,
    redactor,
    ringBuffer: logBuffer,
    otelBridge,
    prettyLogs: options.prettyLogs,
    destination: options.logDestination,
    onExportError: (error) => reportLogSinkExportError(error, redactor),
  })
  return { redactor, logBuffer, otelBridge, loggerBridge }
}

function buildKernelHandle(deps: KernelHandleDeps): KernelHandle {
  const deploymentId = deps.options.deploymentId ?? randomUUID()
  return Object.freeze({
    root: deps.root,
    deploymentId,
    rootDir: deps.options.rootDir,
    configPath: deps.options.configPath,
    isShuttingDown: deps.isShuttingDown,
    redactor: deps.observability.redactor,
    logBuffer: deps.observability.logBuffer,
    loggerBridge: deps.observability.loggerBridge,
    otelBridge: deps.observability.otelBridge,
    configureOtelBridge: (nextBridge: OtelBridge) =>
      deps.observability.otelBridge.replace(nextBridge),
    mountRootChild: <TConfig = unknown>(
      group: RootChildGroup,
      plugin: KernelPlugin<TConfig>,
      config?: TConfig | Record<string, unknown>,
    ): FiberHandle => {
      const mountedFiber = deps.root.registry.plugin(plugin as Plugin, config)
      deps.tracker.track(group, mountedFiber)
      return mountedFiber
    },
    shutdown: deps.shutdown,
  })
}

/**
 * Create an isolated Elysia-AI L0 kernel instance with two-layer secret redaction,
 * circular log buffer, Pino log bridge, V6 lifecycle error translation, and
 * reverse-order graceful shutdown.
 *
 * @param options - Deployment directory, logging, and optional telemetry configuration.
 * @returns Frozen {@link KernelHandle}.
 */
export function createKernel(options: CreateKernelOptions): KernelHandle {
  const root = new Context()
  const observability = createKernelObservability(options)
  const tracker = createRootChildTracker()
  let isShuttingDownFlag = false
  const isShuttingDown = (): boolean => isShuttingDownFlag

  attachKernelLogger(root.logger, observability.loggerBridge)
  installEventEmitIsolation(root)
  installKernelLifecycleGuards(root, isShuttingDown, (fiber) => tracker.untrack(fiber))

  const shutdown = createShutdownCoordinator({
    markShuttingDown: () => {
      isShuttingDownFlag = true
    },
    takeGroupFibers: (group: RootChildGroup) => tracker.takeGroup(group),
    flushObservability: async () => {
      await observability.loggerBridge.flush()
      await observability.otelBridge.shutdown()
    },
  })

  return buildKernelHandle({ root, options, observability, isShuttingDown, tracker, shutdown })
}

/**
 * Mount a controlled root child fiber onto a {@link KernelHandle} under the given shutdown group.
 *
 * @param kernel - Target kernel handle created by {@link createKernel}.
 * @param group - Teardown group (`business`, `database`, or `control-plane`).
 * @param plugin - Functional plugin, plugin function, or `Service` class.
 * @param config - Optional configuration object passed to the plugin.
 * @returns Managed {@link FiberHandle} registered for reverse-order shutdown disposal.
 */
export function mountRootChild<TConfig = unknown>(
  kernel: KernelHandle,
  group: RootChildGroup,
  plugin: KernelPlugin<TConfig>,
  config?: TConfig | Record<string, unknown>,
): FiberHandle {
  return kernel.mountRootChild(group, plugin, config)
}

export { Context, CordisError, Fiber, Service, ValidationError }
