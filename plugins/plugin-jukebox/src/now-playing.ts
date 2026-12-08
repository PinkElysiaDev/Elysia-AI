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
  const titlePart = item.artist.length > 0 ? `${item.title} - ${item.artist}` : item.title
  const requesterTag = item.isIdle
    ? '空闲歌单'
    : item.userName.length > 0
      ? `点歌: ${item.userName}`
      : ''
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
                title: item.title,
                artist: item.artist,
                album: item.album,
                durationMs: item.durationMs,
                coverUrl: item.coverUrl,
                userName: item.userName,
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
