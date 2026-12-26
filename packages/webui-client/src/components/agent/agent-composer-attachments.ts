const BYTES_PER_KB = 1024
const BYTES_PER_MB = BYTES_PER_KB * BYTES_PER_KB
const MAX_TOTAL_ATTACHMENT_MB = 3
const MAX_BINARY_FILE_MB = 2.5

/** Maximum number of attachments permitted on a single outgoing message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 6
/** Maximum combined byte budget for attachments on a single outgoing message (3 MiB). */
export const MAX_TOTAL_ATTACHMENT_BYTES = MAX_TOTAL_ATTACHMENT_MB * BYTES_PER_MB
/** Raw image byte threshold above which non-GIF images are downscaled via canvas before encoding. */
export const MAX_RAW_IMAGE_BYTES_BEFORE_DOWNSCALE = 1_800_000
/** Maximum width or height (in pixels) for downscaled image attachments. */
export const MAX_IMAGE_DIMENSION_PX = 2048

const MAX_BINARY_FILE_BYTES = Math.floor(MAX_BINARY_FILE_MB * BYTES_PER_MB)
const DOWNSCALE_QUALITY = 0.88
const DOWNSCALE_TARGET_MIME = 'image/webp'
const DOWNSCALE_FALLBACK_MIME = 'image/jpeg'
const CANVAS_2D_CONTEXT_ID = '2d'
const DATA_URL_PREFIX_PATTERN = /^data:([^;,]+)?(?:;base64)?,(.*)$/i
const BASE64_CHUNK_BYTES = 0x8000
const BASE64_BYTES_PER_GROUP = 3
const BASE64_CHARS_PER_GROUP = 4
const BASE64_DOUBLE_PADDING = '=='
const BASE64_SINGLE_PADDING = '='
const BASE64_DOUBLE_PADDING_BYTES = 2
const BASE64_SINGLE_PADDING_BYTES = 1
const SIZE_DECIMAL_PLACES = 1
const DEFAULT_ATTACHMENT_ID_PREFIX = 'att'
const FALLBACK_ATTACHMENT_NAME = 'attachment'
const PASTE_NAME_PREFIX = 'paste-'
const GENERIC_CLIPBOARD_IMAGE_NAME = 'image.png'
const DEFAULT_PASTE_SEQUENCE_START = 1
const DEFAULT_IMAGE_EXTENSION = 'png'
const DEFAULT_BINARY_MIME = 'application/octet-stream'
const DEFAULT_TEXT_MIME = 'text/plain'
const ATTACHMENT_KIND_IMAGE = 'image'
const ATTACHMENT_KIND_FILE = 'file'
const CLIPBOARD_ITEM_KIND_FILE = 'file'
const CLIPBOARD_ITEM_KIND_STRING = 'string'

const SUPPORTED_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const GIF_MIME = 'image/gif'

const IMAGE_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

const SUPPORTED_TEXT_MIMES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
])

const TEXT_FILE_EXTENSIONS: readonly string[] = [
  '.env.example',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.md',
  '.txt',
  '.log',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.csv',
  '.sql',
  '.py',
  '.go',
  '.rs',
  '.cpp',
  '.hpp',
  '.c',
  '.h',
  '.css',
  '.html',
  '.sh',
  '.ps1',
]

const TEXT_MIME_PREFIX = 'text/'

/**
 * Structural attachment contract matching `ControlPlaneChatAttachment` from
 * `@elysia-ai/webui/contracts` for multimodal `agent/submitMessage` payloads.
 */
export interface ControlPlaneChatAttachment {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly dataBase64?: string
  readonly textContent?: string
}

/** UI-enriched composer attachment item carrying a local identity and optional thumbnail data URL. */
export interface ComposerAttachmentItem extends ControlPlaneChatAttachment {
  readonly id: string
  readonly previewDataUrl?: string
}

/** Optional constraints supplied to {@link readFilesToComposerAttachments}. */
export interface ReadComposerAttachmentsOptions {
  readonly existingCount?: number
  readonly existingBytes?: number
  readonly idPrefix?: string
}

/** Outcome of validating and encoding a batch of user-selected or pasted files. */
export interface ReadComposerAttachmentsResult {
  readonly items: readonly ComposerAttachmentItem[]
  readonly errors: readonly string[]
}

type SingleFileReadOutcome =
  | { readonly isOk: true; readonly attachment: ComposerAttachmentItem }
  | { readonly isOk: false; readonly errorMessage: string }

let attachmentIdCounter = 0

function createAttachmentId(prefix = DEFAULT_ATTACHMENT_ID_PREFIX): string {
  attachmentIdCounter += 1
  return `${prefix}-${String(Date.now())}-${String(attachmentIdCounter)}`
}

/**
 * Format a byte count into a compact human-readable label (B, KB, or MB).
 *
 * @param sizeBytes - Non-negative file size in bytes.
 * @returns Compact formatted string.
 */
export function formatAttachmentBytes(sizeBytes: number): string {
  if (sizeBytes >= BYTES_PER_MB) {
    return `${(sizeBytes / BYTES_PER_MB).toFixed(SIZE_DECIMAL_PLACES)} MB`
  }
  if (sizeBytes >= BYTES_PER_KB) {
    return `${(sizeBytes / BYTES_PER_KB).toFixed(SIZE_DECIMAL_PLACES)} KB`
  }
  return `${String(Math.max(0, sizeBytes))} B`
}

/**
 * Check whether a MIME type is a supported inline image attachment format.
 *
 * @param mimeType - Raw MIME type string.
 * @returns `true` for PNG, JPEG, WebP, or GIF.
 */
export function isSupportedImageMime(mimeType: string): boolean {
  return SUPPORTED_IMAGE_MIMES.has(mimeType.toLowerCase())
}

/**
 * Check whether a file should be decoded as UTF-8 text content rather than binary base64.
 *
 * @param file - Browser `File` object.
 * @returns `true` for recognized text, code, config, and log files.
 */
export function isTextOrCodeFile(file: File): boolean {
  const mime = file.type.toLowerCase()
  if (mime.startsWith(TEXT_MIME_PREFIX) || SUPPORTED_TEXT_MIMES.has(mime)) {
    return true
  }
  const lowerName = file.name.toLowerCase()
  return TEXT_FILE_EXTENSIONS.some((extension) => lowerName.endsWith(extension))
}

function estimateBase64Bytes(base64: string): number {
  const trimmed = base64.trim()
  const paddingLength = trimmed.endsWith(BASE64_DOUBLE_PADDING)
    ? BASE64_DOUBLE_PADDING_BYTES
    : trimmed.endsWith(BASE64_SINGLE_PADDING)
      ? BASE64_SINGLE_PADDING_BYTES
      : 0
  return Math.max(
    0,
    Math.floor((trimmed.length * BASE64_BYTES_PER_GROUP) / BASE64_CHARS_PER_GROUP) - paddingLength,
  )
}

function parseDataUrl(dataUrl: string): { readonly mimeType: string; readonly dataBase64: string } {
  const match = DATA_URL_PREFIX_PATTERN.exec(dataUrl)
  if (!match) {
    return { mimeType: DEFAULT_BINARY_MIME, dataBase64: dataUrl }
  }
  return {
    mimeType: match[1] ?? DEFAULT_BINARY_MIME,
    dataBase64: match[2] ?? '',
  }
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_BYTES)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

async function readBlobAsDataUrl(blob: Blob, fallbackMime: string): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    try {
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          if (typeof reader.result === 'string') {
            resolve(reader.result)
          } else {
            reject(new Error('FileReader did not produce a data URL string'))
          }
        }
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
        reader.readAsDataURL(blob)
      })
    } catch {
      // Fall through to ArrayBuffer encoding when FileReader is unavailable or fails.
    }
  }
  const rawBytes = new Uint8Array(await blob.arrayBuffer())
  const mime = blob.type || fallbackMime
  return `data:${mime};base64,${encodeBytesToBase64(rawBytes)}`
}

async function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('Failed to decode image for downscaling'))
    image.src = dataUrl
  })
}

function encodeResizedCanvas(
  image: HTMLImageElement,
  targetWidth: number,
  targetHeight: number,
): string | null {
  const canvas = document.createElement('canvas')
  canvas.width = targetWidth
  canvas.height = targetHeight
  const context = canvas.getContext(CANVAS_2D_CONTEXT_ID)
  if (!context) return null

  context.drawImage(image, 0, 0, targetWidth, targetHeight)
  const webpDataUrl = canvas.toDataURL(DOWNSCALE_TARGET_MIME, DOWNSCALE_QUALITY)
  if (webpDataUrl.startsWith(`data:${DOWNSCALE_TARGET_MIME}`)) {
    return webpDataUrl
  }
  return canvas.toDataURL(DOWNSCALE_FALLBACK_MIME, DOWNSCALE_QUALITY)
}

async function tryDownscaleImageDataUrl(
  originalDataUrl: string,
  originalMime: string,
  originalBytes: number,
): Promise<{
  readonly dataUrl: string
  readonly mimeType: string
  readonly dataBase64: string
  readonly sizeBytes: number
}> {
  const originalParsed = parseDataUrl(originalDataUrl)
  const fallbackResult = {
    dataUrl: originalDataUrl,
    mimeType: originalMime,
    dataBase64: originalParsed.dataBase64,
    sizeBytes: originalBytes,
  }
  if (
    originalMime === GIF_MIME ||
    originalBytes <= MAX_RAW_IMAGE_BYTES_BEFORE_DOWNSCALE ||
    typeof document === 'undefined' ||
    typeof Image === 'undefined'
  ) {
    return fallbackResult
  }

  try {
    const image = await loadImageElement(originalDataUrl)
    const longestSide = Math.max(image.naturalWidth, image.naturalHeight)
    const scale = longestSide > MAX_IMAGE_DIMENSION_PX ? MAX_IMAGE_DIMENSION_PX / longestSide : 1
    const targetWidth = Math.max(1, Math.round(image.naturalWidth * scale))
    const targetHeight = Math.max(1, Math.round(image.naturalHeight * scale))
    const encodedUrl = encodeResizedCanvas(image, targetWidth, targetHeight)
    if (!encodedUrl) return fallbackResult

    const downscaledParsed = parseDataUrl(encodedUrl)
    const downscaledBytes = estimateBase64Bytes(downscaledParsed.dataBase64)
    if (downscaledBytes === 0 || downscaledBytes >= originalBytes) {
      return fallbackResult
    }
    return {
      dataUrl: encodedUrl,
      mimeType: downscaledParsed.mimeType,
      dataBase64: downscaledParsed.dataBase64,
      sizeBytes: downscaledBytes,
    }
  } catch {
    // Gracefully keep original bytes in headless or JSDOM environments without canvas decoding.
    return fallbackResult
  }
}

async function readSingleFile(file: File, idPrefix?: string): Promise<SingleFileReadOutcome> {
  const mimeType = file.type.toLowerCase()
  const fileName = file.name.trim() || FALLBACK_ATTACHMENT_NAME

  if (isSupportedImageMime(mimeType)) {
    const rawDataUrl = await readBlobAsDataUrl(file, mimeType)
    const encodedImage = await tryDownscaleImageDataUrl(rawDataUrl, mimeType, file.size)
    return {
      isOk: true,
      attachment: {
        id: createAttachmentId(idPrefix),
        kind: ATTACHMENT_KIND_IMAGE,
        name: fileName,
        mimeType: encodedImage.mimeType,
        sizeBytes: encodedImage.sizeBytes,
        dataBase64: encodedImage.dataBase64,
        previewDataUrl: encodedImage.dataUrl,
      },
    }
  }

  if (isTextOrCodeFile(file)) {
    const textContent = await file.text()
    return {
      isOk: true,
      attachment: {
        id: createAttachmentId(idPrefix),
        kind: ATTACHMENT_KIND_FILE,
        name: fileName,
        mimeType: mimeType || DEFAULT_TEXT_MIME,
        sizeBytes: file.size,
        textContent,
      },
    }
  }

  if (file.size > MAX_BINARY_FILE_BYTES) {
    return {
      isOk: false,
      errorMessage: `文件「${fileName}」过大（${formatAttachmentBytes(file.size)}），二进制附件上限为 ${formatAttachmentBytes(MAX_BINARY_FILE_BYTES)}`,
    }
  }

  const dataUrl = await readBlobAsDataUrl(file, mimeType || DEFAULT_BINARY_MIME)
  const parsedDataUrl = parseDataUrl(dataUrl)
  return {
    isOk: true,
    attachment: {
      id: createAttachmentId(idPrefix),
      kind: ATTACHMENT_KIND_FILE,
      name: fileName,
      mimeType: mimeType || parsedDataUrl.mimeType,
      sizeBytes: file.size,
      dataBase64: parsedDataUrl.dataBase64,
    },
  }
}

/**
 * Validate, optionally downscale oversized images, and encode selected files into
 * multimodal composer attachments enforcing count and total size budgets.
 *
 * @param files - Files selected via input, drag-and-drop, or clipboard paste.
 * @param options - Existing attachment count/bytes used to enforce per-message budgets.
 * @returns Encoded attachment items alongside any user-facing validation error messages.
 */
export async function readFilesToComposerAttachments(
  files: readonly File[],
  options?: ReadComposerAttachmentsOptions,
): Promise<ReadComposerAttachmentsResult> {
  const items: ComposerAttachmentItem[] = []
  const errors: string[] = []
  let currentCount = options?.existingCount ?? 0
  let currentBytes = options?.existingBytes ?? 0

  for (const file of files) {
    if (currentCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
      errors.push(`每条消息最多添加 ${String(MAX_ATTACHMENTS_PER_MESSAGE)} 个附件`)
      break
    }

    const outcome = await readSingleFile(file, options?.idPrefix)
    if (!outcome.isOk) {
      errors.push(outcome.errorMessage)
      continue
    }

    const { attachment } = outcome
    if (currentBytes + attachment.sizeBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      errors.push(
        `附件总大小超出上限（${formatAttachmentBytes(MAX_TOTAL_ATTACHMENT_BYTES)}），已跳过「${attachment.name}」`,
      )
      continue
    }

    items.push(attachment)
    currentCount += 1
    currentBytes += attachment.sizeBytes
  }

  return { items, errors }
}

/**
 * Strip UI-only preview fields from a composer attachment before sending it over RPC.
 *
 * @param attachment - Composer attachment state item.
 * @returns Clean {@link ControlPlaneChatAttachment} payload.
 */
export function toChatAttachmentPayload(
  attachment: ComposerAttachmentItem,
): ControlPlaneChatAttachment {
  return {
    kind: attachment.kind,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    ...(attachment.dataBase64 !== undefined ? { dataBase64: attachment.dataBase64 } : {}),
    ...(attachment.textContent !== undefined ? { textContent: attachment.textContent } : {}),
  }
}

function buildPastedFileName(mimeType: string, sequence: number): string {
  const extension = IMAGE_EXTENSION_BY_MIME[mimeType.toLowerCase()] ?? DEFAULT_IMAGE_EXTENSION
  return `${PASTE_NAME_PREFIX}${String(sequence)}.${extension}`
}

function ensureNamedFile(file: File, allocatePasteSequence: () => number): File {
  const trimmedName = file.name.trim()
  if (trimmedName.length > 0 && trimmedName.toLowerCase() !== GENERIC_CLIPBOARD_IMAGE_NAME) {
    return file
  }
  if (!isSupportedImageMime(file.type)) {
    return trimmedName.length > 0
      ? file
      : new File([file], `${PASTE_NAME_PREFIX}${String(allocatePasteSequence())}`, {
          type: file.type,
        })
  }
  const friendlyName = buildPastedFileName(file.type, allocatePasteSequence())
  return new File([file], friendlyName, { type: file.type })
}

function collectClipboardEntryFiles(
  clipboardItems: DataTransferItemList,
  allocatePasteSequence: () => number,
): { readonly files: readonly File[]; readonly hasText: boolean } {
  const collectedFiles: File[] = []
  let hasText = false

  for (const clipboardItem of Array.from(clipboardItems)) {
    if (clipboardItem.kind === CLIPBOARD_ITEM_KIND_FILE) {
      const file = clipboardItem.getAsFile()
      if (file) collectedFiles.push(ensureNamedFile(file, allocatePasteSequence))
    } else if (
      clipboardItem.kind === CLIPBOARD_ITEM_KIND_STRING &&
      clipboardItem.type === DEFAULT_TEXT_MIME
    ) {
      hasText = true
    }
  }

  return { files: collectedFiles, hasText }
}

/**
 * Extract files from a drag-and-drop `DataTransfer` payload.
 *
 * @param dataTransfer - Browser drag event `DataTransfer`.
 * @returns Snapshot array of dropped `File` objects.
 */
export function extractFilesFromDataTransfer(dataTransfer: DataTransfer | null): readonly File[] {
  if (!dataTransfer?.files) return []
  return Array.from(dataTransfer.files)
}

/**
 * Extract pasted images or files from clipboard data, assigning readable names to unnamed
 * screenshot pastes such as Windows `Win+Shift+S`.
 *
 * @param clipboardData - Clipboard `DataTransfer` from a paste event.
 * @param startSequence - Starting counter for generated paste filenames.
 * @returns Extracted files and whether plain text content was also present.
 */
export function extractFilesFromClipboard(
  clipboardData: DataTransfer | null,
  startSequence = DEFAULT_PASTE_SEQUENCE_START,
): { readonly files: readonly File[]; readonly hasText: boolean } {
  if (!clipboardData) return { files: [], hasText: false }
  let sequence = startSequence
  const allocatePasteSequence = (): number => {
    const currentSequence = sequence
    sequence += 1
    return currentSequence
  }

  if (clipboardData.items && clipboardData.items.length > 0) {
    return collectClipboardEntryFiles(clipboardData.items, allocatePasteSequence)
  }
  if (!clipboardData.files || clipboardData.files.length === 0) {
    return { files: [], hasText: false }
  }
  return {
    files: Array.from(clipboardData.files).map((file) =>
      ensureNamedFile(file, allocatePasteSequence),
    ),
    hasText: false,
  }
}
