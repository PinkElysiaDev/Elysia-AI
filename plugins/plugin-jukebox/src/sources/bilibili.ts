/**
 * Bilibili video/audio (`bilibili`) source adapter for `@elysia-ai/plugin-jukebox`.
 */

import { isPlainRecord } from '@elysia-ai/kernel'
import {
  createJukeboxError,
  JukeboxErrorCode,
  type JukeboxTrack,
  MusicSourceKind,
} from '../config.ts'
import { isHostAllowedForSource } from '../ssrf-guard.ts'
import {
  readJsonNonNegativeNumber,
  readJsonString,
  safeSourceFetchJson,
  validateResolvedStreamUrl,
} from './http-client.ts'
import type { MusicSourceAdapter, MusicSourceContext, ResolvedAudioStream } from './types.ts'

const BILIBILI_REFERER = 'https://www.bilibili.com/'
const BILIBILI_BVID_PATTERN = /(BV[0-9A-Za-z]{10})/
const BILIBILI_AUDIO_ID_PATTERN = /\bau(\d{3,16})\b/i
const BILIBILI_EXACT_ID_PATTERN = /^(?:BV[0-9A-Za-z]{10}|au\d{3,16})$/i
const HTML_EM_TAG_PATTERN = /<\/?em[^>]*>/gi
const DURATION_SPLIT_PATTERN = ':'
const SECONDS_PER_MINUTE = 60
const MS_PER_SECOND = 1_000
const BILIBILI_DASH_FNVAL = '16'

function stripSearchHighlightTags(rawTitle: string): string {
  return rawTitle.replace(HTML_EM_TAG_PATTERN, '').trim()
}

function parseBilibiliDurationMs(rawDuration: unknown): number {
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0) {
    return rawDuration * MS_PER_SECOND
  }
  if (typeof rawDuration !== 'string' || rawDuration.trim().length === 0) return 0

  const segments = rawDuration.trim().split(DURATION_SPLIT_PATTERN)
  let totalSeconds = 0
  for (const segment of segments) {
    const numeric = Number(segment)
    if (!Number.isFinite(numeric) || numeric < 0) return 0
    totalSeconds = totalSeconds * SECONDS_PER_MINUTE + numeric
  }
  return totalSeconds * MS_PER_SECOND
}

function mapBilibiliItemToTrack(rawItem: Record<string, unknown>): JukeboxTrack | null {
  const bvid = readJsonString(rawItem, 'bvid')
  const rawAudioId = readJsonString(rawItem, 'auid')
  const songId = bvid.length > 0 ? bvid : rawAudioId.length > 0 ? `au${rawAudioId}` : ''
  const title = stripSearchHighlightTags(readJsonString(rawItem, 'title'))
  if (songId.length === 0 || title.length === 0) return null

  const ownerObj = isPlainRecord(rawItem.owner) ? rawItem.owner : null
  const artist =
    readJsonString(rawItem, 'author') || (ownerObj !== null ? readJsonString(ownerObj, 'name') : '')
  const rawCover = readJsonString(rawItem, 'pic')
  const coverUrl = rawCover.startsWith('//') ? `https:${rawCover}` : rawCover

  return Object.freeze({
    source: MusicSourceKind.BILIBILI,
    songId,
    title,
    artist,
    album: '',
    durationMs: parseBilibiliDurationMs(rawItem.duration),
    coverUrl,
  })
}

function parseBilibiliUrl(rawUrl: string): string | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (!isHostAllowedForSource(parsedUrl.hostname, MusicSourceKind.BILIBILI)) return null

  const bvidMatch = BILIBILI_BVID_PATTERN.exec(parsedUrl.pathname)
  if (bvidMatch?.[1] !== undefined) return bvidMatch[1]

  const audioMatch = BILIBILI_AUDIO_ID_PATTERN.exec(parsedUrl.pathname)
  if (audioMatch?.[1] !== undefined) return `au${audioMatch[1]}`
  return null
}

function extractBilibiliAudioStreamUrl(payload: unknown): string {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.data)) return ''
  const dataObj = payload.data
  if (isPlainRecord(dataObj.dash) && Array.isArray(dataObj.dash.audio)) {
    const firstAudio = dataObj.dash.audio.find(isPlainRecord)
    if (firstAudio !== undefined) {
      return readJsonString(firstAudio, 'baseUrl') || readJsonString(firstAudio, 'base_url')
    }
  }
  if (Array.isArray(dataObj.durl)) {
    const firstDurl = dataObj.durl.find(isPlainRecord)
    if (firstDurl !== undefined) return readJsonString(firstDurl, 'url')
  }
  return ''
}

async function searchBilibiliTracks(
  query: string,
  limit: number,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<readonly JukeboxTrack[]> {
  const base = ctx.endpoints[MusicSourceKind.BILIBILI]
  const searchUrl = new URL('/x/web-interface/search/type', base)
  searchUrl.searchParams.set('search_type', 'video')
  searchUrl.searchParams.set('keyword', query)
  searchUrl.searchParams.set('page_size', String(limit))

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: searchUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  const resultList = dataObj !== null && Array.isArray(dataObj.result) ? dataObj.result : []
  const tracks: JukeboxTrack[] = []
  for (const item of resultList) {
    if (!isPlainRecord(item)) continue
    const mapped = mapBilibiliItemToTrack(item)
    if (mapped !== null) tracks.push(mapped)
  }
  return Object.freeze(tracks.slice(0, limit))
}

async function resolveBilibiliTrackById(
  songId: string,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<JukeboxTrack | null> {
  const normalizedId = songId.trim()
  if (!BILIBILI_EXACT_ID_PATTERN.test(normalizedId)) return null

  const base = ctx.endpoints[MusicSourceKind.BILIBILI]
  const viewUrl = new URL('/x/web-interface/view', base)
  viewUrl.searchParams.set('bvid', normalizedId)

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: viewUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  return dataObj !== null ? mapBilibiliItemToTrack(dataObj) : null
}

async function resolveBilibiliStreamUrl(
  track: JukeboxTrack,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ResolvedAudioStream> {
  const base = ctx.endpoints[MusicSourceKind.BILIBILI]
  const viewUrl = new URL('/x/web-interface/view', base)
  viewUrl.searchParams.set('bvid', track.songId)
  const viewPayload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: viewUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const viewData =
    isPlainRecord(viewPayload) && isPlainRecord(viewPayload.data) ? viewPayload.data : null
  const cid = viewData !== null ? readJsonNonNegativeNumber(viewData, 'cid') : 0

  const playUrl = new URL('/x/player/playurl', base)
  playUrl.searchParams.set('bvid', track.songId)
  if (cid > 0) playUrl.searchParams.set('cid', String(cid))
  playUrl.searchParams.set('fnval', BILIBILI_DASH_FNVAL)

  const playPayload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: playUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const rawAudioUrl = extractBilibiliAudioStreamUrl(playPayload)
  if (rawAudioUrl.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.TRACK_NOT_FOUND,
      message: `Bilibili returned no playable audio stream for "${track.songId}"`,
      details: { source: MusicSourceKind.BILIBILI, songId: track.songId },
    })
  }

  const verifiedUrl = await validateResolvedStreamUrl(
    rawAudioUrl,
    MusicSourceKind.BILIBILI,
    ctx,
    signal,
  )
  return { url: verifiedUrl, headers: { Referer: BILIBILI_REFERER } }
}

/**
 * Create the Bilibili (`bilibili`) {@link MusicSourceAdapter}.
 *
 * @returns Official Bilibili audio/video source adapter guarded by SSRF and domain allowlists.
 */
export function createBilibiliSourceAdapter(): MusicSourceAdapter {
  return {
    kind: MusicSourceKind.BILIBILI,
    parseUrl: parseBilibiliUrl,
    search: searchBilibiliTracks,
    resolveTrack: resolveBilibiliTrackById,
    resolveStream: resolveBilibiliStreamUrl,
  }
}
