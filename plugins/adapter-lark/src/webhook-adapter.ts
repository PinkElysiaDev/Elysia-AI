/**
 * Mode 1: Lark/Feishu Webhook HTTP adapter supporting dynamic port `0`, constant-time
 * `X-Lark-Signature` and `verification_token` checks, optional AES-256-CBC `encrypt`
 * decryption, `url_verification` challenge replies, body-size limits, bounded LRU
 * `event_id` replay deduplication, and synchronous interactive card callback replies.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Context, Disposable } from '@elysia-ai/kernel'
import { Adapter, LoginStatus } from '@elysia-ai/protocol'
import { LarkApiClient } from './api-client.ts'
import { type FetchLike, LarkTokenManager } from './auth.ts'
import { LarkBot, resolveInitialLarkBotProfile } from './bot.ts'
import {
  collectLarkSecretsForScrubbing,
  createLarkSecretLookup,
  isLoopbackBindHost,
  LARK_PLATFORM,
  type LarkConfig,
  type LarkSecretLookupFn,
  resolveLarkEncryptKey,
  resolveLarkVerificationToken,
  sanitizeLarkError,
} from './config.ts'
import {
  dispatchLarkInboundPayload,
  extractLarkEventId,
  extractLarkVerificationToken,
  type RawLarkInboundPayload,
} from './inbound.ts'
import {
  BoundedEventDeduplicator,
  decryptLarkPayload,
  parseJsonObject,
  verifyLarkSignature,
  verifyLarkVerificationToken,
} from './security.ts'

const LOGGER_SCOPE = `adapter:${LARK_PLATFORM}:webhook`
const HTTP_STATUS_OK = 200
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_METHOD_NOT_ALLOWED = 405
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_INTERNAL_ERROR = 500
const HEADER_TIMESTAMP = 'x-lark-request-timestamp'
const HEADER_NONCE = 'x-lark-request-nonce'
const HEADER_SIGNATURE = 'x-lark-signature'
const URL_VERIFICATION_TYPE = 'url_verification'
const WEBHOOK_CREDENTIALS_UNCONFIGURED_ERROR = 'webhook_credentials_unconfigured'
const WEBUI_SERVICE_KEY = 'webui'
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'

/**
 * Optional soft-probed WebUI HTTP webhook registrar contract (`ctx.get('webui', true)`).
 */
export interface LarkWebuiHttpHostSeam {
  /** Mount an HTTP callback handler onto the persistent WebUI host server. */
  registerHttpRoute?(
    routePath: string,
    handler: (request: IncomingMessage, response: ServerResponse) => void,
  ): Disposable
}

/**
 * Optional test/runtime dependency overrides for {@link LarkWebhookAdapter}.
 */
export interface LarkWebhookAdapterOptions {
  /** Optional injectable `fetch` implementation for offline deterministic tests. */
  readonly fetchFn?: FetchLike
  /** Optional secret lookup overriding `ctx.config.getSecret()`. */
  readonly getSecret?: LarkSecretLookupFn
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

interface HttpJsonReply {
  readonly statusCode: number
  readonly body: Readonly<Record<string, unknown>>
}

function normalizeRoutePath(rawPath: string): string {
  return rawPath.startsWith('/') ? rawPath : `/${rawPath}`
}

function readSingleHeader(request: IncomingMessage, name: string): string | undefined {
  const direct = request.headers[name]
  if (typeof direct === 'string') return direct
  if (Array.isArray(direct)) return direct[0]

  const lowerName = name.toLowerCase()
  for (const [headerKey, headerValue] of Object.entries(request.headers)) {
    if (headerKey.toLowerCase() !== lowerName) continue
    if (typeof headerValue === 'string') return headerValue
    if (Array.isArray(headerValue)) return headerValue[0]
  }
  return undefined
}

function extractRequestPathname(rawUrl: string | undefined): string {
  if (rawUrl === undefined) return '/'
  const queryIndex = rawUrl.indexOf('?')
  return queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl
}

function readBoundedRequestBody(
  request: IncomingMessage,
  maxBodyBytes: number,
): Promise<
  { readonly ok: true; readonly body: string } | { readonly ok: false; readonly statusCode: number }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let isResolved = false

    const finish = (
      result:
        | { readonly ok: true; readonly body: string }
        | { readonly ok: false; readonly statusCode: number },
    ): void => {
      if (isResolved) return
      isResolved = true
      resolve(result)
    }

    request.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      totalBytes += buffer.byteLength
      if (totalBytes > maxBodyBytes) {
        chunks.length = 0
        request.pause()
        finish({ ok: false, statusCode: HTTP_STATUS_PAYLOAD_TOO_LARGE })
        return
      }
      chunks.push(buffer)
    })
    request.on('end', () => {
      finish({ ok: true, body: Buffer.concat(chunks).toString('utf8') })
    })
    request.on('error', () => {
      finish({ ok: false, statusCode: HTTP_STATUS_BAD_REQUEST })
    })
  })
}

function writeJsonResponse(
  response: ServerResponse,
  reply: HttpJsonReply,
  shouldCloseConnection = false,
): void {
  if (response.writableEnded) return
  const payload = JSON.stringify(reply.body)
  response.writeHead(reply.statusCode, {
    'Content-Type': JSON_CONTENT_TYPE,
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    ...(shouldCloseConnection ? { Connection: 'close' } : {}),
  })
  response.end(payload)
}

/**
 * Lark/Feishu HTTP Webhook adapter with signature/token verification, AES-256-CBC
 * decryption, `url_verification`, bounded LRU `event_id` deduplication, and dynamic port `0`.
 */
export class LarkWebhookAdapter extends Adapter {
  readonly platform = LARK_PLATFORM

  private readonly config: LarkConfig
  private readonly getSecret: LarkSecretLookupFn
  private readonly tokenManager: LarkTokenManager
  private readonly apiClient: LarkApiClient
  private readonly deduplicator: BoundedEventDeduplicator
  private readonly now: () => number
  private activeBot: LarkBot | null = null
  private disposeBot: Disposable | null = null
  private server: Server | null = null
  private detachWebuiRoute: Disposable | null = null
  private detachAbort: (() => void) | null = null
  private stopPromise: Promise<void> | null = null
  private isStopped = false

  /**
   * Construct a {@link LarkWebhookAdapter}.
   *
   * @param ctx - Owning plugin context with `protocol` injected.
   * @param config - Validated Lark adapter configuration (`mode: 'webhook'`).
   * @param options - Optional `fetchFn`, `getSecret`, and clock overrides.
   */
  constructor(ctx: Context, config: LarkConfig, options: LarkWebhookAdapterOptions = {}) {
    super(ctx)
    this.config = config
    this.now = options.now ?? Date.now
    this.getSecret = options.getSecret ?? createLarkSecretLookup(ctx)
    this.tokenManager = new LarkTokenManager({
      config,
      getSecret: this.getSecret,
      fetchFn: options.fetchFn,
      now: this.now,
    })
    this.apiClient = new LarkApiClient({
      config,
      getSecret: this.getSecret,
      tokenManager: this.tokenManager,
      fetchFn: options.fetchFn,
    })
    this.deduplicator = new BoundedEventDeduplicator({
      maxEntries: config.webhook.eventDedupeCapacity,
      ttlMs: config.webhook.eventDedupeTtlMs,
      now: this.now,
    })
  }

  /** Actual TCP port bound by the standalone HTTP server, or `null` when not listening. */
  get listeningPort(): number | null {
    const address = this.server?.address()
    if (address === null || address === undefined || typeof address === 'string') return null
    return (address as AddressInfo).port
  }

  /** Registered {@link LarkBot} instance managed by this adapter, if started. */
  get bot(): LarkBot | null {
    return this.activeBot
  }

  /** Shared {@link LarkTokenManager} backing authenticated API calls. */
  get tenantTokenManager(): LarkTokenManager {
    return this.tokenManager
  }

  override async start(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    this.isStopped = false
    this.stopPromise = null
    this.bindAbortSignal(signal)

    try {
      const bot = await this.initializeBot(signal)
      if (this.isStopped || signal.aborted) {
        await this.stop()
        return
      }
      const routePath = normalizeRoutePath(this.config.webhook.path)
      if (!this.config.webhook.mountOnWebui || !this.hasMountedOnWebui(routePath)) {
        await this.startHttpServer(this.config.webhook.host, this.config.webhook.port, routePath)
      }
      if (this.isStopped || signal.aborted) {
        await this.stop()
        return
      }
      bot.setStatus(LoginStatus.ONLINE, 'lark webhook listening')
    } catch (error: unknown) {
      await this.stop()
      throw error
    }
  }

  override stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise
    this.isStopped = true
    this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private bindAbortSignal(signal: AbortSignal): void {
    const onAbort = (): void => {
      void this.stop()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    this.detachAbort = () => signal.removeEventListener('abort', onAbort)
  }

  private async initializeBot(signal: AbortSignal): Promise<LarkBot> {
    const profile = await resolveInitialLarkBotProfile(this.config, this.apiClient, signal)
    const bot = new LarkBot(this.ctx, profile.botId, {
      config: this.config,
      apiClient: this.apiClient,
      now: this.now,
    })
    if (profile.user !== undefined) bot.setUser(profile.user)
    this.activeBot = bot
    this.bots.add(bot)
    this.disposeBot = this.ctx.protocol.registerBot(bot)
    return bot
  }

  private hasMountedOnWebui(routePath: string): boolean {
    const webui = this.ctx.get(WEBUI_SERVICE_KEY as never, true) as
      | LarkWebuiHttpHostSeam
      | undefined
    if (webui === undefined || typeof webui.registerHttpRoute !== 'function') {
      return false
    }
    this.detachWebuiRoute = webui.registerHttpRoute(routePath, (request, response) => {
      void this.handleHttpRequest(request, response, routePath)
    })
    return true
  }

  private async startHttpServer(host: string, port: number, routePath: string): Promise<void> {
    const server = createServer((request, response) => {
      void this.handleHttpRequest(request, response, routePath)
    })
    this.server = server

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
  }

  private async handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
    expectedPath: string,
  ): Promise<void> {
    if (extractRequestPathname(request.url) !== expectedPath) {
      writeJsonResponse(response, {
        statusCode: HTTP_STATUS_NOT_FOUND,
        body: { error: 'not_found' },
      })
      return
    }
    if (request.method !== 'POST') {
      writeJsonResponse(response, {
        statusCode: HTTP_STATUS_METHOD_NOT_ALLOWED,
        body: { error: 'method_not_allowed' },
      })
      return
    }

    const bodyRead = await readBoundedRequestBody(request, this.config.webhook.maxBodyBytes)
    if (!bodyRead.ok) {
      writeJsonResponse(
        response,
        { statusCode: bodyRead.statusCode, body: { error: 'payload_rejected' } },
        bodyRead.statusCode === HTTP_STATUS_PAYLOAD_TOO_LARGE,
      )
      return
    }

    try {
      const reply = await this.processWebhookBody(request, bodyRead.body)
      writeJsonResponse(response, reply)
    } catch (error: unknown) {
      const secrets = collectLarkSecretsForScrubbing(this.config, this.getSecret, [
        this.tokenManager.cachedTokenForRedaction,
      ])
      this.ctx
        .logger(LOGGER_SCOPE)
        .error(
          { err: sanitizeLarkError(error, secrets) },
          'unexpected Lark webhook processing error',
        )
      writeJsonResponse(response, {
        statusCode: HTTP_STATUS_INTERNAL_ERROR,
        body: { error: 'internal_error' },
      })
    }
  }

  private async processWebhookBody(
    request: IncomingMessage,
    rawBody: string,
  ): Promise<HttpJsonReply> {
    const verified = this.verifyAndDecodeWebhookBody(request, rawBody)
    if (!verified.ok) return verified.reply

    if (verified.payload.type === URL_VERIFICATION_TYPE) {
      return this.handleUrlVerification(verified.payload)
    }

    const eventId = extractLarkEventId(verified.payload)
    if (eventId !== undefined && this.deduplicator.isDuplicateAndRecord(eventId)) {
      return { statusCode: HTTP_STATUS_OK, body: { code: 0, msg: 'duplicate_ignored' } }
    }

    if (this.activeBot === null) {
      return { statusCode: HTTP_STATUS_OK, body: { code: 0, msg: 'bot_unavailable' } }
    }
    const dispatched = await dispatchLarkInboundPayload(
      this.ctx,
      this.activeBot,
      verified.payload,
      this.config.webhook.cardAckWaitMs,
    )
    return {
      statusCode: HTTP_STATUS_OK,
      body: dispatched.cardResponse
        ? (dispatched.cardResponse as unknown as Readonly<Record<string, unknown>>)
        : { code: 0, msg: 'ok' },
    }
  }

  private verifyAndDecodeWebhookBody(
    request: IncomingMessage,
    rawBody: string,
  ):
    | { readonly ok: true; readonly payload: RawLarkInboundPayload }
    | { readonly ok: false; readonly reply: HttpJsonReply } {
    const encryptKey = resolveLarkEncryptKey(this.config, this.getSecret)
    const verificationToken = resolveLarkVerificationToken(this.config, this.getSecret)
    if (
      encryptKey === undefined &&
      verificationToken === undefined &&
      !this.isInsecureLocalBypassAllowed()
    ) {
      return {
        ok: false,
        reply: {
          statusCode: HTTP_STATUS_UNAUTHORIZED,
          body: { error: WEBHOOK_CREDENTIALS_UNCONFIGURED_ERROR },
        },
      }
    }
    const sigError = this.checkRequestSignature(request, rawBody, encryptKey)
    if (sigError !== null) return { ok: false, reply: sigError }

    const decoded = this.decodeWebhookPayload(rawBody, encryptKey)
    if (!decoded.ok) return decoded

    if (
      verificationToken !== undefined &&
      !verifyLarkVerificationToken(extractLarkVerificationToken(decoded.payload), verificationToken)
    ) {
      return {
        ok: false,
        reply: {
          statusCode: HTTP_STATUS_UNAUTHORIZED,
          body: { error: 'invalid_verification_token' },
        },
      }
    }
    return decoded
  }

  private isInsecureLocalBypassAllowed(): boolean {
    return (
      this.config.allowInsecureLocalOnly === true && isLoopbackBindHost(this.config.webhook.host)
    )
  }

  private checkRequestSignature(
    request: IncomingMessage,
    rawBody: string,
    encryptKey: string | undefined,
  ): HttpJsonReply | null {
    const signature = readSingleHeader(request, HEADER_SIGNATURE)
    if (encryptKey === undefined) {
      if (signature !== undefined) {
        return { statusCode: HTTP_STATUS_UNAUTHORIZED, body: { error: 'unexpected_signature' } }
      }
      return null
    }
    const isValid = verifyLarkSignature({
      timestamp: readSingleHeader(request, HEADER_TIMESTAMP),
      nonce: readSingleHeader(request, HEADER_NONCE),
      signature,
      rawBody,
      encryptKey,
    })
    return isValid
      ? null
      : { statusCode: HTTP_STATUS_UNAUTHORIZED, body: { error: 'invalid_signature' } }
  }

  private decodeWebhookPayload(
    rawBody: string,
    encryptKey: string | undefined,
  ):
    | { readonly ok: true; readonly payload: RawLarkInboundPayload }
    | { readonly ok: false; readonly reply: HttpJsonReply } {
    const parsed = parseJsonObject(rawBody)
    if (parsed === null) {
      return {
        ok: false,
        reply: { statusCode: HTTP_STATUS_BAD_REQUEST, body: { error: 'invalid_json' } },
      }
    }
    if (typeof parsed.encrypt !== 'string') {
      return { ok: true, payload: parsed as RawLarkInboundPayload }
    }
    if (encryptKey === undefined) {
      return {
        ok: false,
        reply: { statusCode: HTTP_STATUS_UNAUTHORIZED, body: { error: 'missing_encrypt_key' } },
      }
    }
    const plaintext = decryptLarkPayload(parsed.encrypt, encryptKey)
    if (plaintext === null) {
      return {
        ok: false,
        reply: { statusCode: HTTP_STATUS_UNAUTHORIZED, body: { error: 'decryption_failed' } },
      }
    }
    const decryptedObj = parseJsonObject(plaintext)
    if (decryptedObj === null) {
      return {
        ok: false,
        reply: { statusCode: HTTP_STATUS_BAD_REQUEST, body: { error: 'invalid_decrypted_json' } },
      }
    }
    return { ok: true, payload: decryptedObj as RawLarkInboundPayload }
  }

  private handleUrlVerification(payload: RawLarkInboundPayload): HttpJsonReply {
    if (typeof payload.challenge !== 'string' || payload.challenge.length === 0) {
      return { statusCode: HTTP_STATUS_BAD_REQUEST, body: { error: 'missing_challenge' } }
    }
    return { statusCode: HTTP_STATUS_OK, body: { challenge: payload.challenge } }
  }

  private async performStop(): Promise<void> {
    this.detachAbort?.()
    this.detachAbort = null
    this.detachWebuiRoute?.()
    this.detachWebuiRoute = null

    this.activeBot?.disposeResources()
    this.disposeBot?.()
    this.disposeBot = null
    this.activeBot = null
    this.bots.clear()
    this.tokenManager.dispose()
    this.deduplicator.clear()

    const activeServer = this.server
    this.server = null
    if (activeServer !== null) {
      await new Promise<void>((resolve) => {
        activeServer.close(() => resolve())
      })
    }
  }
}
