/**
 * OBS read-only Browser Source overlay server (`OverlayServer`) for `@elysia-ai/plugin-live-studio`.
 *
 * Mounted strictly under `/overlay` via `ctx.webui.registerPublicApp('/overlay', app, { onUpgrade })`.
 * Enforces independent read-only `otk_*` token authentication (SHA-256 hashed in
 * `live_studio__overlay_tokens`), view-level `allowedViews` isolation, strict rejection of
 * admin cookies/Bearer headers, HTML/CSS XSS escaping, and immediate WebSocket/SSE termination
 * upon token revocation.
 */

import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { DatabaseService } from '@elysia-ai/database'
import { Hono, type Context as HonoContext } from 'hono'
import { type WebSocket, WebSocketServer } from 'ws'
import {
  ALL_OVERLAY_VIEWS,
  formatGuardLevelName,
  InstantRuleEventType,
  type JukeboxSnapshotSeam,
  type LiveNormalizedEvent,
  OverlayViewKind,
  type WebuiPublicAppUpgradeContextSeam,
} from './config.ts'
import {
  OVERLAY_TOKEN_PREFIX,
  type OverlayTokenRecord,
  touchOverlayTokenLastUsed,
  verifyOverlayTokenRecord,
} from './migrations.ts'
import { OVERLAY_CLIENT_SCRIPT } from './overlay-client-script.ts'

/** Mounted base path registered with `ctx.webui.registerPublicApp`. */
export const OVERLAY_PUBLIC_BASE_PATH = '/overlay' as const

/** Mounted read-only WebSocket pathname handled by `onUpgrade`. */
export const OVERLAY_WS_PATHNAME = '/overlay/ws' as const

/** Same-origin read-only overlay client script path served under `/overlay`. */
export const OVERLAY_CLIENT_SCRIPT_PATH = '/overlay/client.js' as const

/** Custom WebSocket close code sent when an overlay token is revoked. */
export const OVERLAY_WS_CLOSE_REVOKED = 4001

/** Custom WebSocket close code sent when a slow overlay consumer exceeds backpressure thresholds. */
export const OVERLAY_WS_CLOSE_SLOW_CONSUMER = 4008

/** Standard WebSocket close code sent when shutting down the overlay server. */
export const OVERLAY_WS_CLOSE_GOING_AWAY = 1001

/** Hard global connection ceiling across overlay WS + SSE streams. */
export const DEFAULT_MAX_OVERLAY_CONNECTIONS = 64

/** Hard per-token connection ceiling across overlay WS + SSE streams. */
export const DEFAULT_MAX_OVERLAY_CONNECTIONS_PER_TOKEN = 16

/** Hard maximum inbound WebSocket frame payload size in bytes for read-only overlay clients. */
export const DEFAULT_OVERLAY_WS_MAX_PAYLOAD_BYTES = 4_096

/** Slow-consumer WebSocket `bufferedAmount` backpressure threshold in bytes (256 KiB). */
export const DEFAULT_OVERLAY_WS_MAX_BUFFERED_BYTES = 256 * 1024

/** Hardened Content-Security-Policy header for OBS overlay HTML documents (zero inline scripts). */
export const OVERLAY_CSP_HEADER =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; frame-ancestors 'self' obs:; base-uri 'none'; form-action 'none'"

const HTTP_STATUS_OK = 200
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_METHOD_NOT_ALLOWED = 405
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const MAX_DANMAKU_RING_SIZE = 50
const MAX_JUKEBOX_QUEUE_PREVIEW = 10
const MAX_CONSECUTIVE_SLOW_DROPS = 3
const FALLBACK_GUARD_OVERLAY_LABEL = '大航海'
const OVERLAY_TOKEN_HEADER = 'x-overlay-token'
const OVERLAY_WS_RELATIVE_PATH = '/ws'
const DUMMY_URL_BASE = 'http://127.0.0.1'
const OVERLAY_WS_PROTOCOL_PREFIX = 'elysia-overlay.'
const OVERLAY_WS_SUBPROTOCOL_NAME = 'elysia-overlay'
const SAFE_CSS_VALUE_PATTERN = /^[a-zA-Z0-9\s#(),.%_-]{1,64}$/
const DANGEROUS_CSS_PATTERN = /(?:url\s*\(|expression\s*\(|javascript:|import|@)/i

const VIEW_SET: ReadonlySet<string> = new Set(ALL_OVERLAY_VIEWS)
const VIEW_TITLES: Readonly<Record<OverlayViewKind, string>> = {
  [OverlayViewKind.DANMAKU]: 'Elysia Live · Danmaku Overlay',
  [OverlayViewKind.SUBTITLE]: 'Elysia Live · Subtitle Overlay',
  [OverlayViewKind.JUKEBOX]: 'Elysia Live · Jukebox Overlay',
  [OverlayViewKind.STATUS]: 'Elysia Live · Status Overlay',
}
const HTTP_STATUS_TEXT: Readonly<Record<number, string>> = {
  [HTTP_STATUS_BAD_REQUEST]: 'Bad Request',
  [HTTP_STATUS_UNAUTHORIZED]: 'Unauthorized',
  [HTTP_STATUS_FORBIDDEN]: 'Forbidden',
  [HTTP_STATUS_NOT_FOUND]: 'Not Found',
  [HTTP_STATUS_TOO_MANY_REQUESTS]: 'Too Many Requests',
}

/**
 * Sanitized danmaku/gift/SC/guard display frame pushed strictly to `/overlay/danmaku`.
 * Never contains internal `userId`, private viewer notes, or admin metadata.
 */
export interface OverlayDanmakuFrame {
  readonly id: string
  readonly kind: string
  readonly viewerName: string
  readonly guardLevel: number
  readonly medalName?: string
  readonly medalLevel?: number
  readonly text: string
  readonly giftName?: string
  readonly giftCount?: number
  readonly priceFen: number
  readonly timestamp: number
}

/**
 * Sanitized subtitle state pushed strictly to `/overlay/subtitle`.
 */
export interface OverlaySubtitleSnapshot {
  readonly text: string
  readonly emotion: string | null
  readonly isVisible: boolean
  readonly updatedAt: number
}

/**
 * Sanitized jukebox track entry pushed strictly to `/overlay/jukebox`.
 */
export interface OverlayJukeboxTrackView {
  readonly title: string
  readonly artist: string
  readonly album: string
  readonly durationMs: number
  readonly coverUrl: string
  readonly userName: string
  readonly isIdle: boolean
}

/**
 * Sanitized jukebox state pushed strictly to `/overlay/jukebox`.
 */
export interface OverlayJukeboxSnapshot {
  readonly current: OverlayJukeboxTrackView | null
  readonly next: readonly OverlayJukeboxTrackView[]
  readonly paused: boolean
  readonly updatedAt: number
}

/**
 * Sanitized public live status summary pushed strictly to `/overlay/status`.
 */
export interface OverlayStatusSnapshot {
  readonly roomId: string
  readonly isLive: boolean
  readonly onlineCount: number
  readonly emotion: string | null
  readonly audioLevels: {
    readonly musicRms: number
    readonly voiceRms: number
  }
  readonly aiPaused: boolean
  readonly updatedAt: number
}

/**
 * Options configuring {@link OverlayServer}.
 */
export interface OverlayServerOptions {
  /** Active `ctx.db` service storing `live_studio__overlay_tokens`. */
  readonly db: DatabaseService
  /** Optional wall-clock override returning UTC epoch milliseconds. */
  readonly now?: () => number
  /** Maximum concurrent WS + SSE connections across all tokens (defaults to `64`). */
  readonly maxTotalConnections?: number
  /** Maximum concurrent WS + SSE connections per overlay token (defaults to `16`). */
  readonly maxConnectionsPerToken?: number
  /** Maximum inbound WebSocket payload bytes accepted by `wsServer` (defaults to `4096`). */
  readonly wsMaxPayloadBytes?: number
  /** Maximum per-socket `bufferedAmount` bytes before dropping/disconnecting (defaults to `256 KiB`). */
  readonly wsMaxBufferedBytes?: number
}

interface OverlaySseClient {
  readonly tokenId: string
  readonly view: OverlayViewKind
  readonly sendChunk: (chunk: string) => void
  readonly close: () => void
}

interface OverlayWsClient {
  readonly tokenId: string
  readonly view: OverlayViewKind
  readonly socket: WebSocket
  slowDropCount: number
}

type OverlayAuthOutcome =
  | {
      readonly isAuthorized: true
      readonly token: OverlayTokenRecord
      readonly effectiveView: OverlayViewKind
    }
  | { readonly isAuthorized: false; readonly status: 401 | 403; readonly reason: string }

/**
 * Escape untrusted text for safe HTML element and attribute interpolation (prevents XSS).
 *
 * @param rawValue - Untrusted string value.
 * @returns HTML-escaped string.
 */
export function escapeHtml(rawValue: string): string {
  return rawValue
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Sanitize an overlay CSS variable value against CSS/HTML injection payloads.
 *
 * @param rawValue - Candidate CSS value from persisted token style metadata.
 * @param fallback - Safe default CSS value used when `rawValue` is absent or rejected.
 * @returns Validated CSS value string.
 */
export function sanitizeOverlayCssValue(rawValue: unknown, fallback: string): string {
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number') return fallback
  const trimmed = String(rawValue).trim()
  if (!SAFE_CSS_VALUE_PATTERN.test(trimmed) || DANGEROUS_CSS_PATTERN.test(trimmed)) {
    return fallback
  }
  return trimmed
}

function isValidOverlayView(value: string | undefined): value is OverlayViewKind {
  return value !== undefined && VIEW_SET.has(value)
}

function parseTokenFromProtocolHeader(
  rawHeader: string | readonly string[] | undefined,
): string | null {
  if (rawHeader === undefined) return null
  const joined = typeof rawHeader === 'string' ? rawHeader : rawHeader.join(',')
  for (const rawPart of joined.split(',')) {
    const part = rawPart.trim()
    if (part.startsWith(OVERLAY_TOKEN_PREFIX)) return part
    if (part.startsWith(OVERLAY_WS_PROTOCOL_PREFIX)) {
      const candidate = part.slice(OVERLAY_WS_PROTOCOL_PREFIX.length)
      if (candidate.startsWith(OVERLAY_TOKEN_PREFIX)) return candidate
    }
  }
  return null
}

function readHeaderString(
  headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
  headerName: string,
): string | readonly string[] | undefined {
  if (headers instanceof Headers) {
    return headers.get(headerName) ?? undefined
  }
  const lower = headerName.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

/**
 * Extract an independent read-only overlay token strictly from `?token=`, `X-Overlay-Token`,
 * or `Sec-WebSocket-Protocol` — explicitly ignoring admin `Cookie` and `Authorization` headers.
 *
 * @param rawUrl - Request URL string (absolute or relative).
 * @param headers - Request headers (`Headers` or Node raw header record).
 * @returns Extracted raw `otk_*` candidate string, or `null` if absent.
 */
export function extractOverlayToken(
  rawUrl: string,
  headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
): string | null {
  let queryToken: string | null = null
  try {
    queryToken = new URL(rawUrl, DUMMY_URL_BASE).searchParams.get('token')
  } catch {
    return null
  }
  if (queryToken !== null && queryToken.length > 0) return queryToken.trim()

  const headerToken = readHeaderString(headers, OVERLAY_TOKEN_HEADER)
  if (typeof headerToken === 'string' && headerToken.trim().length > 0) {
    return headerToken.trim()
  }
  return parseTokenFromProtocolHeader(readHeaderString(headers, 'sec-websocket-protocol'))
}

function writeRawUpgradeHttpError(
  socket: WebuiPublicAppUpgradeContextSeam['socket'],
  status: number,
  message: string,
): void {
  const statusText = HTTP_STATUS_TEXT[status] ?? 'Error'
  const body = JSON.stringify({ ok: false, error: message })
  const response = [
    `HTTP/1.1 ${String(status)} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${String(Buffer.byteLength(body, 'utf8'))}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n')
  socket.write(response)
  socket.destroy()
}

function formatOverlayDanmakuText(event: LiveNormalizedEvent): string {
  if (event.eventType === InstantRuleEventType.GUARD) {
    const tierLabel = formatGuardLevelName(event.guardLevel, FALLBACK_GUARD_OVERLAY_LABEL)
    return `开通 ${tierLabel} x${String(event.guardCount ?? 1)}${event.guardUnit ?? ''}`
  }
  if (event.eventType === InstantRuleEventType.GIFT) {
    return (
      event.text ?? (event.giftName ? `${event.giftName} x${String(event.giftCount ?? 1)}` : '')
    )
  }
  return event.text ?? ''
}

function sanitizeJukeboxTrack(
  item: JukeboxSnapshotSeam['current'],
): OverlayJukeboxTrackView | null {
  if (item === null) return null
  return Object.freeze({
    title: item.title,
    artist: item.artist,
    album: item.album,
    durationMs: item.durationMs,
    coverUrl: item.coverUrl.startsWith('https://') ? item.coverUrl : '',
    userName: item.userName,
    isIdle: item.isIdle,
  })
}

function renderOverlayBodyHtml(view: OverlayViewKind, snapshot: unknown): string {
  switch (view) {
    case OverlayViewKind.DANMAKU: {
      const items = snapshot as readonly OverlayDanmakuFrame[]
      const rows = items
        .map(
          (item) =>
            `<li class="dm-item" data-kind="${escapeHtml(item.kind)}"><span class="dm-user">${escapeHtml(item.viewerName)}</span><span class="dm-text">${escapeHtml(item.text)}</span></li>`,
        )
        .join('')
      return `<ul id="overlay-danmaku" class="overlay-list">${rows}</ul>`
    }
    case OverlayViewKind.SUBTITLE: {
      const sub = snapshot as OverlaySubtitleSnapshot
      const emotionAttr = sub.emotion !== null ? escapeHtml(sub.emotion) : ''
      return `<div id="overlay-subtitle" data-visible="${String(sub.isVisible)}" data-emotion="${emotionAttr}">${escapeHtml(sub.text)}</div>`
    }
    case OverlayViewKind.JUKEBOX: {
      const jukebox = snapshot as OverlayJukeboxSnapshot
      const title = jukebox.current ? escapeHtml(jukebox.current.title) : 'Idle'
      const artist = jukebox.current ? escapeHtml(jukebox.current.artist) : ''
      return `<div id="overlay-jukebox" data-paused="${String(jukebox.paused)}"><span class="jb-title">${title}</span><span class="jb-artist">${artist}</span></div>`
    }
    case OverlayViewKind.STATUS: {
      const status = snapshot as OverlayStatusSnapshot
      return `<div id="overlay-status" data-live="${String(status.isLive)}"><span class="st-online">${String(status.onlineCount)}</span><span class="st-emotion">${escapeHtml(status.emotion ?? '')}</span></div>`
    }
  }
}

function renderOverlayDocumentHtml(
  view: OverlayViewKind,
  token: OverlayTokenRecord,
  snapshot: unknown,
): string {
  const fontFamily = sanitizeOverlayCssValue(token.style.fontFamily, 'system-ui, sans-serif')
  const fontSize = sanitizeOverlayCssValue(token.style.fontSize, '18px')
  const textColor = sanitizeOverlayCssValue(token.style.color, '#ffffff')
  const title = escapeHtml(VIEW_TITLES[view])
  const label = escapeHtml(token.label)
  const bodyHtml = renderOverlayBodyHtml(view, snapshot)

  return [
    '<!doctype html>',
    `<html lang="zh-CN" data-overlay-view="${escapeHtml(view)}" data-overlay-label="${label}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<title>${title}</title>`,
    `<style>:root{--overlay-font:${fontFamily};--overlay-size:${fontSize};--overlay-color:${textColor}}html,body{margin:0;padding:0;background:transparent;color:var(--overlay-color);font-family:var(--overlay-font);font-size:var(--overlay-size);overflow:hidden}#overlay-subtitle{transition:opacity .24s ease}#overlay-subtitle[data-visible="false"]{opacity:0}.overlay-list{list-style:none;margin:0;padding:8px;display:flex;flex-direction:column;gap:6px}.dm-item{display:flex;align-items:baseline;gap:6px}.jb-progress{height:4px;background:rgba(255,255,255,.2);border-radius:999px;overflow:hidden}.jb-progress-fill{height:100%;width:0;background:currentColor}.st-meters{display:flex;gap:6px}.st-meter-bar{width:48px;height:6px;background:rgba(255,255,255,.2);border-radius:999px;overflow:hidden}.st-meter-fill{height:100%;width:0;background:currentColor}</style>`,
    '</head>',
    `<body>${bodyHtml}<script src="${OVERLAY_CLIENT_SCRIPT_PATH}" defer></script></body>`,
    '</html>',
  ].join('')
}

/**
 * Read-only OBS overlay HTTP/SSE/WebSocket server strictly isolated from admin sessions.
 */
export class OverlayServer {
  private readonly db: DatabaseService
  private readonly now: () => number
  private readonly maxTotalConnections: number
  private readonly maxConnectionsPerToken: number
  private readonly wsMaxBufferedBytes: number
  private readonly app: Hono
  private readonly wsServer: WebSocketServer
  private readonly wsClients = new Set<OverlayWsClient>()
  private readonly sseClients = new Set<OverlaySseClient>()
  private readonly danmakuFrames: OverlayDanmakuFrame[] = []
  private subtitleState: OverlaySubtitleSnapshot
  private jukeboxState: OverlayJukeboxSnapshot
  private statusState: OverlayStatusSnapshot

  /**
   * Construct an {@link OverlayServer}.
   *
   * @param options - Active database handle and optional clock/limit overrides.
   */
  constructor(options: OverlayServerOptions) {
    this.db = options.db
    this.now = options.now ?? (() => Date.now())
    this.maxTotalConnections = Math.max(
      1,
      Math.trunc(options.maxTotalConnections ?? DEFAULT_MAX_OVERLAY_CONNECTIONS),
    )
    this.maxConnectionsPerToken = Math.max(
      1,
      Math.trunc(options.maxConnectionsPerToken ?? DEFAULT_MAX_OVERLAY_CONNECTIONS_PER_TOKEN),
    )
    const wsMaxPayloadBytes = Math.max(
      64,
      Math.trunc(options.wsMaxPayloadBytes ?? DEFAULT_OVERLAY_WS_MAX_PAYLOAD_BYTES),
    )
    this.wsMaxBufferedBytes = Math.max(
      1_024,
      Math.trunc(options.wsMaxBufferedBytes ?? DEFAULT_OVERLAY_WS_MAX_BUFFERED_BYTES),
    )
    const initialTs = this.now()
    this.subtitleState = Object.freeze({
      text: '',
      emotion: null,
      isVisible: false,
      updatedAt: initialTs,
    })
    this.jukeboxState = Object.freeze({
      current: null,
      next: Object.freeze([]),
      paused: false,
      updatedAt: initialTs,
    })
    this.statusState = Object.freeze({
      roomId: '',
      isLive: false,
      onlineCount: 0,
      emotion: null,
      audioLevels: Object.freeze({ musicRms: 0, voiceRms: 0 }),
      aiPaused: false,
      updatedAt: initialTs,
    })
    this.wsServer = new WebSocketServer({
      noServer: true,
      maxPayload: wsMaxPayloadBytes,
      handleProtocols: (protocols) => {
        if (protocols.has(OVERLAY_WS_SUBPROTOCOL_NAME)) return OVERLAY_WS_SUBPROTOCOL_NAME
        for (const candidate of protocols) {
          if (
            candidate.startsWith(OVERLAY_WS_PROTOCOL_PREFIX) ||
            candidate.startsWith(OVERLAY_TOKEN_PREFIX)
          ) {
            return candidate
          }
        }
        return false
      },
    })
    this.app = this.createHonoApp()
  }

  /** Underlying Hono sub-app mounted at `/overlay` via `ctx.webui.registerPublicApp`. */
  get honoApp(): Hono {
    return this.app
  }

  /** Total active read-only overlay connections (WebSocket + SSE). */
  get connectedOverlays(): number {
    return this.wsClients.size + this.sseClients.size
  }

  /**
   * Record a normalized live event into the sanitized `danmaku` overlay stream and fan out frames.
   *
   * @param event - Normalized live event (danmaku, gift, SC, guard, etc.).
   */
  pushDanmakuEvent(event: LiveNormalizedEvent): void {
    const isGiftEvent = event.eventType === InstantRuleEventType.GIFT
    const frame: OverlayDanmakuFrame = Object.freeze({
      id: event.eventId,
      kind: event.eventType,
      viewerName: event.viewer?.name ?? '',
      guardLevel: event.guardLevel ?? event.viewer?.guardLevel ?? 0,
      medalName: event.viewer?.medal?.wearing ? event.viewer.medal.name : undefined,
      medalLevel: event.viewer?.medal?.wearing ? event.viewer.medal.level : undefined,
      text: formatOverlayDanmakuText(event),
      giftName: isGiftEvent ? event.giftName : undefined,
      giftCount: isGiftEvent ? event.giftCount : undefined,
      priceFen: event.priceFen ?? 0,
      timestamp: event.timestamp,
    })

    this.danmakuFrames.push(frame)
    if (this.danmakuFrames.length > MAX_DANMAKU_RING_SIZE) {
      this.danmakuFrames.shift()
    }
    this.broadcastViewFrame(OverlayViewKind.DANMAKU, 'danmaku.item', frame)
  }

  /**
   * Publish a `subtitle.show` frame strictly to `subtitle`-authorized overlay streams.
   *
   * @param text - Clean spoken subtitle text.
   * @param emotion - Optional emotion tag key.
   */
  showSubtitle(text: string, emotion: string | null): void {
    this.subtitleState = Object.freeze({
      text,
      emotion,
      isVisible: true,
      updatedAt: this.now(),
    })
    this.broadcastViewFrame(OverlayViewKind.SUBTITLE, 'subtitle.show', this.subtitleState)
  }

  /**
   * Clear the active subtitle and broadcast `subtitle.clear` to `subtitle` overlay streams.
   */
  clearSubtitle(): void {
    this.subtitleState = Object.freeze({
      text: '',
      emotion: null,
      isVisible: false,
      updatedAt: this.now(),
    })
    this.broadcastViewFrame(OverlayViewKind.SUBTITLE, 'subtitle.clear', this.subtitleState)
  }

  /**
   * Update the sanitized jukebox overlay snapshot and push `jukebox.snapshot`.
   *
   * @param snapshot - Latest snapshot from `ctx.jukebox`.
   */
  updateJukeboxSnapshot(snapshot: JukeboxSnapshotSeam): void {
    const nextTracks: OverlayJukeboxTrackView[] = []
    for (const item of snapshot.queue.slice(0, MAX_JUKEBOX_QUEUE_PREVIEW)) {
      const sanitized = sanitizeJukeboxTrack(item)
      if (sanitized !== null) nextTracks.push(sanitized)
    }
    this.jukeboxState = Object.freeze({
      current: sanitizeJukeboxTrack(snapshot.current),
      next: Object.freeze(nextTracks),
      paused: snapshot.paused,
      updatedAt: this.now(),
    })
    this.broadcastViewFrame(OverlayViewKind.JUKEBOX, 'jukebox.snapshot', this.jukeboxState)
  }

  /**
   * Update public live status summary fields and broadcast `status.update` to `status` streams.
   *
   * @param patch - Partial public status fields to merge.
   */
  updateStatus(
    patch: Partial<{
      readonly roomId: string
      readonly isLive: boolean
      readonly onlineCount: number
      readonly emotion: string | null
      readonly audioLevels: { readonly musicRms: number; readonly voiceRms: number }
      readonly aiPaused: boolean
    }>,
  ): void {
    this.statusState = Object.freeze({
      roomId: patch.roomId ?? this.statusState.roomId,
      isLive: patch.isLive ?? this.statusState.isLive,
      onlineCount: patch.onlineCount ?? this.statusState.onlineCount,
      emotion: patch.emotion !== undefined ? patch.emotion : this.statusState.emotion,
      audioLevels: patch.audioLevels
        ? Object.freeze({ ...patch.audioLevels })
        : this.statusState.audioLevels,
      aiPaused: patch.aiPaused ?? this.statusState.aiPaused,
      updatedAt: this.now(),
    })
    this.broadcastViewFrame(OverlayViewKind.STATUS, 'status.update', this.statusState)
  }

  /**
   * Return the view-clipped sanitized snapshot for a single authorized {@link OverlayViewKind}.
   *
   * @param view - Target authorized overlay view.
   * @returns Sanitized view-only snapshot object.
   */
  getViewSnapshot(view: OverlayViewKind): unknown {
    switch (view) {
      case OverlayViewKind.DANMAKU:
        return Object.freeze([...this.danmakuFrames])
      case OverlayViewKind.SUBTITLE:
        return this.subtitleState
      case OverlayViewKind.JUKEBOX:
        return this.jukeboxState
      case OverlayViewKind.STATUS:
        return this.statusState
    }
  }

  /**
   * Immediately disconnect all active WebSocket and SSE overlay connections bound to `tokenId`.
   *
   * @param tokenId - Revoked overlay token ID.
   * @returns Number of active connections terminated.
   */
  disconnectToken(tokenId: string): number {
    let closedCount = 0
    for (const client of [...this.wsClients]) {
      if (client.tokenId !== tokenId) continue
      this.wsClients.delete(client)
      client.socket.close(OVERLAY_WS_CLOSE_REVOKED, 'Overlay token revoked')
      closedCount += 1
    }
    for (const sseClient of [...this.sseClients]) {
      if (sseClient.tokenId !== tokenId) continue
      this.sseClients.delete(sseClient)
      sseClient.close()
      closedCount += 1
    }
    return closedCount
  }

  /**
   * Handle an HTTP WebSocket upgrade delegated by `ctx.webui.registerPublicApp('/overlay', ...)`.
   *
   * Validates independent read-only token (`401`) and requested view authorization (`403`)
   * strictly BEFORE completing the WebSocket handshake.
   *
   * @param upgradeCtx - Sanitized public upgrade context supplied by `@elysia-ai/webui`.
   */
  async handleUpgrade(upgradeCtx: WebuiPublicAppUpgradeContextSeam): Promise<void> {
    const parsedRequest = this.parseUpgradeRequestOrReject(upgradeCtx)
    if (parsedRequest === null) return

    const auth = await this.authenticateOverlayRequest(
      parsedRequest.tokenCandidate,
      parsedRequest.requestedView,
    )
    if (!auth.isAuthorized) {
      writeRawUpgradeHttpError(upgradeCtx.socket, auth.status, auth.reason)
      return
    }

    const limitError = this.checkConnectionLimits(auth.token.id)
    if (limitError !== null) {
      writeRawUpgradeHttpError(upgradeCtx.socket, HTTP_STATUS_TOO_MANY_REQUESTS, limitError)
      return
    }

    this.completeReadOnlyWsUpgrade(upgradeCtx, auth.token.id, auth.effectiveView)
  }

  private parseUpgradeRequestOrReject(upgradeCtx: WebuiPublicAppUpgradeContextSeam): {
    readonly requestedView: OverlayViewKind | null
    readonly tokenCandidate: string | null
  } | null {
    if (
      upgradeCtx.pathname !== OVERLAY_WS_PATHNAME &&
      upgradeCtx.pathname !== OVERLAY_WS_RELATIVE_PATH
    ) {
      writeRawUpgradeHttpError(
        upgradeCtx.socket,
        HTTP_STATUS_NOT_FOUND,
        'Overlay WebSocket path not found',
      )
      return null
    }
    const rawUrl = upgradeCtx.request.url ?? OVERLAY_WS_PATHNAME
    let rawView: string | null = null
    try {
      rawView = new URL(rawUrl, DUMMY_URL_BASE).searchParams.get('view')
    } catch {
      writeRawUpgradeHttpError(
        upgradeCtx.socket,
        HTTP_STATUS_BAD_REQUEST,
        'Malformed overlay WS URL',
      )
      return null
    }
    let requestedView: OverlayViewKind | null = null
    if (rawView !== null) {
      if (!isValidOverlayView(rawView)) {
        writeRawUpgradeHttpError(upgradeCtx.socket, HTTP_STATUS_NOT_FOUND, 'Unknown overlay view')
        return null
      }
      requestedView = rawView
    }
    return {
      requestedView,
      tokenCandidate: extractOverlayToken(rawUrl, upgradeCtx.request.headers),
    }
  }

  /**
   * Close all active overlay WebSocket and SSE connections during plugin teardown.
   */
  closeAll(): void {
    for (const client of [...this.wsClients]) {
      client.socket.close(OVERLAY_WS_CLOSE_GOING_AWAY, 'Overlay server shutting down')
    }
    this.wsClients.clear()
    for (const sseClient of [...this.sseClients]) {
      sseClient.close()
    }
    this.sseClients.clear()
    this.wsServer.close()
  }

  private createHonoApp(): Hono {
    const app = new Hono()

    app.use('*', async (c, next) => {
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
        return c.json(
          { ok: false, error: 'Overlay endpoints are strictly read-only' },
          HTTP_STATUS_METHOD_NOT_ALLOWED,
        )
      }
      return next()
    })

    app.get('/client.js', () => this.handleClientScriptRequest())
    app.get('/events', (c) => this.handleSseRequest(c))
    app.get('/snapshot/:view', (c) => this.handleSnapshotRequest(c))
    app.get('/:view', (c) => this.handleViewHtmlRequest(c))
    return app
  }

  private handleClientScriptRequest(): Response {
    return new Response(OVERLAY_CLIENT_SCRIPT, {
      status: HTTP_STATUS_OK,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
    })
  }

  private countConnectionsForToken(tokenId: string): number {
    let count = 0
    for (const client of this.wsClients) {
      if (client.tokenId === tokenId) count += 1
    }
    for (const sseClient of this.sseClients) {
      if (sseClient.tokenId === tokenId) count += 1
    }
    return count
  }

  private checkConnectionLimits(tokenId: string): string | null {
    if (this.connectedOverlays >= this.maxTotalConnections) {
      return `Overlay global connection limit (${String(this.maxTotalConnections)}) exceeded`
    }
    if (this.countConnectionsForToken(tokenId) >= this.maxConnectionsPerToken) {
      return `Overlay per-token connection limit (${String(this.maxConnectionsPerToken)}) exceeded`
    }
    return null
  }

  private async authenticateOverlayRequest(
    rawToken: string | null,
    requiredView: OverlayViewKind | null,
  ): Promise<OverlayAuthOutcome> {
    if (rawToken === null) {
      return {
        isAuthorized: false,
        status: HTTP_STATUS_UNAUTHORIZED,
        reason: 'Missing overlay token',
      }
    }
    const nowMs = this.now()
    const token = await verifyOverlayTokenRecord(this.db, rawToken, nowMs, {
      shouldTouchLastUsed: false,
    })
    if (token === null) {
      return {
        isAuthorized: false,
        status: HTTP_STATUS_UNAUTHORIZED,
        reason: 'Invalid, revoked, or expired overlay token',
      }
    }
    if (requiredView !== null && !token.allowedViews.includes(requiredView)) {
      return {
        isAuthorized: false,
        status: HTTP_STATUS_FORBIDDEN,
        reason: `Overlay token is not authorized for view "${requiredView}"`,
      }
    }
    const effectiveView = requiredView ?? token.allowedViews[0]
    if (effectiveView === undefined) {
      return {
        isAuthorized: false,
        status: HTTP_STATUS_FORBIDDEN,
        reason: 'Token has no authorized views',
      }
    }
    await touchOverlayTokenLastUsed(this.db, token.id, nowMs)
    return {
      isAuthorized: true,
      token: Object.freeze({ ...token, lastUsedAt: nowMs }),
      effectiveView,
    }
  }

  private async handleViewHtmlRequest(c: HonoContext): Promise<Response> {
    const viewParam = c.req.param('view')
    if (!isValidOverlayView(viewParam)) {
      return c.json({ ok: false, error: 'Unknown overlay view' }, HTTP_STATUS_NOT_FOUND)
    }

    const tokenCandidate = extractOverlayToken(c.req.url, c.req.raw.headers)
    const auth = await this.authenticateOverlayRequest(tokenCandidate, viewParam)
    if (!auth.isAuthorized) {
      return c.json({ ok: false, error: auth.reason }, auth.status)
    }

    const html = renderOverlayDocumentHtml(viewParam, auth.token, this.getViewSnapshot(viewParam))
    return new Response(html, {
      status: HTTP_STATUS_OK,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': OVERLAY_CSP_HEADER,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      },
    })
  }

  private async handleSnapshotRequest(c: HonoContext): Promise<Response> {
    const viewParam = c.req.param('view')
    if (!isValidOverlayView(viewParam)) {
      return c.json({ ok: false, error: 'Unknown overlay view' }, HTTP_STATUS_NOT_FOUND)
    }

    const tokenCandidate = extractOverlayToken(c.req.url, c.req.raw.headers)
    const auth = await this.authenticateOverlayRequest(tokenCandidate, viewParam)
    if (!auth.isAuthorized) {
      return c.json({ ok: false, error: auth.reason }, auth.status)
    }

    return c.json(
      { ok: true, view: viewParam, snapshot: this.getViewSnapshot(viewParam) },
      HTTP_STATUS_OK,
      { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    )
  }

  private async handleSseRequest(c: HonoContext): Promise<Response> {
    const viewParam = new URL(c.req.url, DUMMY_URL_BASE).searchParams.get('view') ?? undefined
    if (!isValidOverlayView(viewParam)) {
      return c.json(
        { ok: false, error: 'Valid overlay view query parameter is required' },
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    const tokenCandidate = extractOverlayToken(c.req.url, c.req.raw.headers)
    const auth = await this.authenticateOverlayRequest(tokenCandidate, viewParam)
    if (!auth.isAuthorized) {
      return c.json({ ok: false, error: auth.reason }, auth.status)
    }

    const limitError = this.checkConnectionLimits(auth.token.id)
    if (limitError !== null) {
      return c.json({ ok: false, error: limitError }, HTTP_STATUS_TOO_MANY_REQUESTS)
    }

    const stream = this.createSseReadableStream(auth.token.id, viewParam, c.req.raw.signal)
    return new Response(stream, {
      status: HTTP_STATUS_OK,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }

  private createSseReadableStream(
    tokenId: string,
    view: OverlayViewKind,
    signal: AbortSignal,
  ): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder()
    let registeredClient: OverlaySseClient | null = null

    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        let isClosed = false
        let slowDropCount = 0
        const closeClient = (): void => {
          if (isClosed) return
          isClosed = true
          if (registeredClient !== null) this.sseClients.delete(registeredClient)
          try {
            controller.close()
          } catch {
            // Stream may already be closed by consumer disconnect.
          }
        }
        registeredClient = {
          tokenId,
          view,
          sendChunk: (chunk: string) => {
            if (isClosed) return
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              slowDropCount += 1
              if (slowDropCount >= MAX_CONSECUTIVE_SLOW_DROPS) {
                closeClient()
              }
              return
            }
            slowDropCount = 0
            try {
              controller.enqueue(encoder.encode(chunk))
            } catch {
              closeClient()
            }
          },
          close: closeClient,
        }
        this.sseClients.add(registeredClient)
        signal.addEventListener('abort', closeClient, { once: true })
        const helloPayload = JSON.stringify({
          type: 'hello',
          view,
          snapshot: this.getViewSnapshot(view),
        })
        registeredClient.sendChunk(`event: hello\ndata: ${helloPayload}\n\n`)
      },
      cancel: () => {
        if (registeredClient !== null) this.sseClients.delete(registeredClient)
      },
    })
  }

  private completeReadOnlyWsUpgrade(
    upgradeCtx: WebuiPublicAppUpgradeContextSeam,
    tokenId: string,
    view: OverlayViewKind,
  ): void {
    const incomingReq = upgradeCtx.request as unknown as IncomingMessage
    const duplexSocket = upgradeCtx.socket as unknown as Duplex
    const headBuffer = Buffer.from(upgradeCtx.head)

    this.wsServer.handleUpgrade(incomingReq, duplexSocket, headBuffer, (ws) => {
      const client: OverlayWsClient = { tokenId, view, socket: ws, slowDropCount: 0 }
      this.wsClients.add(client)

      const cleanup = (): void => {
        this.wsClients.delete(client)
      }
      ws.once('close', cleanup)
      ws.once('error', cleanup)
      // Overlay WebSockets are strictly read-only; inbound client messages are ignored.
      ws.on('message', () => {})

      const helloFrame = JSON.stringify({
        type: 'hello',
        view,
        snapshot: this.getViewSnapshot(view),
      })
      ws.send(helloFrame)
    })
  }

  private broadcastViewFrame(view: OverlayViewKind, eventName: string, payload: unknown): void {
    const serialized = JSON.stringify({ type: eventName, view, payload })
    for (const client of [...this.wsClients]) {
      if (client.view !== view) continue
      if (client.socket.readyState !== client.socket.OPEN) continue
      if (client.socket.bufferedAmount > this.wsMaxBufferedBytes) {
        client.slowDropCount += 1
        if (
          client.slowDropCount >= MAX_CONSECUTIVE_SLOW_DROPS ||
          client.socket.bufferedAmount > this.wsMaxBufferedBytes * 2
        ) {
          this.wsClients.delete(client)
          client.socket.close(OVERLAY_WS_CLOSE_SLOW_CONSUMER, 'Slow overlay consumer')
        }
        continue
      }
      client.slowDropCount = 0
      client.socket.send(serialized)
    }
    const sseFrame = `event: ${eventName}\ndata: ${serialized}\n\n`
    for (const sseClient of [...this.sseClients]) {
      if (sseClient.view === view) {
        sseClient.sendChunk(sseFrame)
      }
    }
  }
}
