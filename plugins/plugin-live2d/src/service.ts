/**
 * Database-free Live2D avatar renderer and interaction service (`Live2dService` / `ctx.live2d`).
 *
 * Coordinates the managed/attached native `elysia-live2d-executor`, untrusted model package
 * security validation, fixed-order reconnect resynchronization, four isolated optional
 * sub-plugins (`audio`, `commands`, `agent`, `webui`), and debounced L0 silent configuration
 * writeback with strict echo suppression.
 */

import { randomBytes } from 'node:crypto'
import {
  type ConfigReconciledEvent,
  type Context,
  definePlugin,
  isJsonValueEqual,
  isPlainRecord,
  type PluginDefinition,
  Service,
} from '@elysia-ai/kernel'
import { createLive2dAgentAddon } from './addons/agent-addon.ts'
import { createLive2dAudioAddon } from './addons/audio-addon.ts'
import { createLive2dCommandsAddon } from './addons/commands-addon.ts'
import { createLive2dPermissionsAddon } from './addons/permissions-addon.ts'
import { createLive2dWebuiAddon } from './addons/webui-addon.ts'
import {
  createLive2dError,
  formatLive2dErrorMessage,
  LIVE2D_EVENT_EXECUTOR_ERROR,
  LIVE2D_EVENT_EXECUTOR_STATE,
  LIVE2D_EVENT_MODEL_LOADED,
  LIVE2D_EVENT_STAGE_CHANGED,
  LIVE2D_EVENT_WINDOW_MOVED,
  LIVE2D_SERVICE_KEY,
  Live2dBgMode,
  type Live2dDisplayPayload,
  Live2dErrorCode,
  type Live2dExecutorErrorEvent,
  Live2dExecutorState,
  type Live2dExecutorStateEvent,
  type Live2dExtraAssetConfig,
  type Live2dLoadModelResult,
  type Live2dModelSnapshot,
  type Live2dParametersSnapshot,
  type Live2dPlayMotionOptions,
  Live2dPluginConfig,
  type Live2dPluginConfigInput,
  type Live2dServiceApi,
  type Live2dStageChangedEvent,
  type Live2dStageConfig,
  type Live2dTransformConfig,
  type Live2dWindowConfig,
  type Live2dWindowMovedEvent,
  parseStagePatch,
  parseTransformPatch,
  parseWindowPatch,
  resolveConfiguredDirectory,
} from './config.ts'
import {
  type ConfigWritebackFlushResult,
  findLive2dEntryIndex,
  LIVE2D_SILENT_WRITEBACK_ACTOR,
  Live2dConfigWritebackCoordinator,
} from './config-writeback.ts'
import {
  type ModelValidationLimits,
  scanModelsDirectory,
  validateExtraModelAsset,
  validateModelPackage,
  validateStageBackgroundImage,
} from './model-validator.ts'
import {
  type Live2dPortProbeFn,
  Live2dProcessManager,
  type Live2dProcessSpawnFn,
} from './process-manager.ts'
import { type Live2dHelloInfo, Live2dRpcClient, Live2dRpcMethod } from './rpc-client.ts'

const LIVE2D_LOGGER_SCOPE = 'plugin-live2d'
const LIVE2D_SERVICE_EFFECT_LABEL = 'plugin-live2d:service'
const LIVE2D_EXECUTOR_SECRET_KEY = 'live2d.executor_token'
const CONFIG_RECONCILED_EVENT = 'config/reconciled' as const
const GENERATED_TOKEN_BYTES = 24
const MIN_MOUTH_OPEN_Y = 0
const MAX_MOUTH_OPEN_Y = 1
const EXECUTOR_OFFLINE_ERROR = 'executor-offline'
const HTTP_URL_SCHEME = 'http://'
const HTTPS_URL_SCHEME = 'https://'
const ENTRIES_POINTER_ROOT = '/entries'
const CONFIG_POINTER_SEGMENT = 'config'
const WINDOW_SECTION_KEY = 'window'
const STAGE_SECTION_KEY = 'stage'
const TRANSFORM_SECTION_KEY = 'transform'

/**
 * Optional runtime overrides accepted by {@link Live2dService} and {@link createLive2dPlugin}
 * for deterministic tests, custom workspace paths, or headless native execution.
 */
export interface Live2dServiceRuntimeOptions {
  /** Workspace root directory used to resolve relative `modelsDir` and `stageBackgroundDir`. */
  readonly rootDir?: string
  /** Optional explicit `entries[i].id` for targeted silent L0 config writebacks. */
  readonly entryId?: string
  /** Loopback host override (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** When `true`, passes `--headless` when spawning `elysia-live2d-executor`. */
  readonly isHeadless?: boolean
  /** Per-call RPC timeout override in milliseconds. */
  readonly rpcTimeoutMs?: number
  /** Handshake timeout override in milliseconds. */
  readonly handshakeTimeoutMs?: number
  /** Periodic `system.ping` heartbeat interval override in milliseconds. */
  readonly heartbeatIntervalMs?: number
  /** Per-ping timeout override in milliseconds. */
  readonly heartbeatTimeoutMs?: number
  /** Consecutive ping failure threshold override. */
  readonly maxConsecutivePingFailures?: number
  /** Managed startup port probe interval override in milliseconds. */
  readonly probeIntervalMs?: number
  /** Managed startup timeout override in milliseconds. */
  readonly startupTimeoutMs?: number
  /** Graceful shutdown timeout override in milliseconds. */
  readonly shutdownTimeoutMs?: number
  /** Crash recovery initial backoff delay override in milliseconds. */
  readonly reconnectBaseDelayMs?: number
  /** Crash recovery maximum backoff ceiling override in milliseconds. */
  readonly reconnectMaxDelayMs?: number
  /** Silent config writeback debounce window override in milliseconds. */
  readonly writebackDebounceMs?: number
  /** Lip-sync minimum dispatch interval override in milliseconds. */
  readonly lipSyncMinIntervalMs?: number
  /** Lip-sync delta threshold override. */
  readonly lipSyncDeltaThreshold?: number
  /** Lip-sync silence hold watchdog override in milliseconds. */
  readonly lipSyncSilenceHoldMs?: number
  /** Optional custom model package resource caps. */
  readonly modelValidationLimits?: Partial<ModelValidationLimits>
  /** Injectable TCP port probe hook. */
  readonly probePort?: Live2dPortProbeFn
  /** Injectable child-process spawn hook. */
  readonly spawnProcess?: Live2dProcessSpawnFn
  /** Injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface MutableLive2dModelState {
  isLoaded: boolean
  path: string
  expressions: readonly string[]
  motions: readonly string[]
  currentExpression: string | null
  activeMotion: string
  mouthOpenY: number
  fps: number
  features: readonly string[]
  diagnostics: readonly string[]
}

function toStringList(rawValue: unknown): readonly string[] {
  if (!Array.isArray(rawValue)) return Object.freeze([])
  return Object.freeze(rawValue.filter((entry): entry is string => typeof entry === 'string'))
}

function mergeUniqueStrings(
  first: readonly string[],
  second: readonly string[],
): readonly string[] {
  return Object.freeze([...new Set([...first, ...second])])
}

function clampMouthOpenY(value: number): number {
  if (!Number.isFinite(value)) return MIN_MOUTH_OPEN_Y
  return Math.max(MIN_MOUTH_OPEN_Y, Math.min(MAX_MOUTH_OPEN_Y, value))
}

function hasPointerTargetingSection(
  changedPointers: readonly string[],
  entryIndex: number,
  sectionKey: string,
): boolean {
  const entryPrefix = `${ENTRIES_POINTER_ROOT}/${String(entryIndex)}`
  const configPrefix = `${entryPrefix}/${CONFIG_POINTER_SEGMENT}`
  const sectionPrefix = `${configPrefix}/${sectionKey}`
  const sectionSlashPrefix = `${sectionPrefix}/`

  return changedPointers.some(
    (pointer) =>
      pointer === ENTRIES_POINTER_ROOT ||
      pointer === entryPrefix ||
      pointer === configPrefix ||
      pointer === sectionPrefix ||
      pointer.startsWith(sectionSlashPrefix),
  )
}

function buildWebuiUrlFromSnapshot(ctx: Context): string {
  const webui = ctx.config.getSnapshot().data.webui
  if (!webui.enabled) return ''
  const scheme = webui.tls !== undefined ? HTTPS_URL_SCHEME : HTTP_URL_SCHEME
  return `${scheme}${webui.host}:${String(webui.port)}`
}

function applyExecutorSnapshotFields(
  target: MutableLive2dModelState,
  rawSnapshot: unknown,
  extraDiagnostics: readonly string[],
): void {
  if (!isPlainRecord(rawSnapshot)) return
  if (typeof rawSnapshot.loaded === 'boolean') target.isLoaded = rawSnapshot.loaded
  if (typeof rawSnapshot.path === 'string') target.path = rawSnapshot.path
  if (Array.isArray(rawSnapshot.expressions))
    target.expressions = toStringList(rawSnapshot.expressions)
  if (Array.isArray(rawSnapshot.motions)) target.motions = toStringList(rawSnapshot.motions)
  if (typeof rawSnapshot.currentExpression === 'string' || rawSnapshot.currentExpression === null) {
    target.currentExpression = rawSnapshot.currentExpression
  }
  if (typeof rawSnapshot.activeMotion === 'string') target.activeMotion = rawSnapshot.activeMotion
  if (typeof rawSnapshot.fps === 'number' && Number.isFinite(rawSnapshot.fps)) {
    target.fps = rawSnapshot.fps
  }
  if (Array.isArray(rawSnapshot.features)) target.features = toStringList(rawSnapshot.features)
  const remoteDiagnostics = toStringList(rawSnapshot.diagnostics)
  target.diagnostics = mergeUniqueStrings(extraDiagnostics, remoteDiagnostics)
}

/**
 * Authoritative L6 database-free Live2D avatar service registered on `ctx.live2d`.
 *
 * Strong dependency is strictly `['config']` with zero database tables and zero hard
 * coupling to `audio`, `commands`, `agent`, or `webui` (each mounts independently as an
 * isolated optional Cordis child plugin).
 */
export class Live2dService extends Service implements Live2dServiceApi {
  /** Authoritative Cordis service key mounted at `ctx.live2d`. */
  static readonly provide = LIVE2D_SERVICE_KEY
  /** Strong dependency ensuring `ctx.config` is `ACTIVE` before startup (0 DB tables). */
  static readonly inject = ['config'] as const
  /** Synchronous Zod v4 plugin configuration schema. */
  static readonly Config = Live2dPluginConfig

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly serviceCtx: Context
  private readonly runtimeOptions: Live2dServiceRuntimeOptions
  private readonly resolvedModelsDir: string
  private readonly resolvedStageBgDir: string

  private config: Live2dPluginConfig
  private activeCanonicalModelRoot: string | null = null
  private modelState: MutableLive2dModelState
  private transformState: Live2dTransformConfig
  private stageState: Live2dStageConfig
  private windowState: Live2dWindowConfig
  private rpcClient: Live2dRpcClient | null = null
  private processManager: Live2dProcessManager | null = null
  private writebackCoordinator: Live2dConfigWritebackCoordinator | null = null
  private cachedResolvedEntryId: string | undefined = undefined

  /**
   * Construct a new {@link Live2dService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context with `config` injected.
   * @param rawConfig - Plugin configuration validated via {@link Live2dPluginConfig}.
   * @param runtimeOptions - Optional workspace path, timer, and process hook overrides.
   */
  constructor(
    ctx: Context,
    rawConfig?: Live2dPluginConfigInput,
    runtimeOptions?: Live2dServiceRuntimeOptions,
  ) {
    super(ctx, Live2dService.provide)
    this.serviceCtx = ctx
    this.runtimeOptions = runtimeOptions ?? {}
    this.config = Live2dPluginConfig.parse(rawConfig ?? {})

    const rootDir = this.runtimeOptions.rootDir ?? process.cwd()
    this.resolvedModelsDir = resolveConfiguredDirectory(this.config.modelsDir, rootDir)
    this.resolvedStageBgDir = resolveConfiguredDirectory(this.config.stageBackgroundDir, rootDir)
    this.transformState = { ...this.config.transform }
    this.stageState = { ...this.config.stage }
    this.windowState = { ...this.config.window }
    this.modelState = {
      isLoaded: false,
      path: this.config.activeModelPath,
      expressions: Object.freeze([]),
      motions: Object.freeze([]),
      currentExpression: null,
      activeMotion: '',
      mouthOpenY: MIN_MOUTH_OPEN_Y,
      fps: 0,
      features: Object.freeze([]),
      diagnostics: Object.freeze([]),
    }
  }

  /** Whether the WS JSON-RPC 2.0 session with `elysia-live2d-executor` is currently online. */
  get connected(): boolean {
    return this.rpcClient?.isConnected ?? false
  }

  /**
   * Start the managed/attached Live2D executor, mount the 4 isolated optional sub-plugins,
   * subscribe to echo-guarded config reconciliation, and register cleanup on `serviceCtx.effect`.
   */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.effect(async () => {
      const token = this.resolveExecutorToken()
      const writeback = this.createWritebackCoordinator()
      const rpcClient = this.createRpcClient(token)
      const processManager = this.createProcessManager(token, rpcClient)
      this.writebackCoordinator = writeback
      this.rpcClient = rpcClient
      this.processManager = processManager

      try {
        await processManager.start()
      } catch (error: unknown) {
        writeback.dispose()
        this.writebackCoordinator = null
        this.rpcClient = null
        this.processManager = null
        throw error
      }

      const detachConfigListener = this.serviceCtx.on(CONFIG_RECONCILED_EVENT, (event) => {
        void this.reconcileExternalConfigChange(event)
      })
      this.mountOptionalAddons()
      this.serviceCtx
        .logger(LIVE2D_LOGGER_SCOPE)
        .info({ port: this.config.port, mode: this.config.mode }, 'live2d executor service online')

      return async () => {
        detachConfigListener()
        writeback.dispose()
        await processManager.stop()
        this.resetRuntimeConnectionState()
        this.writebackCoordinator = null
        this.rpcClient = null
        this.processManager = null
      }
    }, LIVE2D_SERVICE_EFFECT_LABEL)
  }

  /** Return an immutable snapshot of the active Live2D model and negotiated capabilities. */
  getStatus(): Live2dModelSnapshot {
    return Object.freeze({
      loaded: this.modelState.isLoaded,
      path: this.modelState.path,
      expressions: this.modelState.expressions,
      motions: this.modelState.motions,
      currentExpression: this.modelState.currentExpression,
      fps: this.modelState.fps,
      features: this.modelState.features,
      diagnostics: this.modelState.diagnostics,
    })
  }

  /** Return a full immutable parameter snapshot (model, transform, stage, window, emotions). */
  getParametersSnapshot(): Live2dParametersSnapshot {
    return Object.freeze({
      connected: this.connected,
      model: this.getStatus(),
      activeMotion: this.modelState.activeMotion,
      mouthOpenY: this.modelState.mouthOpenY,
      transform: Object.freeze({ ...this.transformState }),
      stage: Object.freeze({ ...this.stageState }),
      window: Object.freeze({ ...this.windowState }),
      emotionKeys: Object.freeze(Object.keys(this.config.emotionMap)),
    })
  }

  /**
   * Validate an untrusted `.model3.json` package locally for path/resource safety, then load it
   * on the native executor.
   *
   * @param relativePath - Relative path to `.model3.json` inside `modelsDir`.
   * @returns Structured outcome containing `ok`, tolerable `diagnostics`, and optional `error`.
   */
  async loadModel(relativePath: string): Promise<Live2dLoadModelResult> {
    const validation = await validateModelPackage(
      this.resolvedModelsDir,
      relativePath,
      this.runtimeOptions.modelValidationLimits,
    )
    if (!validation.isOk) {
      this.serviceCtx
        .logger(LIVE2D_LOGGER_SCOPE)
        .warn(
          { relativePath, errorKind: validation.errorKind, errorCode: validation.errorCode },
          validation.errorMessage,
        )
      return Object.freeze({
        ok: false,
        diagnostics: Object.freeze([]),
        error: validation.errorMessage,
      })
    }

    const rpcClient = this.rpcClient
    if (rpcClient === null || !rpcClient.isConnected) {
      return Object.freeze({
        ok: false,
        diagnostics: validation.package.diagnostics,
        error: EXECUTOR_OFFLINE_ERROR,
      })
    }

    try {
      const rawReply = await rpcClient.call(Live2dRpcMethod.LIVE2D_LOAD, {
        path: validation.package.relativeModelPath,
      })
      this.commitLoadedModel(
        validation.package.canonicalModelRoot,
        validation.package.relativeModelPath,
        validation.package.diagnostics,
        rawReply,
      )
      return Object.freeze({ ok: true, diagnostics: this.modelState.diagnostics })
    } catch (error: unknown) {
      return Object.freeze({
        ok: false,
        diagnostics: validation.package.diagnostics,
        error: formatLive2dErrorMessage(error),
      })
    }
  }

  /** Reload the currently active model package and replay configured extra assets. */
  async reloadModel(): Promise<void> {
    const targetPath =
      this.modelState.path.length > 0 ? this.modelState.path : this.config.activeModelPath
    if (targetPath.length === 0) return

    const outcome = await this.loadModel(targetPath)
    if (!outcome.ok) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_MODEL,
        message: outcome.error ?? `Failed to reload Live2D model "${targetPath}"`,
        details: { path: targetPath },
      })
    }
    await this.replayConfiguredExtraAssets()
  }

  /** List all safe `.model3.json` packages inside `modelsDir`. */
  async listModels(): Promise<readonly string[]> {
    const rpcClient = this.rpcClient
    if (rpcClient?.isConnected) {
      const reply = await rpcClient.call(Live2dRpcMethod.LIVE2D_LIST, {})
      if (isPlainRecord(reply) && Array.isArray(reply.models)) {
        return toStringList(reply.models)
      }
    }
    return scanModelsDirectory(this.resolvedModelsDir)
  }

  /**
   * Inject an extra expression or motion JSON file relative to the active model directory.
   *
   * @param asset - Extra resource descriptor specifying `type`, `file`, and optional `name`/`group`.
   */
  async loadExtra(asset: Live2dExtraAssetConfig): Promise<void> {
    if (this.activeCanonicalModelRoot === null) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_MODEL,
        message: 'Cannot load extra Live2D resource before a model is loaded',
      })
    }

    const check = await validateExtraModelAsset(this.activeCanonicalModelRoot, asset.file)
    if (!check.isOk) {
      throw createLive2dError({
        code: check.errorCode,
        message: check.errorMessage,
        details: { file: asset.file, type: asset.type },
      })
    }

    const params: Record<string, unknown> = { type: asset.type, file: asset.file }
    if (asset.name !== undefined) params.name = asset.name
    if (asset.group !== undefined) params.group = asset.group

    const reply = await this.requireRpcClient().call(Live2dRpcMethod.LIVE2D_LOAD_EXTRA, params)
    if (isPlainRecord(reply)) {
      if (Array.isArray(reply.expressions)) {
        this.modelState.expressions = toStringList(reply.expressions)
      }
      if (Array.isArray(reply.motions)) {
        this.modelState.motions = toStringList(reply.motions)
      }
    }
  }

  /** Activate a loaded Live2D expression by name. */
  async setExpression(name: string): Promise<void> {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_ARGUMENT,
        message: 'Expression name must be a non-empty string',
      })
    }
    await this.requireRpcClient().call(Live2dRpcMethod.LIVE2D_EXPRESSION, { name: trimmed })
    this.modelState.currentExpression = trimmed
  }

  /** Reset the active Live2D expression back to neutral default. */
  async resetExpression(): Promise<void> {
    await this.requireRpcClient().call(Live2dRpcMethod.LIVE2D_RESET_EXPRESSION, {})
    this.modelState.currentExpression = null
  }

  /** Trigger a loaded Live2D motion preferring `name`, with optional `group`/`index` fallback. */
  async playMotion(name: string, options?: Live2dPlayMotionOptions): Promise<void> {
    const trimmedName = name.trim()
    const trimmedGroup = options?.group?.trim() ?? ''
    if (trimmedName.length === 0 && trimmedGroup.length === 0) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_ARGUMENT,
        message: 'playMotion requires a non-empty motion name or group',
      })
    }

    const params: Record<string, unknown> = {}
    if (trimmedName.length > 0) params.name = trimmedName
    if (trimmedGroup.length > 0) params.group = trimmedGroup
    if (options?.index !== undefined) params.index = options.index

    const reply = await this.requireRpcClient().call(Live2dRpcMethod.LIVE2D_MOTION, params)
    this.modelState.activeMotion =
      isPlainRecord(reply) && typeof reply.motion === 'string'
        ? reply.motion
        : trimmedName || trimmedGroup
  }

  /**
   * Apply a semantic emotion key through `config.emotionMap`, falling back to a direct
   * expression match when the loaded model exposes an expression with the same name.
   *
   * @param emotionKey - Semantic emotion key (e.g. `'happy'`, `'blush'`).
   */
  async applyEmotion(emotionKey: string): Promise<void> {
    const trimmedKey = emotionKey.trim()
    if (trimmedKey.length === 0) return

    const mapping = this.config.emotionMap[trimmedKey]
    if (mapping !== undefined) {
      if (mapping.expression !== undefined) await this.setExpression(mapping.expression)
      if (mapping.motion !== undefined) await this.playMotion(mapping.motion)
      return
    }
    if (this.modelState.expressions.includes(trimmedKey)) {
      await this.setExpression(trimmedKey)
    }
  }

  /** Switch avatar costume by applying the corresponding costume expression. */
  async switchCostume(expressionName: string): Promise<void> {
    await this.setExpression(expressionName)
  }

  /** Render lightweight subtitle text over the Live2D renderer window. */
  async showDisplay(payload: Live2dDisplayPayload): Promise<void> {
    if (
      payload.durationMs !== undefined &&
      (!Number.isInteger(payload.durationMs) || payload.durationMs < 0)
    ) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_ARGUMENT,
        message: 'display.show durationMs must be a non-negative integer',
      })
    }

    const params: Record<string, unknown> = { text: payload.text }
    if (payload.style !== undefined) params.style = payload.style
    if (payload.emotion !== undefined) params.emotion = payload.emotion
    if (payload.durationMs !== undefined) params.durationMs = payload.durationMs
    await this.requireRpcClient().call(Live2dRpcMethod.DISPLAY_SHOW, params)
  }

  /** Lock or unlock desktop window interaction and stage dragging. */
  async setLocked(isLocked: boolean): Promise<void> {
    await this.requireRpcClient().call(Live2dRpcMethod.LIVE2D_LOCK, { locked: isLocked })
    this.windowState = { ...this.windowState, locked: isLocked }
  }

  /** Apply a partial stage physics and background patch to the executor. */
  async applyStage(patch: Partial<Live2dStageConfig>): Promise<void> {
    const validated = parseStagePatch(patch)
    if (Object.keys(validated).length === 0) return

    const nextBgImage = validated.bgImage ?? this.stageState.bgImage
    const hasExplicitBgImage = validated.bgImage !== undefined && validated.bgImage.length > 0
    const isEnteringImageMode = validated.bgMode === Live2dBgMode.IMAGE && nextBgImage.length > 0
    if (hasExplicitBgImage || isEnteringImageMode) {
      const bgCheck = await validateStageBackgroundImage(this.resolvedStageBgDir, nextBgImage)
      if (!bgCheck.isOk) {
        throw createLive2dError({
          code: bgCheck.errorCode,
          message: bgCheck.errorMessage,
          details: { bgImage: nextBgImage },
        })
      }
    }

    await this.requireRpcClient().call(Live2dRpcMethod.LIVE2D_SET_STAGE, validated)
    this.stageState = { ...this.stageState, ...validated }
  }

  /** Apply a partial 2D affine scale/offset model transform patch to the executor. */
  async applyTransform(patch: Partial<Live2dTransformConfig>): Promise<void> {
    const validated = parseTransformPatch(patch)
    if (Object.keys(validated).length === 0) return

    await this.requireRpcClient().call(Live2dRpcMethod.LIVE2D_TRANSFORM, validated)
    this.transformState = { ...this.transformState, ...validated }
  }

  /** Apply a partial desktop window geometry/compositor patch to the executor. */
  async applyWindow(patch: Partial<Live2dWindowConfig>): Promise<void> {
    const validated = parseWindowPatch(patch)
    if (Object.keys(validated).length === 0) return

    await this.requireRpcClient().call(Live2dRpcMethod.WINDOW_APPLY, validated)
    this.windowState = { ...this.windowState, ...validated }
  }

  /**
   * Dispatch a lightweight one-way `live2d.lipSync` mouth openness notification (`0..1`).
   *
   * @param mouthOpenY - Normalized mouth openness value clamped to `[0, 1]`.
   */
  sendLipSync(mouthOpenY: number): void {
    const clamped = clampMouthOpenY(mouthOpenY)
    this.modelState.mouthOpenY = clamped
    this.rpcClient?.sendNotification(Live2dRpcMethod.LIVE2D_LIP_SYNC, { mouthOpenY: clamped })
  }

  /**
   * Flush any buffered debounced silent config writeback edits immediately.
   *
   * @returns Outcome describing whether edits were committed to `ctx.config`.
   */
  async flushSilentWriteback(): Promise<ConfigWritebackFlushResult> {
    if (this.writebackCoordinator === null) return { isWritten: false, editCount: 0 }
    return this.writebackCoordinator.flushNow()
  }

  private resolveExecutorToken(): string {
    if (this.config.token !== undefined && this.config.token.length > 0) {
      return this.config.token
    }
    const secretToken = this.serviceCtx.config.getSecret(LIVE2D_EXECUTOR_SECRET_KEY)
    if (secretToken !== undefined && secretToken.length > 0) {
      return secretToken
    }
    return randomBytes(GENERATED_TOKEN_BYTES).toString('base64url')
  }

  private createWritebackCoordinator(): Live2dConfigWritebackCoordinator {
    return new Live2dConfigWritebackCoordinator({
      configService: this.serviceCtx.config,
      entryId: this.runtimeOptions.entryId,
      resolveEntryId: () => this.resolveInstanceEntryId(),
      instancePort: this.config.port,
      debounceMs: this.runtimeOptions.writebackDebounceMs,
      onWriteError: (message, error) => {
        this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE).warn({ err: error }, message)
      },
    })
  }

  private resolveInstanceEntryId(): string | undefined {
    const explicit = this.runtimeOptions.entryId?.trim()
    if (explicit !== undefined && explicit.length > 0) return explicit
    if (this.cachedResolvedEntryId !== undefined) return this.cachedResolvedEntryId

    const loader = this.serviceCtx.get('loader', true) as
      | { getEntryFiberUid?(id: string): number | null }
      | undefined
    if (typeof loader?.getEntryFiberUid !== 'function') return undefined

    const ancestorFiberUids = new Set<number>()
    const visitedFibers = new Set<unknown>()
    let cursor = this.serviceCtx.fiber as
      | { readonly uid?: unknown; readonly parent?: { readonly fiber?: unknown } }
      | undefined
    while (cursor !== undefined && cursor !== null && !visitedFibers.has(cursor)) {
      visitedFibers.add(cursor)
      if (typeof cursor.uid === 'number') ancestorFiberUids.add(cursor.uid)
      cursor = cursor.parent?.fiber as
        | { readonly uid?: unknown; readonly parent?: { readonly fiber?: unknown } }
        | undefined
    }
    if (ancestorFiberUids.size === 0) return undefined

    const entries = this.serviceCtx.config.getSnapshot().data.entries
    for (const entry of entries) {
      const uid = loader.getEntryFiberUid(entry.id)
      if (uid !== null && ancestorFiberUids.has(uid)) {
        this.cachedResolvedEntryId = entry.id
        return entry.id
      }
    }
    return undefined
  }

  private createRpcClient(token: string): Live2dRpcClient {
    return new Live2dRpcClient({
      host: this.runtimeOptions.host,
      port: this.config.port,
      token,
      rpcTimeoutMs: this.runtimeOptions.rpcTimeoutMs,
      handshakeTimeoutMs: this.runtimeOptions.handshakeTimeoutMs,
      heartbeatIntervalMs: this.runtimeOptions.heartbeatIntervalMs,
      heartbeatTimeoutMs: this.runtimeOptions.heartbeatTimeoutMs,
      maxConsecutivePingFailures: this.runtimeOptions.maxConsecutivePingFailures,
      handlers: {
        onWindowMoved: (event) => this.applyRemoteWindowMoved(event),
        onStageChanged: (event) => this.applyRemoteStageChanged(event),
        onExecutorError: (event) => this.processExecutorError(event),
        onDisconnect: (reason) => {
          this.processManager?.notifyTransportDisconnected(reason)
        },
        onProtocolWarning: (message, details) => {
          this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE).warn(details ?? {}, message)
        },
      },
    })
  }

  private createProcessManager(token: string, rpcClient: Live2dRpcClient): Live2dProcessManager {
    return new Live2dProcessManager({
      mode: this.config.mode,
      executablePath: this.config.executablePath,
      host: this.runtimeOptions.host,
      port: this.config.port,
      token,
      modelsDir: this.resolvedModelsDir,
      stageBackgroundDir: this.resolvedStageBgDir,
      isHeadless: this.runtimeOptions.isHeadless,
      rpcClient,
      probeIntervalMs: this.runtimeOptions.probeIntervalMs,
      startupTimeoutMs: this.runtimeOptions.startupTimeoutMs,
      shutdownTimeoutMs: this.runtimeOptions.shutdownTimeoutMs,
      reconnectBaseDelayMs: this.runtimeOptions.reconnectBaseDelayMs,
      reconnectMaxDelayMs: this.runtimeOptions.reconnectMaxDelayMs,
      probePort: this.runtimeOptions.probePort,
      spawnProcess: this.runtimeOptions.spawnProcess,
      now: this.runtimeOptions.now,
      onStateChange: (event) => this.processExecutorStateChange(event),
      onOnline: (hello) => this.resyncAfterConnect(hello),
    })
  }

  private mountOptionalAddons(): void {
    // Mount child sub-plugins without awaiting so Live2dService publishes `ctx.live2d` immediately
    // and each addon activates/disposes independently as its optional peer arrives or leaves.
    this.serviceCtx.plugin(
      createLive2dAudioAddon({
        isEnabled: () => this.config.lipSyncEnabled,
        getGain: () => this.config.lipSyncGain,
        minIntervalMs: this.runtimeOptions.lipSyncMinIntervalMs,
        deltaThreshold: this.runtimeOptions.lipSyncDeltaThreshold,
        silenceHoldMs: this.runtimeOptions.lipSyncSilenceHoldMs,
        now: this.runtimeOptions.now,
      }),
    )
    this.serviceCtx.plugin(createLive2dPermissionsAddon())
    this.serviceCtx.plugin(createLive2dCommandsAddon())
    this.serviceCtx.plugin(createLive2dAgentAddon())
    this.serviceCtx.plugin(createLive2dWebuiAddon())
  }

  private async resyncAfterConnect(hello: Live2dHelloInfo): Promise<void> {
    this.modelState.features = hello.features
    const rpcClient = this.rpcClient
    if (rpcClient === null || !rpcClient.isConnected) return

    // Fixed resynchronization order per 63-plugin-live2d.md §5.1:
    // setEnv -> load -> loadExtra -> transform -> setStage -> window.apply
    try {
      await rpcClient.call(Live2dRpcMethod.LIVE2D_SET_ENV, {
        webuiUrl: buildWebuiUrlFromSnapshot(this.serviceCtx),
        bgDir: this.resolvedStageBgDir,
        modelsDir: this.resolvedModelsDir,
      })

      const targetModelPath =
        this.modelState.path.length > 0 ? this.modelState.path : this.config.activeModelPath
      if (targetModelPath.length > 0) {
        const loadOutcome = await this.loadModel(targetModelPath)
        if (loadOutcome.ok) await this.replayConfiguredExtraAssets()
      }

      await rpcClient.call(Live2dRpcMethod.LIVE2D_TRANSFORM, { ...this.transformState })
      await rpcClient.call(Live2dRpcMethod.LIVE2D_SET_STAGE, { ...this.stageState })
      await rpcClient.call(Live2dRpcMethod.WINDOW_APPLY, { ...this.windowState })
    } catch (error: unknown) {
      this.serviceCtx
        .logger(LIVE2D_LOGGER_SCOPE)
        .warn({ err: error }, 'failed during full Live2D state resynchronization after connect')
    }
  }

  private async replayConfiguredExtraAssets(): Promise<void> {
    for (const extraAsset of this.config.extraAssets) {
      try {
        await this.loadExtra(extraAsset)
      } catch (error: unknown) {
        this.serviceCtx
          .logger(LIVE2D_LOGGER_SCOPE)
          .warn({ err: error, file: extraAsset.file }, 'failed to inject extra Live2D resource')
      }
    }
  }

  private commitLoadedModel(
    canonicalModelRoot: string,
    relativePath: string,
    localDiagnostics: readonly string[],
    rawReply: unknown,
  ): void {
    this.activeCanonicalModelRoot = canonicalModelRoot
    this.modelState.isLoaded = true
    this.modelState.path = relativePath
    this.modelState.diagnostics = localDiagnostics
    if (isPlainRecord(rawReply)) {
      const extraDiag = mergeUniqueStrings(localDiagnostics, toStringList(rawReply.diagnostics))
      applyExecutorSnapshotFields(this.modelState, rawReply.live2d, extraDiag)
    }
    this.serviceCtx.emit(
      LIVE2D_EVENT_MODEL_LOADED,
      Object.freeze({ path: this.modelState.path, snapshot: this.getStatus() }),
    )
  }

  private applyRemoteWindowMoved(event: Live2dWindowMovedEvent): void {
    // Update local state & queue silent L0 writeback; strictly NEVER echo window.apply back.
    this.windowState = {
      ...this.windowState,
      ...(event.x !== undefined ? { x: event.x } : {}),
      ...(event.y !== undefined ? { y: event.y } : {}),
      ...(event.width !== undefined ? { width: event.width } : {}),
      ...(event.height !== undefined ? { height: event.height } : {}),
    }
    this.serviceCtx.emit(LIVE2D_EVENT_WINDOW_MOVED, event)
    this.writebackCoordinator?.queueWindowMoved(event)
  }

  private applyRemoteStageChanged(event: Live2dStageChangedEvent): void {
    // Update local state & queue silent L0 writeback; strictly NEVER echo setStage/transform back.
    if (event.stage !== undefined) {
      this.stageState = { ...this.stageState, ...event.stage }
    }
    if (event.transform !== undefined) {
      this.transformState = { ...this.transformState, ...event.transform }
    }
    this.serviceCtx.emit(LIVE2D_EVENT_STAGE_CHANGED, event)
    this.writebackCoordinator?.queueStageChanged(event)
  }

  private processExecutorError(event: Live2dExecutorErrorEvent): void {
    this.serviceCtx
      .logger(LIVE2D_LOGGER_SCOPE)
      .warn({ code: event.code, isFatal: event.isFatal }, event.message)
    this.serviceCtx.emit(LIVE2D_EVENT_EXECUTOR_ERROR, event)
  }

  private processExecutorStateChange(event: Live2dExecutorStateEvent): void {
    if (
      event.state === Live2dExecutorState.ERROR ||
      event.state === Live2dExecutorState.RECONNECTING ||
      event.state === Live2dExecutorState.STOPPED
    ) {
      this.resetRuntimeConnectionState()
    }
    this.serviceCtx.emit(LIVE2D_EVENT_EXECUTOR_STATE, event)
  }

  private async reconcileExternalConfigChange(event: ConfigReconciledEvent): Promise<void> {
    if (
      event.status !== 'applied' ||
      event.actor === LIVE2D_SILENT_WRITEBACK_ACTOR ||
      this.writebackCoordinator?.isSuppressingEcho === true
    ) {
      return
    }

    const entries = this.serviceCtx.config.getSnapshot().data.entries
    const entryIndex = findLive2dEntryIndex(entries, this.resolveInstanceEntryId(), {
      port: this.config.port,
    })
    if (entryIndex < 0) return

    const entry = entries[entryIndex]
    if (entry === undefined || !event.affectedEntryIds.includes(entry.id)) return

    const parsed = Live2dPluginConfig.safeParse(entry.config)
    if (!parsed.success) return

    const nextConfig = parsed.data
    this.config = nextConfig
    if (!this.connected) return

    await this.pushExternalConfigDiffs(nextConfig, entryIndex, event.changedPointers)
  }

  private async pushExternalConfigDiffs(
    nextConfig: Live2dPluginConfig,
    entryIndex: number,
    changedPointers: readonly string[],
  ): Promise<void> {
    const writeback = this.writebackCoordinator
    const shouldSyncWindow =
      hasPointerTargetingSection(changedPointers, entryIndex, WINDOW_SECTION_KEY) &&
      writeback?.hasPendingWindowEdits !== true &&
      !isJsonValueEqual(this.windowState, nextConfig.window)
    const shouldSyncStage =
      hasPointerTargetingSection(changedPointers, entryIndex, STAGE_SECTION_KEY) &&
      writeback?.hasPendingStageEdits !== true &&
      !isJsonValueEqual(this.stageState, nextConfig.stage)
    const shouldSyncTransform =
      hasPointerTargetingSection(changedPointers, entryIndex, TRANSFORM_SECTION_KEY) &&
      writeback?.hasPendingTransformEdits !== true &&
      !isJsonValueEqual(this.transformState, nextConfig.transform)

    try {
      if (shouldSyncWindow) await this.applyWindow(nextConfig.window)
      if (shouldSyncStage) await this.applyStage(nextConfig.stage)
      if (shouldSyncTransform) await this.applyTransform(nextConfig.transform)
    } catch (error: unknown) {
      this.serviceCtx
        .logger(LIVE2D_LOGGER_SCOPE)
        .warn({ err: error }, 'failed to apply external Live2D config changes to executor')
    }
  }

  private resetRuntimeConnectionState(): void {
    this.modelState.isLoaded = false
    this.modelState.fps = 0
    this.modelState.mouthOpenY = MIN_MOUTH_OPEN_Y
    this.modelState.currentExpression = null
    this.modelState.activeMotion = ''
    this.activeCanonicalModelRoot = null
  }

  private requireRpcClient(): Live2dRpcClient {
    if (this.rpcClient === null || !this.rpcClient.isConnected) {
      throw createLive2dError({
        code: Live2dErrorCode.EXECUTOR_UNAVAILABLE,
        message: 'Live2D executor is not connected',
      })
    }
    return this.rpcClient
  }
}

/**
 * Create a declarative Cordis {@link PluginDefinition} mounting {@link Live2dService}
 * with custom runtime options (workspace paths, headless mode, or deterministic test hooks).
 *
 * @param runtimeOptions - Optional workspace path, timer, and process hook overrides.
 * @returns Strongly typed {@link PluginDefinition} for `@elysia-ai/plugin-live2d`.
 */
export function createLive2dPlugin(
  runtimeOptions?: Live2dServiceRuntimeOptions,
): PluginDefinition<Live2dPluginConfig> {
  return definePlugin({
    name: LIVE2D_SERVICE_KEY,
    inject: Live2dService.inject,
    Config: Live2dPluginConfig,
    async apply(ctx: Context, config: Live2dPluginConfig): Promise<void> {
      class ConfiguredLive2dService extends Live2dService {
        constructor(serviceCtx: Context, serviceConfig: Live2dPluginConfig) {
          super(serviceCtx, serviceConfig, runtimeOptions)
        }
      }
      await ctx.plugin(ConfiguredLive2dService, config)
    },
  })
}
