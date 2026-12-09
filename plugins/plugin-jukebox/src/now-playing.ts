/**
 * Atomic Now-Playing exporter (`now-playing.txt` + `now-playing.json`) using temp-file +
 * fsync + atomic rename so OBS text/browser sources never observe truncated half-writes.
 */

import path from 'node:path'
import { AsyncSerialMutex, atomicWriteFile } from '@elysia-ai/kernel'
import { createJukeboxError, JukeboxErrorCode, type JukeboxQueueItem } from './config.ts'

const NULL_BYTE_CHAR = '\0'
const TXT_EXTENSION = '.txt'
const JSON_EXTENSION = '.json'
const JSON_INDENT_SPACES = 2
const ASCII_MAX_CONTROL_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const UNICODE_LINE_SEP_CODE = 0x2028
const UNICODE_PARA_SEP_CODE = 0x2029

/**
 * Strip ASCII control characters (`0x00–0x1F`, `0x7F`), tabs, newlines (`\r`/`\n`), and
 * Unicode line/paragraph separators from Now-Playing metadata so untrusted danmaku titles
 * or usernames cannot inject extra lines into single-line OBS text sources.
 *
 * @param rawValue - Untrusted metadata string (title, artist, album, or requester name).
 * @returns Sanitized single-line display string.
 */
export function sanitizeNowPlayingField(rawValue: string): string {
  let sanitized = ''
  let prevWasControl = false
  for (let index = 0; index < rawValue.length; index += 1) {
    const code = rawValue.charCodeAt(index)
    const isControl =
      code <= ASCII_MAX_CONTROL_CODE ||
      code === ASCII_DEL_CODE ||
      code === UNICODE_LINE_SEP_CODE ||
      code === UNICODE_PARA_SEP_CODE
    if (isControl) {
      if (!prevWasControl) {
        sanitized += ' '
        prevWasControl = true
      }
    } else {
      sanitized += rawValue[index]
      prevWasControl = false
    }
  }
  return sanitized.trim()
}

/**
 * Structured payload serialized into the companion `now-playing.json` file.
 */
export interface NowPlayingJsonPayload {
  readonly isPlaying: boolean
  readonly isPaused: boolean
  readonly track: {
    readonly id: string
    readonly source: string
    readonly songId: string
    readonly title: string
    readonly artist: string
    readonly album: string
    readonly durationMs: number
    readonly coverUrl: string
    readonly userName: string
    readonly isIdle: boolean
  } | null
  readonly updatedAt: number
}

/**
 * Format a concise single-line Now-Playing display string for OBS text sources.
 *
 * @param item - Currently playing queue item, or `null` when idle/stopped.
 * @param isPaused - Whether playback is currently paused.
 * @returns Formatted plain text line (`""` when nothing is playing).
 */
export function formatNowPlayingText(item: JukeboxQueueItem | null, isPaused: boolean): string {
  if (item === null) return ''
  const title = sanitizeNowPlayingField(item.title)
  const artist = sanitizeNowPlayingField(item.artist)
  const userName = sanitizeNowPlayingField(item.userName)
  const titlePart = artist.length > 0 ? `${title} - ${artist}` : title
  const requesterTag = item.isIdle ? '空闲歌单' : userName.length > 0 ? `点歌: ${userName}` : ''
  const pausedPrefix = isPaused ? '[已暂停] ' : ''
  return requesterTag.length > 0
    ? `${pausedPrefix}${titlePart} (${requesterTag})`
    : `${pausedPrefix}${titlePart}`
}

/**
 * Derive the companion JSON file path next to `textFilePath`.
 *
 * @param textFilePath - Absolute path to `now-playing.txt`.
 * @returns Absolute path to `now-playing.json`.
 */
export function resolveNowPlayingJsonPath(textFilePath: string): string {
  const lower = textFilePath.toLowerCase()
  if (lower.endsWith(TXT_EXTENSION)) {
    return `${textFilePath.slice(0, -TXT_EXTENSION.length)}${JSON_EXTENSION}`
  }
  return `${textFilePath}${JSON_EXTENSION}`
}

/**
 * Serialized atomic writer for `data/jukebox/now-playing.txt` and `now-playing.json`.
 */
export class NowPlayingWriter {
  private readonly textFilePath: string
  private readonly jsonFilePath: string
  private readonly now: () => number
  private readonly writeMutex = new AsyncSerialMutex()

  /**
   * Construct a {@link NowPlayingWriter} targeting `nowPlayingFile` relative to `rootDir`.
   *
   * @param nowPlayingFile - Configured text file path (relative to `rootDir` or absolute).
   * @param rootDir - Workspace root directory.
   * @param now - Optional clock function returning UTC milliseconds.
   */
  constructor(nowPlayingFile: string, rootDir: string, now: () => number = Date.now) {
    const trimmed = nowPlayingFile.trim()
    if (trimmed.length === 0 || trimmed.includes(NULL_BYTE_CHAR)) {
      throw createJukeboxError({
        code: JukeboxErrorCode.PATH_FORBIDDEN,
        message: 'nowPlayingFile must be a non-empty path without null bytes',
      })
    }
    this.textFilePath = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(rootDir, trimmed)
    this.jsonFilePath = resolveNowPlayingJsonPath(this.textFilePath)
    this.now = now
  }

  /** Resolved absolute path of `now-playing.txt`. */
  get filePath(): string {
    return this.textFilePath
  }

  /** Resolved absolute path of companion `now-playing.json`. */
  get companionJsonPath(): string {
    return this.jsonFilePath
  }

  /**
   * Atomically update both `now-playing.txt` and `now-playing.json` via `.tmp` + `fsync` + `rename`.
   *
   * @param item - Active queue item, or `null` when stopped.
   * @param isPaused - Whether `music` playback is paused.
   */
  async writeState(item: JukeboxQueueItem | null, isPaused: boolean): Promise<void> {
    await this.writeMutex.runExclusive(async () => {
      const textContent = formatNowPlayingText(item, isPaused)
      const jsonPayload: NowPlayingJsonPayload = {
        isPlaying: item !== null,
        isPaused,
        track:
          item === null
            ? null
            : {
                id: item.id,
                source: item.source,
                songId: item.songId,
                title: sanitizeNowPlayingField(item.title),
                artist: sanitizeNowPlayingField(item.artist),
                album: sanitizeNowPlayingField(item.album),
                durationMs: item.durationMs,
                coverUrl: item.coverUrl,
                userName: sanitizeNowPlayingField(item.userName),
                isIdle: item.isIdle,
              },
        updatedAt: this.now(),
      }
      const jsonContent = `${JSON.stringify(jsonPayload, null, JSON_INDENT_SPACES)}\n`

      await atomicWriteFile(this.textFilePath, textContent)
      await atomicWriteFile(this.jsonFilePath, jsonContent)
    })
  }
}
