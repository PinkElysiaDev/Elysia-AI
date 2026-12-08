/**
 * Dual-bus native audio service (`AudioService` / `ctx.audio`) for `@elysia-ai/plugin-audio`.
 *
 * Manages isolated `music` and `voice` buses over a managed or attached C++ audio
 * executor, smooth Auto-Ducking, strict `file://` allowlist path validation, pure
 * in-memory 30Hz level fan-out (`subscribeLevels`), and optional soft-probed WebUI
 * integration using `broadcastVolatile('audio.levels', frame)` without touching the
 * ordered control-plane ring buffer.
 */

import { randomBytes } from 'node:crypto'
import {
  type Context,
  type Disposable,
  definePlugin,
  ElysiaError,
  isPlainRecord,
  type PluginDefinition,
  Service,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  AUDIO_EVENT_ENDED,
  AUDIO_EVENT_EXECUTOR_STATE,
  AUDIO_EVENT_PROGRESS,
  AUDIO_SERVICE_KEY,
  AUDIO_VOLATILE_LEVELS_TOPIC,
  AudioChannel,
  type AudioChannelInput,
  type AudioChannelState,
  type AudioDeviceInfo,
  type AudioEndedEvent,
  AudioErrorCode,
  AudioExecutorState,
  type AudioExecutorStateEvent,
  type AudioLevelsFrame,
  type AudioPlayRequest,
  AudioPluginConfig,
  type AudioPluginConfigInput,
  type AudioProgressEvent,
  type AudioServiceApi,
  createAudioError,
  formatAudioErrorMessage,
  LEGACY_VOICE_CHANNEL_ALIAS,
  MAX_AUDIO_VOLUME,
  MIN_AUDIO_VOLUME,
  normalizeAudioChannel,
  resolveAllowedFileRoots,
  validateAudioSourceUrl,
  validateAudioVolume,
  validatePositionMs,
} from './config.ts'
import { AutoDuckingController } from './ducking.ts'
import { ExecutorProcessManager, type PortProbeFn, type ProcessSpawnFn } from './process-manager.ts'
import { AudioRpcClient, ExecutorRpcMethod, JSONRPC_METHOD_NOT_FOUND_CODE } from './rpc-client.ts'

const AUDIO_LOGGER_SCOPE = 'plugin-audio'
const AUDIO_SERVICE_EFFECT_LABEL = 'plugin-audio:service'
const AUDIO_LEVELS_EFFECT_LABEL = 'plugin-audio:levels-subscriber'
const AUDIO_EXECUTOR_SECRET_KEY = 'audio.executor_token'
const WEBUI_SERVICE_KEY = 'webui'
const GENERATED_TOKEN_BYTES = 24
const WEBUI_RPC_NAMESPACE = 'audio'
const WEBUI_RPC_ACCESS_OWNER = 'owner' as const
const WEBUI_RPC_ACCESS_OBSERVER = 'observer' as const

const AudioChannelParamSchema = z.enum([
  AudioChannel.MUSIC,
  AudioChannel.VOICE,
  LEGACY_VOICE_CHANNEL_ALIAS,
])

const EmptyRpcInputSchema = z.object({}).strict()

const SetVolumeRpcInputSchema = z
  .object({
    channel: AudioChannelParamSchema,
    volume: z.number().min(MIN_AUDIO_VOLUME).max(MAX_AUDIO_VOLUME),
  })
  .strict()

const SetDeviceRpcInputSchema = z
  .object({
    deviceId: z.string(),
  })
  .strict()

const RpcOkOutputSchema = z.object({ ok: z.literal(true) }).strict()

const AudioChannelStateOutputSchema = z.object({
  channel: z.enum([AudioChannel.MUSIC, AudioChannel.VOICE]),
  playing: z.boolean(),
  paused: z.boolean(),
  title: z.string(),
  url: z.string(),
  volume: z.number(),
  positionMs: z.number(),
  durationMs: z.number(),
})

const AudioStateOutputSchema = z.object({
  music: AudioChannelStateOutputSchema,
  voice: AudioChannelStateOutputSchema,
})

const AudioDeviceListOutputSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    isDefault: z.boolean(),
  }),
)

/**
 * Structural RPC method registration contract compatible with `ctx.webui.registerRpc`
 * without importing `@elysia-ai/webui` across the L6 plugin dependency boundary.
 */
export interface WebuiRpcMethodSpecLike<TInput = unknown, TOutput = unknown> {
  /** Logical RPC namespace (`audio`). */
  readonly namespace: string
  /** Method name within the namespace. */
  readonly method: string
  /** Human-readable RPC summary for control-plane capability manifests. */
  readonly summary: string
  /** Required control-plane RBAC role (`owner` or `observer`). */
  readonly access?: 'owner' | 'observer'
  /** Service keys checked to mark availability in the WebUI manifest. */
  readonly requiresServices?: readonly string[]
  /** Synchronous Zod input validator. */
  readonly input: z.ZodType<TInput>
  /** Synchronous Zod output validator. */
  readonly output: z.ZodType<TOutput>
  /** Request handler returning the validated output payload. */
  readonly handler: (input: TInput) => Promise<TOutput> | TOutput
}

/**
 * Minimal structural seam probed softly via `ctx.get('webui', true)`.
 */
export interface WebuiAudioSeam {
  /** Broadcast high-frequency volatile frames without sequence numbering or ring buffering. */
  broadcastVolatile?(topic: string, payload: unknown): void
  /** Register typed HTTP RPC endpoints scoped to the caller plugin lifecycle. */
  registerRpc?<TInput, TOutput>(spec: WebuiRpcMethodSpecLike<TInput, TOutput>): Disposable
}

/**
 * Optional runtime overrides accepted by {@link AudioService} and {@link createAudioPlugin}
 * for deterministic tests or custom workspace paths.
 */
export interface AudioServiceRuntimeOptions {
  /** Workspace root directory used to resolve relative `allowedFileRoots` (defaults to `process.cwd()`). */
  readonly rootDir?: string
  /** Loopback host override (defaults to `'127.0.0.1'`). */
  readonly host?: string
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
  /** Ducking attack ramp duration override in milliseconds. */
  readonly attackFadeMs?: number
  /** Ducking release ramp duration override in milliseconds. */
  readonly releaseFadeMs?: number
  /** Ducking interpolation step interval override in milliseconds. */
  readonly fadeStepMs?: number
  /** Injectable TCP port probe hook. */
  readonly probePort?: PortProbeFn
  /** Injectable child-process spawn hook. */
  readonly spawnProcess?: ProcessSpawnFn
  /** Injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface MutableAudioChannelState {
  readonly channel: AudioChannel
  playing: boolean
  paused: boolean
  title: string
  url: string
  volume: number
  positionMs: number
  durationMs: number
}

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Dual-bus native audio player service (`music` / `voice`, Auto-Ducking, 30Hz levels). */
    audio: AudioServiceApi
  }

  interface Events {
    /** Emitted when a track or voice utterance completes, stops, or errors. */
    [AUDIO_EVENT_ENDED](event: AudioEndedEvent): void
    /** Emitted at ~1Hz reporting current playback progress on a bus. */
    [AUDIO_EVENT_PROGRESS](event: AudioProgressEvent): void
    /** Emitted whenever the native audio executor changes lifecycle state. */
    [AUDIO_EVENT_EXECUTOR_STATE](event: AudioExecutorStateEvent): void
  }
}

function createInitialChannelState(
  channel: AudioChannel,
  volume: number,
): MutableAudioChannelState {
  return {
    channel,
    playing: false,
    paused: false,
    title: '',
    url: '',
    volume,
    positionMs: 0,
    durationMs: 0,
  }
}

function freezeChannelState(state: MutableAudioChannelState): AudioChannelState {
  return Object.freeze({
    channel: state.channel,
    playing: state.playing,
    paused: state.paused,
    title: state.title,
    url: state.url,
    volume: state.volume,
    positionMs: state.positionMs,
    durationMs: state.durationMs,
  })
}

function resetChannelPlayback(state: MutableAudioChannelState): void {
  state.playing = false
  state.paused = false
  state.title = ''
  state.url = ''
  state.positionMs = 0
  state.durationMs = 0
}

function parseDeviceListResult(rawResult: unknown): readonly AudioDeviceInfo[] {
  const rawList = Array.isArray(rawResult)
    ? rawResult
    : isPlainRecord(rawResult) && Array.isArray(rawResult.devices)
      ? rawResult.devices
      : null

  if (rawList === null) {
    throw createAudioError({
      code: AudioErrorCode.RPC_PROTOCOL_ERROR,
      message: 'Executor player.devices returned an unexpected payload shape',
    })
  }

  const parsed: AudioDeviceInfo[] = []
  for (const item of rawList) {
    if (!isPlainRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') {
      continue
    }
    parsed.push(
      Object.freeze({
        id: item.id,
        name: item.name,
        isDefault: Boolean(item.isDefault),
      }),
    )
  }
  return Object.freeze(parsed)
}

function isMethodNotFoundError(error: unknown): boolean {
  return (
    ElysiaError.is(error) &&
    error.code === AudioErrorCode.RPC_REMOTE_ERROR &&
    error.details?.rpcCode === JSONRPC_METHOD_NOT_FOUND_CODE
  )
}

function validateBase64Payload(rawBase64: string): string {
  const trimmed = rawBase64.trim()
  if (trimmed.length === 0) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_SOURCE,
      message: 'audioBase64 must be a non-empty base64 string',
    })
  }
  return trimmed
}

/**
 * Authoritative L6 database-free audio service registered on `ctx.audio`.
 *
 * Strong dependency is strictly `['config']` with zero database or platform adapter
 * coupling; optional WebUI integration is soft-probed via `ctx.get('webui', true)`.
 */
export class AudioService extends Service implements AudioServiceApi {
  /** Authoritative Cordis service key mounted at `ctx.audio`. */
  static readonly provide = AUDIO_SERVICE_KEY
  /** Strong dependency ensuring `ctx.config` is `ACTIVE` before startup (0 DB tables). */
  static readonly inject = ['config'] as const
  /** Synchronous Zod v4 plugin configuration schema. */
  static readonly Config = AudioPluginConfig

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly serviceCtx: Context
  private readonly config: AudioPluginConfig
  private readonly runtimeOptions: AudioServiceRuntimeOptions
  private readonly allowedFileRoots: readonly string[]
  private readonly busState: Record<AudioChannel, MutableAudioChannelState>
  private readonly ducking: AutoDuckingController
  private readonly levelSubscribers = new Set<(frame: AudioLevelsFrame) => void>()

  private activeDeviceId: string
  private rpcClient: AudioRpcClient | null = null
  private processManager: ExecutorProcessManager | null = null

  /**
   * Construct a new {@link AudioService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context with `config` injected.
   * @param rawConfig - Plugin configuration parsed through {@link AudioPluginConfig}.
   * @param runtimeOptions - Optional workspace path, timer, and process hook overrides.
   */
  constructor(
    ctx: Context,
    rawConfig?: AudioPluginConfigInput,
    runtimeOptions?: AudioServiceRuntimeOptions,
  ) {
    super(ctx, AudioService.provide)
    this.serviceCtx = ctx
    this.config = AudioPluginConfig.parse(rawConfig ?? {})
    this.runtimeOptions = runtimeOptions ?? {}
    this.activeDeviceId = this.config.deviceId
    this.allowedFileRoots = resolveAllowedFileRoots(
      this.config.allowedFileRoots,
      this.runtimeOptions.rootDir ?? process.cwd(),
    )
    this.busState = {
      [AudioChannel.MUSIC]: createInitialChannelState(AudioChannel.MUSIC, this.config.musicVolume),
      [AudioChannel.VOICE]: createInitialChannelState(AudioChannel.VOICE, this.config.voiceVolume),
    }
    this.ducking = new AutoDuckingController({
      config: this.config.ducking,
      initialMusicVolume: this.config.musicVolume,
      attackFadeMs: this.runtimeOptions.attackFadeMs,
      releaseFadeMs: this.runtimeOptions.releaseFadeMs,
      fadeStepMs: this.runtimeOptions.fadeStepMs,
      onMusicVolumeRamp: (effectiveVolume) => this.pushDuckedMusicVolume(effectiveVolume),
      onRampError: (error, targetVolume) => {
        this.serviceCtx
          .logger(AUDIO_LOGGER_SCOPE)
          .warn(
            { err: error, targetVolume },
            'failed to apply smooth auto-ducking music volume update',
          )
      },
    })
  }

  /** Whether the underlying WS JSON-RPC 2.0 executor session is currently online. */
  get connected(): boolean {
    return this.rpcClient?.isConnected ?? false
  }

  /**
   * Initialize the managed/attached audio executor, register optional WebUI RPCs,
   * and bind graceful shutdown + resource cleanup to `serviceCtx.effect`.
   */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.effect(async () => {
      const token = this.resolveExecutorToken()
      const rpcClient = this.createRpcClient(token)
      const processManager = this.createProcessManager(token, rpcClient)
      this.rpcClient = rpcClient
      this.processManager = processManager

      try {
        await processManager.start()
      } catch (error: unknown) {
        this.rpcClient = null
        this.processManager = null
        throw error
      }

      const webuiDisposables = this.registerOptionalWebuiRpcs()
      this.serviceCtx
        .logger(AUDIO_LOGGER_SCOPE)
        .info({ port: this.config.port, mode: this.config.mode }, 'audio executor service online')

      return async () => {
        for (const disposeRpc of webuiDisposables) {
          disposeRpc()
        }
        this.ducking.dispose()
        this.levelSubscribers.clear()
        await processManager.stop()
        this.resetAllBusPlayback()
        this.rpcClient = null
        this.processManager = null
      }
    }, AUDIO_SERVICE_EFFECT_LABEL)
  }

  /**
   * Start audio playback on a single isolated bus (`music` or `voice`/`tts`).
   *
   * Validates `http(s)://` and whitelisted `file://` URLs before dispatching to the
   * native executor and triggers Auto-Ducking when `channel` resolves to `voice`.
   *
   * @param req - Playback request specifying channel and audio source.
   */
  async play(req: AudioPlayRequest): Promise<void> {
    const channel = normalizeAudioChannel(req.channel)
    const params = await this.buildPlayRpcParams(channel, req)
    const rpcClient = this.requireRpcClient()
    await rpcClient.call(ExecutorRpcMethod.PLAYER_PLAY, params)

    const bus = this.busState[channel]
    bus.playing = true
    bus.paused = false
    bus.title = req.title ?? ''
    bus.url = typeof params.url === 'string' ? params.url : ''
    bus.positionMs = typeof params.positionMs === 'number' ? params.positionMs : 0
    bus.durationMs = 0

    if (channel === AudioChannel.VOICE) {
      this.ducking.onVoiceStart()
    }
  }

  /**
   * Stop playback on one bus without disturbing the sibling bus.
   *
   * @param channel - Target bus (`music`, `voice`, or `tts`).
   */
  async stop(channel: AudioChannelInput): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_STOP, {
      channel: normalizedChannel,
    })
    resetChannelPlayback(this.busState[normalizedChannel])
    if (normalizedChannel === AudioChannel.VOICE) {
      this.ducking.onVoiceEnd()
    }
  }

  /**
   * Pause playback on one bus without disturbing the sibling bus.
   *
   * @param channel - Target bus (`music`, `voice`, or `tts`).
   */
  async pause(channel: AudioChannelInput): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_PAUSE, {
      channel: normalizedChannel,
    })
    if (this.busState[normalizedChannel].playing) {
      this.busState[normalizedChannel].paused = true
    }
    if (normalizedChannel === AudioChannel.VOICE) {
      this.ducking.onVoiceEnd()
    }
  }

  /**
   * Resume paused playback on one bus without disturbing the sibling bus.
   *
   * @param channel - Target bus (`music`, `voice`, or `tts`).
   */
  async resume(channel: AudioChannelInput): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_RESUME, {
      channel: normalizedChannel,
    })
    this.busState[normalizedChannel].paused = false
    if (normalizedChannel === AudioChannel.VOICE && this.busState[normalizedChannel].playing) {
      this.ducking.onVoiceStart()
    }
  }

  /**
   * Seek the playback cursor on a single bus.
   *
   * @param channel - Target bus (`music`, `voice`, or `tts`).
   * @param positionMs - Non-negative target position in milliseconds.
   */
  async seek(channel: AudioChannelInput, positionMs: number): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    const validatedPositionMs = validatePositionMs(positionMs)
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_SEEK, {
      channel: normalizedChannel,
      positionMs: validatedPositionMs,
    })
    this.busState[normalizedChannel].positionMs = validatedPositionMs
  }

  /**
   * Update user volume (`0..100`) on a single bus.
   *
   * When adjusting `music` during active ducking, updates `userMusicVolume` and
   * immediately dispatches the proportionally ducked output volume to the executor.
   *
   * @param channel - Target bus (`music`, `voice`, or `tts`).
   * @param volume - New user volume in `[0, 100]`.
   */
  async setVolume(channel: AudioChannelInput, volume: number): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    const validatedVolume = validateAudioVolume(volume)
    const rpcClient = this.requireRpcClient()
    const effectiveVolume =
      normalizedChannel === AudioChannel.MUSIC
        ? this.ducking.setUserMusicVolume(validatedVolume)
        : validatedVolume

    this.busState[normalizedChannel].volume = validatedVolume
    await rpcClient.call(ExecutorRpcMethod.PLAYER_VOLUME, {
      channel: normalizedChannel,
      volume: effectiveVolume,
    })
  }

  /**
   * Set the preferred audio output device identifier (`""` selects OS default).
   *
   * Updates the device used on subsequent `player.play` calls and hot-switches the
   * executor immediately when the executor supports `player.device`.
   *
   * @param deviceId - Hardware device identifier from {@link listDevices}.
   */
  async setDevice(deviceId: string): Promise<void> {
    const rpcClient = this.requireRpcClient()
    this.activeDeviceId = deviceId
    try {
      await rpcClient.call(ExecutorRpcMethod.PLAYER_DEVICE, { deviceId })
    } catch (error: unknown) {
      if (!isMethodNotFoundError(error)) {
        throw error
      }
    }
  }

  /**
   * Query available hardware output devices from the native audio executor.
   *
   * @returns Frozen list of {@link AudioDeviceInfo} records.
   */
  async listDevices(): Promise<readonly AudioDeviceInfo[]> {
    const rawResult = await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_DEVICES, {})
    return parseDeviceListResult(rawResult)
  }

  /**
   * Return an immutable read-only snapshot of both `music` and `voice` bus states.
   *
   * @returns Frozen dual-bus state map.
   */
  getState(): Readonly<Record<AudioChannel, AudioChannelState>> {
    return Object.freeze({
      [AudioChannel.MUSIC]: freezeChannelState(this.busState[AudioChannel.MUSIC]),
      [AudioChannel.VOICE]: freezeChannelState(this.busState[AudioChannel.VOICE]),
    })
  }

  /**
   * Subscribe to ~30Hz real-time RMS/Peak levels via pure in-memory fan-out.
   *
   * Automatically attaches cleanup to the caller's `ctx.effect` so unloading a
   * consumer plugin (such as `plugin-live2d`) never leaks subscriptions.
   *
   * @param listener - Synchronous callback invoked on each incoming {@link AudioLevelsFrame}.
   * @returns Synchronous idempotent {@link Disposable}.
   */
  subscribeLevels(listener: (frame: AudioLevelsFrame) => void): Disposable {
    let isDisposed = false
    const disposeEffect = this.ctx.effect(() => {
      this.levelSubscribers.add(listener)
      return () => {
        if (isDisposed) return
        isDisposed = true
        this.levelSubscribers.delete(listener)
      }
    }, AUDIO_LEVELS_EFFECT_LABEL)

    return () => {
      if (isDisposed) return
      isDisposed = true
      this.levelSubscribers.delete(listener)
      disposeEffect()
    }
  }

  private resolveExecutorToken(): string {
    if (this.config.token !== undefined && this.config.token.length > 0) {
      return this.config.token
    }
    const secretToken = this.serviceCtx.config.getSecret(AUDIO_EXECUTOR_SECRET_KEY)
    if (secretToken !== undefined && secretToken.length > 0) {
      return secretToken
    }
    return randomBytes(GENERATED_TOKEN_BYTES).toString('base64url')
  }

  private createRpcClient(token: string): AudioRpcClient {
    return new AudioRpcClient({
      host: this.runtimeOptions.host,
      port: this.config.port,
      token,
      rpcTimeoutMs: this.runtimeOptions.rpcTimeoutMs,
      handshakeTimeoutMs: this.runtimeOptions.handshakeTimeoutMs,
      heartbeatIntervalMs: this.runtimeOptions.heartbeatIntervalMs,
      heartbeatTimeoutMs: this.runtimeOptions.heartbeatTimeoutMs,
      maxConsecutivePingFailures: this.runtimeOptions.maxConsecutivePingFailures,
      now: this.runtimeOptions.now,
      handlers: {
        onEnded: (event) => this.handleExecutorEnded(event),
        onLevels: (frame) => this.handleExecutorLevels(frame),
        onProgress: (event) => this.handleExecutorProgress(event),
        onDisconnect: (reason) => {
          this.processManager?.handleTransportDisconnected(reason)
        },
        onProtocolWarning: (message, details) => {
          this.serviceCtx.logger(AUDIO_LOGGER_SCOPE).warn(details ?? {}, message)
        },
      },
    })
  }

  private createProcessManager(token: string, rpcClient: AudioRpcClient): ExecutorProcessManager {
    return new ExecutorProcessManager({
      mode: this.config.mode,
      executablePath: this.config.executablePath,
      host: this.runtimeOptions.host,
      port: this.config.port,
      token,
      rpcClient,
      probeIntervalMs: this.runtimeOptions.probeIntervalMs,
      startupTimeoutMs: this.runtimeOptions.startupTimeoutMs,
      shutdownTimeoutMs: this.runtimeOptions.shutdownTimeoutMs,
      reconnectBaseDelayMs: this.runtimeOptions.reconnectBaseDelayMs,
      reconnectMaxDelayMs: this.runtimeOptions.reconnectMaxDelayMs,
      probePort: this.runtimeOptions.probePort,
      spawnProcess: this.runtimeOptions.spawnProcess,
      now: this.runtimeOptions.now,
      onStateChange: (event) => this.handleExecutorStateChange(event),
      onOnline: () => this.syncExecutorInitialVolumes(rpcClient),
    })
  }

  private async syncExecutorInitialVolumes(rpcClient: AudioRpcClient): Promise<void> {
    const musicEffectiveVolume = this.ducking.getSnapshot().effectiveMusicVolume
    const voiceVolume = this.busState[AudioChannel.VOICE].volume
    try {
      await Promise.all([
        rpcClient.call(ExecutorRpcMethod.PLAYER_VOLUME, {
          channel: AudioChannel.MUSIC,
          volume: musicEffectiveVolume,
        }),
        rpcClient.call(ExecutorRpcMethod.PLAYER_VOLUME, {
          channel: AudioChannel.VOICE,
          volume: voiceVolume,
        }),
      ])
    } catch (error: unknown) {
      this.serviceCtx
        .logger(AUDIO_LOGGER_SCOPE)
        .warn({ err: error }, 'failed to resynchronize bus volumes after executor connect')
    }
  }

  private async buildPlayRpcParams(
    channel: AudioChannel,
    req: AudioPlayRequest,
  ): Promise<Record<string, unknown>> {
    const hasUrl = req.url !== undefined
    const hasAudioBase64 = req.audioBase64 !== undefined
    if (!hasUrl && !hasAudioBase64) {
      throw createAudioError({
        code: AudioErrorCode.INVALID_SOURCE,
        message: 'Audio play request requires either url or audioBase64',
      })
    }

    const params: Record<string, unknown> = {
      channel,
      volume:
        channel === AudioChannel.MUSIC
          ? this.ducking.getSnapshot().effectiveMusicVolume
          : this.busState[AudioChannel.VOICE].volume,
    }

    if (req.url !== undefined) {
      params.url = await validateAudioSourceUrl(req.url, this.allowedFileRoots)
    }
    if (req.audioBase64 !== undefined) {
      params.audioBase64 = validateBase64Payload(req.audioBase64)
    }
    if (req.format !== undefined) params.format = req.format
    if (req.title !== undefined) params.title = req.title
    if (req.headers !== undefined) params.headers = req.headers
    if (req.positionMs !== undefined) params.positionMs = validatePositionMs(req.positionMs)
    if (this.activeDeviceId.length > 0) params.device = this.activeDeviceId
    return params
  }

  private async pushDuckedMusicVolume(effectiveVolume: number): Promise<void> {
    if (!this.connected) return
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_VOLUME, {
      channel: AudioChannel.MUSIC,
      volume: effectiveVolume,
    })
  }

  private handleExecutorEnded(event: AudioEndedEvent): void {
    const bus = this.busState[event.channel]
    bus.playing = false
    bus.paused = false
    bus.positionMs = 0
    if (event.channel === AudioChannel.VOICE) {
      this.ducking.onVoiceEnd()
    }
    this.serviceCtx.emit(AUDIO_EVENT_ENDED, event)
  }

  private handleExecutorProgress(event: AudioProgressEvent): void {
    const bus = this.busState[event.channel]
    bus.positionMs = event.positionMs
    if (event.durationMs > 0) {
      bus.durationMs = event.durationMs
    }
    this.serviceCtx.emit(AUDIO_EVENT_PROGRESS, event)
  }

  private handleExecutorLevels(frame: AudioLevelsFrame): void {
    for (const subscriber of this.levelSubscribers) {
      try {
        subscriber(frame)
      } catch (error: unknown) {
        this.serviceCtx
          .logger(AUDIO_LOGGER_SCOPE)
          .warn({ error: formatAudioErrorMessage(error) }, 'audio level subscriber threw an error')
      }
    }

    const webui = this.serviceCtx.get(WEBUI_SERVICE_KEY, true) as WebuiAudioSeam | undefined
    if (typeof webui?.broadcastVolatile === 'function') {
      webui.broadcastVolatile(AUDIO_VOLATILE_LEVELS_TOPIC, frame)
    }
  }

  private handleExecutorStateChange(event: AudioExecutorStateEvent): void {
    if (
      event.state === AudioExecutorState.ERROR ||
      event.state === AudioExecutorState.RECONNECTING ||
      event.state === AudioExecutorState.STOPPED
    ) {
      this.resetAllBusPlayback()
      this.ducking.reset()
    }
    this.serviceCtx.emit(AUDIO_EVENT_EXECUTOR_STATE, event)
  }

  private registerOptionalWebuiRpcs(): readonly Disposable[] {
    const webui = this.serviceCtx.get(WEBUI_SERVICE_KEY, true) as WebuiAudioSeam | undefined
    if (typeof webui?.registerRpc !== 'function') return []

    return [
      this.registerWebuiReadRpcs(webui.registerRpc.bind(webui)),
      this.registerWebuiWriteRpcs(webui.registerRpc.bind(webui)),
    ].flat()
  }

  private registerWebuiReadRpcs(
    registerRpc: NonNullable<WebuiAudioSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'getState',
        summary: 'Read current music and voice audio bus states',
        access: WEBUI_RPC_ACCESS_OBSERVER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: AudioStateOutputSchema,
        handler: () => this.getState(),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'listDevices',
        summary: 'List hardware audio output devices from the native audio executor',
        access: WEBUI_RPC_ACCESS_OBSERVER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: AudioDeviceListOutputSchema,
        handler: async () => [...(await this.listDevices())],
      }),
    ]
  }

  private registerWebuiWriteRpcs(
    registerRpc: NonNullable<WebuiAudioSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'setVolume',
        summary: 'Adjust music or voice bus volume (0-100)',
        access: WEBUI_RPC_ACCESS_OWNER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: SetVolumeRpcInputSchema,
        output: RpcOkOutputSchema,
        handler: async (input) => {
          await this.setVolume(input.channel, input.volume)
          return { ok: true }
        },
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'setDevice',
        summary: 'Switch preferred hardware audio output device',
        access: WEBUI_RPC_ACCESS_OWNER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: SetDeviceRpcInputSchema,
        output: RpcOkOutputSchema,
        handler: async (input) => {
          await this.setDevice(input.deviceId)
          return { ok: true }
        },
      }),
    ]
  }

  private resetAllBusPlayback(): void {
    resetChannelPlayback(this.busState[AudioChannel.MUSIC])
    resetChannelPlayback(this.busState[AudioChannel.VOICE])
  }

  private requireRpcClient(): AudioRpcClient {
    if (this.rpcClient === null || !this.rpcClient.isConnected) {
      throw createAudioError({
        code: AudioErrorCode.EXECUTOR_UNAVAILABLE,
        message: 'Audio executor is not connected',
      })
    }
    return this.rpcClient
  }
}

/**
 * Create a declarative Cordis {@link PluginDefinition} mounting {@link AudioService}
 * with custom runtime options (e.g., workspace root or deterministic test hooks).
 *
 * @param runtimeOptions - Optional workspace path, timer, and process hook overrides.
 * @returns Strongly typed {@link PluginDefinition} for `@elysia-ai/plugin-audio`.
 */
export function createAudioPlugin(
  runtimeOptions?: AudioServiceRuntimeOptions,
): PluginDefinition<AudioPluginConfig> {
  return definePlugin({
    name: AUDIO_SERVICE_KEY,
    inject: AudioService.inject,
    Config: AudioPluginConfig,
    async apply(ctx: Context, config: AudioPluginConfig): Promise<void> {
      class ConfiguredAudioService extends AudioService {
        constructor(serviceCtx: Context, serviceConfig: AudioPluginConfig) {
          super(serviceCtx, serviceConfig, runtimeOptions)
        }
      }
      await ctx.plugin(ConfiguredAudioService, config)
    },
  })
}
