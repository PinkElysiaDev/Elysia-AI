/**
 * Standard 12-element cross-platform rich message AST (`Element` / `h`),
 * single-pass safe XML serializer/parser, plain-text projection, and deterministic
 * capability degraders for `markdown`, `button`, and cross-platform `raw` nodes.
 */

import type { BotCapabilities } from './target.ts'
import { createProtocolError, ProtocolErrorCode, ProtocolLimits } from './universal.ts'

const HTTP_STATUS_BAD_REQUEST = 400
const DEFAULT_BUTTON_COMMAND_PREFIX = '/act'
const ERROR_SNIPPET_LENGTH = 20
const CLOSING_TAG_PREFIX_LENGTH = 2
const TABLE_HEADER_AND_SEP_ROWS = 2
const XML_ENTITY_PATTERN = /&(?:amp|lt|gt|quot|#39);/g
const XML_TAG_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/
const WHITESPACE_CHAR_PATTERN = /\s/
const ATTR_NAME_CHAR_PATTERN = /[A-Za-z0-9_-]/
const LINE_BREAK_PATTERN = /\r?\n/
const LEADING_PIPE_PATTERN = /^\|/
const TRAILING_PIPE_PATTERN = /\|$/
const MARKDOWN_FENCE_PREFIX = '```'
const MARKDOWN_HEADING_PATTERN = /^#{1,6}\s+(.*)$/
const MARKDOWN_QUOTE_PATTERN = /^>\s?(.*)$/
const MARKDOWN_HR_PATTERN = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
const MARKDOWN_LIST_PATTERN = /^(\s*)[-*+]\s+(.*)$/
const TABLE_SEPARATOR_CELL_PATTERN = /^:?-{3,}:?$/
const EXCESS_BLANK_LINES_PATTERN = /\n{3,}/g
const INLINE_IMAGE_PATTERN = /!\[([^\]]*)\]\(([^)\s]+)\)/g
const INLINE_LINK_PATTERN = /\[([^\]]+)\]\(([^)\s]+)\)/g
const INLINE_CODE_PATTERN = /`([^`]+)`/g
const INLINE_BOLD_STAR_PATTERN = /\*\*([^*]+)\*\*/g
const INLINE_BOLD_UNDER_PATTERN = /__([^_]+)__/g
const INLINE_STRIKE_PATTERN = /~~([^~]+)~~/g
const INLINE_ITALIC_STAR_PATTERN = /\*([^*]+)\*/g
const CODE_FENCE_DIVIDER = '---'
const XML_UNESCAPE_MAP: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
}

const NUMERIC_ATTR_KEYS = new Set(['width', 'height', 'durationMs', 'size', 'timeoutMs'])
const BOOLEAN_ATTR_KEYS = new Set(['cache', 'disabled', 'collapsible'])

/**
 * Authoritative 12-element rich-message AST vocabulary (`as const` replacing TS `enum`).
 */
export const ElementType = {
  TEXT: 'text',
  AT: 'at',
  SHARP: 'sharp',
  QUOTE: 'quote',
  IMAGE: 'image',
  AUDIO: 'audio',
  VIDEO: 'video',
  FILE: 'file',
  BUTTON: 'button',
  MARKDOWN: 'markdown',
  CARD: 'card',
  RAW: 'raw',
} as const

/** Union of all 12 canonical {@link ElementType} string literals. */
export type ElementType = (typeof ElementType)[keyof typeof ElementType]

const STANDARD_ELEMENT_TYPE_SET: ReadonlySet<string> = new Set<string>(Object.values(ElementType))

const REQUIRED_ATTRS_BY_TYPE: Readonly<Record<ElementType, readonly string[]>> = {
  text: ['content'],
  at: [],
  sharp: ['id'],
  quote: ['id'],
  image: ['src'],
  audio: ['src'],
  video: ['src'],
  file: ['src', 'filename'],
  button: ['id', 'type'],
  markdown: ['content'],
  card: [],
  raw: ['platform'],
}

const ALLOWED_ATTRS_BY_TYPE: Readonly<Record<ElementType, ReadonlySet<string>>> = {
  text: new Set(['content']),
  at: new Set(['id', 'name', 'role', 'type']),
  sharp: new Set(['id', 'name']),
  quote: new Set(['id', 'authorId', 'channelId']),
  image: new Set(['src', 'alt', 'width', 'height', 'mime', 'cache', 'timeoutMs']),
  audio: new Set(['src', 'durationMs', 'title', 'mime']),
  video: new Set(['src', 'poster', 'durationMs', 'width', 'height', 'mime']),
  file: new Set(['src', 'filename', 'size', 'mime']),
  button: new Set(['id', 'type', 'label', 'text', 'href', 'style', 'disabled']),
  markdown: new Set(['content', 'flavor']),
  card: new Set(['title', 'subtitle', 'footer', 'color', 'collapsible']),
  raw: new Set(['platform', 'payload', 'fallbackText']),
}

const ENUM_ATTR_VALUES_BY_TYPE: Readonly<
  Partial<Record<ElementType, Readonly<Record<string, ReadonlySet<string>>>>>
> = {
  at: {
    type: new Set(['user', 'all', 'here', 'role']),
  },
  button: {
    type: new Set(['action', 'link', 'input']),
    style: new Set(['primary', 'secondary', 'danger']),
  },
  markdown: {
    flavor: new Set(['commonmark', 'gfm', 'telegram-v2']),
  },
}

interface ParsedRawAttribute {
  readonly value: string
  readonly isBare: boolean
}

/**
 * Typed attribute contract for each of the 12 standard {@link ElementType} nodes.
 */
export interface ElementAttrsMap {
  readonly text: { readonly content: string }
  readonly at: {
    readonly id?: string
    readonly name?: string
    readonly role?: string
    readonly type?: 'user' | 'all' | 'here' | 'role'
  }
  readonly sharp: { readonly id: string; readonly name?: string }
  readonly quote: { readonly id: string; readonly authorId?: string; readonly channelId?: string }
  readonly image: {
    readonly src: string
    readonly alt?: string
    readonly width?: number
    readonly height?: number
    readonly mime?: string
    readonly cache?: boolean
    readonly timeoutMs?: number
  }
  readonly audio: {
    readonly src: string
    readonly durationMs?: number
    readonly title?: string
    readonly mime?: string
  }
  readonly video: {
    readonly src: string
    readonly poster?: string
    readonly durationMs?: number
    readonly width?: number
    readonly height?: number
    readonly mime?: string
  }
  readonly file: {
    readonly src: string
    readonly filename: string
    readonly size?: number
    readonly mime?: string
  }
  readonly button: {
    readonly id: string
    readonly type: 'action' | 'link' | 'input'
    readonly label?: string
    readonly text?: string
    readonly href?: string
    readonly style?: 'primary' | 'secondary' | 'danger'
    readonly disabled?: boolean
  }
  readonly markdown: {
    readonly content: string
    readonly flavor?: 'commonmark' | 'gfm' | 'telegram-v2'
  }
  readonly card: {
    readonly title?: string
    readonly subtitle?: string
    readonly footer?: string
    readonly color?: string
    readonly collapsible?: boolean
  }
  readonly raw: {
    readonly platform: string
    readonly payload: unknown
    readonly fallbackText?: string
  }
}

/**
 * Immutable cross-platform rich-message AST node.
 */
export interface Element<T extends ElementType = ElementType> {
  /** One of the 12 canonical {@link ElementType} identifiers. */
  readonly type: T
  /** Shallow-frozen typed attribute bag for `type`. */
  readonly attrs: ElementAttrsMap[T]
  /** Shallow-frozen normalized child elements (empty for void elements). */
  readonly children: readonly Element[]
}

/**
 * Ergonomic fragment input accepted by `h.normalize()`, `MessageEncoder.send()`,
 * and element constructors.
 */
export type Fragment = null | undefined | boolean | string | number | Element | readonly Fragment[]

/**
 * Security bounds overriding defaults in {@link ElementFactory.parse}.
 */
export interface ParseElementOptions {
  /** Maximum AST nesting depth (defaults to `ProtocolLimits.MAX_ELEMENT_DEPTH`). */
  readonly maxDepth?: number
  /** Maximum total AST nodes (defaults to `ProtocolLimits.MAX_ELEMENT_NODES`). */
  readonly maxNodes?: number
  /** Maximum UTF-8 byte length (defaults to `ProtocolLimits.MAX_XML_BYTES`). */
  readonly maxBytes?: number
}

/**
 * Projection options controlling {@link ElementFactory.toPlainText}.
 */
export interface PlainTextOptions {
  /** Whether to include `@name` / `@all` mentions (defaults to `true`). */
  readonly includeAt?: boolean
  /** Media placeholder rendering style: `'bracket'` (`[图片]`) or `'omit'` (defaults to `'bracket'`). */
  readonly mediaStyle?: 'bracket' | 'omit'
  /** Whether to include button labels (defaults to `true`). */
  readonly includeButtons?: boolean
}

/**
 * Action mapping recorded when an interactive `button` degrades to a `/act <index>` hint
 * on platforms without native button support (`capabilities.nativeButtons === false`).
 */
export interface DegradedButtonAction {
  /** 1-based command index rendered in the degraded text hint (e.g. `/act 1`). */
  readonly index: number
  /** Original button action identifier (`button.attrs.id`). */
  readonly id: string
  /** Display label rendered for this button. */
  readonly label: string
}

/**
 * Options controlling {@link ElementFactory.degradeButtonsToFallback}.
 */
export interface DegradeButtonsOptions {
  /** Command prefix printed in fallback action hints (defaults to `'/act'`). */
  readonly commandPrefix?: string
  /** Optional mutable collector capturing degraded action index-to-ID mappings. */
  readonly degradedActions?: DegradedButtonAction[]
}

/**
 * Options controlling {@link degradeElementsForCapabilities}.
 */
export interface DegradeElementsOptions {
  /** Target platform name used to safely degrade foreign `raw` nodes to `fallbackText`. */
  readonly platform?: string
  /** Command prefix forwarded to button fallback degradation. */
  readonly commandPrefix?: string
  /** Optional mutable collector capturing degraded action index-to-ID mappings across cards/groups. */
  readonly degradedActions?: DegradedButtonAction[]
}

/**
 * Callable element factory and AST utility namespace exported as {@link h}.
 */
export interface ElementFactory {
  <T extends ElementType>(
    type: T,
    attrs: ElementAttrsMap[T],
    ...children: readonly Fragment[]
  ): Element<T>

  /** Construct an immutable `text` element. */
  text(content: string): Element<'text'>
  /** Construct a user mention `at` element. */
  at(id: string, name?: string): Element<'at'>
  /** Construct an `@all` mention `at` element. */
  atAll(): Element<'at'>
  /** Construct a channel mention `sharp` element. */
  sharp(id: string, name?: string): Element<'sharp'>
  /** Construct a message reply reference `quote` element. */
  quote(id: string, attrs?: Omit<ElementAttrsMap['quote'], 'id'>): Element<'quote'>
  /** Construct an `image` element. */
  image(src: string, attrs?: Omit<ElementAttrsMap['image'], 'src'>): Element<'image'>
  /** Construct an `audio` element. */
  audio(src: string, attrs?: Omit<ElementAttrsMap['audio'], 'src'>): Element<'audio'>
  /** Construct a `video` element. */
  video(src: string, attrs?: Omit<ElementAttrsMap['video'], 'src'>): Element<'video'>
  /** Construct a generic `file` attachment element. */
  file(
    src: string,
    filename: string,
    attrs?: Omit<ElementAttrsMap['file'], 'src' | 'filename'>,
  ): Element<'file'>
  /** Construct an interactive `button` element. */
  button(attrs: ElementAttrsMap['button'], ...children: readonly Fragment[]): Element<'button'>
  /** Construct a rich `markdown` element. */
  markdown(content: string, flavor?: ElementAttrsMap['markdown']['flavor']): Element<'markdown'>
  /** Construct a structured container `card` element. */
  card(attrs: ElementAttrsMap['card'], ...children: readonly Fragment[]): Element<'card'>
  /** Construct a platform-scoped `raw` escape-hatch element. */
  raw(platform: string, payload: unknown, fallbackText?: string): Element<'raw'>

  /** Flatten, validate, merge adjacent `text` nodes, and freeze a {@link Fragment}. */
  normalize(fragment: Fragment): readonly Element[]
  /** Escape XML characters (`&` first) for text or inline attribute values. */
  escape(text: string, isInline?: boolean): string
  /** Single-pass XML entity unescaping preventing double-decoding injection. */
  unescape(text: string): string
  /** Serialize a {@link Fragment} to canonical safe XML markup. */
  stringify(fragment: Fragment): string
  /** Parse safe XML markup into normalized immutable {@link Element} nodes. */
  parse(xml: string, options?: ParseElementOptions): readonly Element[]
  /** Recursively select all elements matching `type` and optional `predicate`. */
  select<T extends ElementType>(
    elements: readonly Element[],
    type: T,
    predicate?: (element: Element<T>) => boolean,
  ): readonly Element<T>[]
  /** Render a {@link Fragment} into clean plain text for tokenizers and LLM prompts. */
  toPlainText(fragment: Fragment, options?: PlainTextOptions): string
  /** Deterministically degrade Markdown into clean readable plain text. */
  degradeMarkdownToPlainText(content: string): string
  /** Deterministically degrade interactive buttons into numbered text instructions. */
  degradeButtonsToFallback(
    buttons: readonly Element<'button'>[],
    options?: DegradeButtonsOptions,
  ): readonly Element[]
}

interface NormalizationBudget {
  readonly maxDepth: number
  readonly maxNodes: number
  nodeCount: number
}

interface XmlOpenFrame {
  readonly type: ElementType
  readonly attrs: Record<string, unknown>
  readonly children: Element[]
}

interface XmlParseState {
  readonly xml: string
  readonly maxDepth: number
  readonly maxNodes: number
  readonly stack: XmlOpenFrame[]
  readonly rootChildren: Element[]
  cursor: number
  nodeCount: number
}

function throwInvalidElement(message: string, details?: Readonly<Record<string, unknown>>): never {
  throw createProtocolError({
    code: ProtocolErrorCode.INVALID_ELEMENT,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details,
  })
}

/**
 * Check whether `value` is one of the 12 canonical {@link ElementType} identifiers.
 *
 * @param value - Candidate element tag name.
 * @returns `true` when `value` is a registered standard element type.
 */
export function isValidElementType(value: string): value is ElementType {
  return STANDARD_ELEMENT_TYPE_SET.has(value)
}

function isElementNode(value: unknown): value is Element {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { type?: unknown; attrs?: unknown; children?: unknown }
  return (
    typeof candidate.type === 'string' &&
    typeof candidate.attrs === 'object' &&
    candidate.attrs !== null &&
    !Array.isArray(candidate.attrs) &&
    Array.isArray(candidate.children)
  )
}

const ALLOWED_BUTTON_HREF_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])

function validateButtonHref(href: string): void {
  let parsed: URL
  try {
    parsed = new URL(href)
  } catch {
    throwInvalidElement(`Attribute "href" on <button> must be a valid http(s) URL`, {
      type: ElementType.BUTTON,
      attribute: 'href',
      value: href,
    })
  }
  if (!ALLOWED_BUTTON_HREF_PROTOCOLS.has(parsed.protocol)) {
    throwInvalidElement(
      `Attribute "href" on <button> only permits http: or https: URLs, received "${parsed.protocol}"`,
      {
        type: ElementType.BUTTON,
        attribute: 'href',
        protocol: parsed.protocol,
      },
    )
  }
}

function createFrozenElement<T extends ElementType>(
  type: T,
  attrs: ElementAttrsMap[T],
  children: readonly Element[],
): Element<T> {
  if (!isValidElementType(type)) {
    throwInvalidElement(`Unknown element type "${String(type)}"`, { type })
  }
  if (type === ElementType.BUTTON) {
    const buttonAttrs = attrs as ElementAttrsMap['button']
    if (buttonAttrs.href !== undefined) {
      validateButtonHref(buttonAttrs.href)
    }
  }
  const frozenAttrs = Object.freeze({ ...attrs }) as ElementAttrsMap[T]
  const frozenChildren = Object.freeze([...children])
  return Object.freeze({
    type,
    attrs: frozenAttrs,
    children: frozenChildren,
  })
}

function pushMergedText(output: Element[], content: string, budget: NormalizationBudget): void {
  if (content.length === 0) return
  const previous = output[output.length - 1]
  if (previous !== undefined && previous.type === ElementType.TEXT) {
    const mergedContent = (previous as Element<'text'>).attrs.content + content
    output[output.length - 1] = createFrozenElement(
      ElementType.TEXT,
      { content: mergedContent },
      [],
    )
    return
  }
  incrementNodeCount(budget)
  output.push(createFrozenElement(ElementType.TEXT, { content }, []))
}

function incrementNodeCount(budget: NormalizationBudget): void {
  budget.nodeCount += 1
  if (budget.nodeCount > budget.maxNodes) {
    throwInvalidElement(`Element tree exceeded maxNodes limit (${budget.maxNodes})`, {
      maxNodes: budget.maxNodes,
    })
  }
}

function assertDepthWithinLimit(depth: number, maxDepth: number): void {
  if (depth > maxDepth) {
    throwInvalidElement(`Element tree exceeded maxDepth limit (${maxDepth})`, {
      depth,
      maxDepth,
    })
  }
}

function collectNormalizedFragment(
  fragment: Fragment,
  output: Element[],
  depth: number,
  budget: NormalizationBudget,
): void {
  if (fragment === null || fragment === undefined || typeof fragment === 'boolean') return
  if (typeof fragment === 'string' || typeof fragment === 'number') {
    pushMergedText(output, String(fragment), budget)
    return
  }
  if (Array.isArray(fragment)) {
    assertDepthWithinLimit(depth + 1, budget.maxDepth)
    for (const item of fragment) {
      collectNormalizedFragment(item, output, depth + 1, budget)
    }
    return
  }
  if (!isElementNode(fragment)) {
    throwInvalidElement('Unsupported fragment node encountered during normalization')
  }
  appendNormalizedElement(fragment, output, depth, budget)
}

function appendNormalizedElement(
  element: Element,
  output: Element[],
  depth: number,
  budget: NormalizationBudget,
): void {
  if (!isValidElementType(element.type)) {
    throwInvalidElement(`Unknown element type "${String(element.type)}"`, { type: element.type })
  }
  if (element.type === ElementType.TEXT) {
    const content = (element.attrs as { content?: unknown }).content
    if (typeof content !== 'string') {
      throwInvalidElement('Text element requires a string "content" attribute')
    }
    pushMergedText(output, content, budget)
    return
  }
  assertDepthWithinLimit(depth + 1, budget.maxDepth)
  incrementNodeCount(budget)
  const normalizedChildren: Element[] = []
  for (const child of element.children) {
    collectNormalizedFragment(child, normalizedChildren, depth + 1, budget)
  }
  output.push(createFrozenElement(element.type, element.attrs, normalizedChildren))
}

function normalizeFragmentWithLimits(
  fragment: Fragment,
  maxDepth: number,
  maxNodes: number,
): readonly Element[] {
  const output: Element[] = []
  const budget: NormalizationBudget = { maxDepth, maxNodes, nodeCount: 0 }
  collectNormalizedFragment(fragment, output, 0, budget)
  return Object.freeze(output)
}

function normalizeTopLevelElements(
  elements: readonly Element[],
  maxDepth: number,
  maxNodes: number,
): readonly Element[] {
  const output: Element[] = []
  const budget: NormalizationBudget = { maxDepth, maxNodes, nodeCount: 0 }
  for (const element of elements) {
    appendNormalizedElement(element, output, 0, budget)
  }
  return Object.freeze(output)
}

function normalizeWithDefaultLimits(fragment: Fragment): readonly Element[] {
  return normalizeFragmentWithLimits(
    fragment,
    ProtocolLimits.MAX_ELEMENT_DEPTH,
    ProtocolLimits.MAX_ELEMENT_NODES,
  )
}

/**
 * Escape XML metacharacters, replacing `&` first to avoid double-encoding.
 *
 * @param text - Raw input string.
 * @param isInline - When `true`, also escapes `"` and `'` for XML attribute values.
 * @returns Escaped XML string.
 */
function escapeXml(text: string, isInline = false): string {
  const baseEscaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  if (!isInline) return baseEscaped
  return baseEscaped.replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

/**
 * Unescape XML character entities in a single pass so `&amp;lt;` decodes to `&lt;`
 * and can never be double-decoded into `<`.
 *
 * @param text - Escaped XML text or attribute value.
 * @returns Decoded plain string.
 */
function unescapeXml(text: string): string {
  return text.replace(XML_ENTITY_PATTERN, (entity) => XML_UNESCAPE_MAP[entity] ?? entity)
}

function serializeJsonAttr(type: ElementType, key: string, value: unknown): string {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch (error: unknown) {
    throwInvalidElement(`Attribute "${key}" on <${type}> is not JSON-serializable`, {
      type,
      attribute: key,
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  if (serialized === undefined) {
    throwInvalidElement(`Attribute "${key}" on <${type}> is not JSON-serializable`, {
      type,
      attribute: key,
    })
  }
  return `${key}="${escapeXml(serialized, true)}"`
}

function serializeAttrValue(type: ElementType, key: string, value: unknown): string | null {
  if (value === undefined) return null
  if (type === ElementType.RAW && key === 'payload') {
    return serializeJsonAttr(type, key, value)
  }
  if (typeof value === 'string') return `${key}="${escapeXml(value, true)}"`
  if (typeof value === 'number' || typeof value === 'boolean') {
    return `${key}="${String(value)}"`
  }
  return serializeJsonAttr(type, key, value)
}

function stringifySingleElement(element: Element): string {
  if (element.type === ElementType.TEXT) {
    return escapeXml((element as Element<'text'>).attrs.content, false)
  }

  const attrParts: string[] = []
  for (const [key, value] of Object.entries(element.attrs)) {
    const serialized = serializeAttrValue(element.type, key, value)
    if (serialized !== null) attrParts.push(serialized)
  }
  const attrSuffix = attrParts.length > 0 ? ` ${attrParts.join(' ')}` : ''
  if (element.children.length === 0) {
    return `<${element.type}${attrSuffix}/>`
  }
  const innerXml = element.children.map(stringifySingleElement).join('')
  return `<${element.type}${attrSuffix}>${innerXml}</${element.type}>`
}

function appendXmlNode(state: XmlParseState, node: Element): void {
  state.nodeCount += 1
  if (state.nodeCount > state.maxNodes) {
    throwInvalidElement(`XML exceeded maxNodes limit (${state.maxNodes})`, {
      maxNodes: state.maxNodes,
    })
  }
  const parentFrame = state.stack[state.stack.length - 1]
  if (parentFrame !== undefined) {
    parentFrame.children.push(node)
    return
  }
  state.rootChildren.push(node)
}

function appendXmlText(state: XmlParseState, rawSlice: string): void {
  if (rawSlice.length === 0) return
  const content = unescapeXml(rawSlice)
  appendXmlNode(state, createFrozenElement(ElementType.TEXT, { content }, []))
}

function findTagEndIndex(xml: string, startIndex: number): number {
  let activeQuote: string | null = null
  for (let index = startIndex; index < xml.length; index += 1) {
    const char = xml[index]
    if (activeQuote !== null) {
      if (char === activeQuote) activeQuote = null
      continue
    }
    if (char === '"' || char === "'") {
      activeQuote = char
      continue
    }
    if (char === '>') return index
  }
  return -1
}

function skipWhitespace(input: string, startCursor: number): number {
  let cursor = startCursor
  while (cursor < input.length && WHITESPACE_CHAR_PATTERN.test(input[cursor] ?? '')) {
    cursor += 1
  }
  return cursor
}

function parseRawAttributes(attrSlice: string): Record<string, ParsedRawAttribute> {
  const attrs: Record<string, ParsedRawAttribute> = {}
  let cursor = skipWhitespace(attrSlice, 0)
  while (cursor < attrSlice.length) {
    const parsed = readSingleAttribute(attrSlice, cursor)
    if (parsed === null) {
      const snippet = attrSlice.slice(cursor, cursor + ERROR_SNIPPET_LENGTH)
      throwInvalidElement(`Malformed XML attribute near "${snippet}"`)
    }
    attrs[parsed.name] = { value: parsed.value, isBare: parsed.isBare }
    cursor = skipWhitespace(attrSlice, parsed.nextCursor)
  }
  return attrs
}

function readSingleAttribute(
  attrSlice: string,
  startCursor: number,
): {
  readonly name: string
  readonly value: string
  readonly isBare: boolean
  readonly nextCursor: number
} | null {
  let cursor = startCursor
  while (cursor < attrSlice.length && ATTR_NAME_CHAR_PATTERN.test(attrSlice[cursor] ?? '')) {
    cursor += 1
  }
  const name = attrSlice.slice(startCursor, cursor)
  if (name.length === 0) return null

  cursor = skipWhitespace(attrSlice, cursor)
  if (attrSlice[cursor] !== '=') {
    return { name, value: 'true', isBare: true, nextCursor: cursor }
  }
  cursor = skipWhitespace(attrSlice, cursor + 1)
  const quote = attrSlice[cursor]
  if (quote !== '"' && quote !== "'") return null

  const closeQuoteIndex = attrSlice.indexOf(quote, cursor + 1)
  if (closeQuoteIndex < 0) return null
  const rawValue = attrSlice.slice(cursor + 1, closeQuoteIndex)
  return { name, value: unescapeXml(rawValue), isBare: false, nextCursor: closeQuoteIndex + 1 }
}

function coerceParsedAttrValue(
  type: ElementType,
  key: string,
  rawAttr: ParsedRawAttribute,
): unknown {
  if (!ALLOWED_ATTRS_BY_TYPE[type].has(key)) {
    throwInvalidElement(`Attribute "${key}" is not allowed on <${type}>`, {
      type,
      attribute: key,
    })
  }
  if (rawAttr.isBare && !BOOLEAN_ATTR_KEYS.has(key)) {
    throwInvalidElement(`Non-boolean attribute "${key}" on <${type}> requires an explicit value`, {
      type,
      attribute: key,
    })
  }

  const rawValue = rawAttr.value
  if (type === ElementType.RAW && key === 'payload') {
    try {
      return JSON.parse(rawValue) as unknown
    } catch {
      return rawValue
    }
  }
  if (BOOLEAN_ATTR_KEYS.has(key)) {
    if (rawValue === 'true') return true
    if (rawValue === 'false') return false
    throwInvalidElement(`Attribute "${key}" on <${type}> must be "true" or "false"`)
  }
  if (NUMERIC_ATTR_KEYS.has(key)) {
    const trimmed = rawValue.trim()
    const parsedNumber = trimmed.length > 0 ? Number(trimmed) : Number.NaN
    if (!Number.isFinite(parsedNumber)) {
      throwInvalidElement(`Attribute "${key}" on <${type}> must be a finite number`)
    }
    return parsedNumber
  }

  const allowedEnumValues = ENUM_ATTR_VALUES_BY_TYPE[type]?.[key]
  if (allowedEnumValues !== undefined && !allowedEnumValues.has(rawValue)) {
    throwInvalidElement(`Invalid value "${rawValue}" for attribute "${key}" on <${type}>`, {
      type,
      attribute: key,
      value: rawValue,
      allowedValues: [...allowedEnumValues],
    })
  }
  if (type === ElementType.BUTTON && key === 'href') {
    validateButtonHref(rawValue)
  }
  return rawValue
}

function buildTypedAttrs(
  type: ElementType,
  rawAttrs: Record<string, ParsedRawAttribute>,
): Record<string, unknown> {
  const coerced: Record<string, unknown> = {}
  for (const [key, rawAttr] of Object.entries(rawAttrs)) {
    coerced[key] = coerceParsedAttrValue(type, key, rawAttr)
  }
  for (const requiredKey of REQUIRED_ATTRS_BY_TYPE[type]) {
    if (coerced[requiredKey] === undefined) {
      throwInvalidElement(`Missing required attribute "${requiredKey}" on <${type}>`, {
        type,
        attribute: requiredKey,
      })
    }
  }
  return coerced
}

function consumeClosingTag(state: XmlParseState, tagEnd: number): void {
  const tagName = state.xml.slice(state.cursor + CLOSING_TAG_PREFIX_LENGTH, tagEnd).trim()
  if (!isValidElementType(tagName)) {
    appendXmlText(state, state.xml.slice(state.cursor, tagEnd + 1))
    state.cursor = tagEnd + 1
    return
  }
  const openFrame = state.stack.pop()
  if (openFrame === undefined || openFrame.type !== tagName) {
    throwInvalidElement(`Mismatched closing tag </${tagName}>`, { tagName })
  }
  const element = createFrozenElement(
    openFrame.type,
    openFrame.attrs as ElementAttrsMap[typeof openFrame.type],
    openFrame.children,
  )
  appendXmlNode(state, element)
  state.cursor = tagEnd + 1
}

function consumeOpeningTag(state: XmlParseState, tagEnd: number): void {
  const rawInner = state.xml.slice(state.cursor + 1, tagEnd)
  const isSelfClosing = rawInner.endsWith('/')
  const header = (isSelfClosing ? rawInner.slice(0, -1) : rawInner).trim()
  const firstSpace = header.search(WHITESPACE_CHAR_PATTERN)
  const tagName = firstSpace < 0 ? header : header.slice(0, firstSpace)

  if (!XML_TAG_NAME_PATTERN.test(tagName) || !isValidElementType(tagName)) {
    // Whitelist enforcement: unknown tags remain literal text and never elevate to AST nodes.
    appendXmlText(state, state.xml.slice(state.cursor, tagEnd + 1))
    state.cursor = tagEnd + 1
    return
  }

  const attrSlice = firstSpace < 0 ? '' : header.slice(firstSpace + 1)
  const typedAttrs = buildTypedAttrs(tagName, parseRawAttributes(attrSlice))
  assertDepthWithinLimit(state.stack.length + 1, state.maxDepth)

  if (isSelfClosing) {
    appendXmlNode(
      state,
      createFrozenElement(tagName, typedAttrs as ElementAttrsMap[typeof tagName], []),
    )
  } else {
    state.stack.push({ type: tagName, attrs: typedAttrs, children: [] })
  }
  state.cursor = tagEnd + 1
}

function stepXmlParser(state: XmlParseState): boolean {
  const nextLt = state.xml.indexOf('<', state.cursor)
  if (nextLt < 0) {
    appendXmlText(state, state.xml.slice(state.cursor))
    return false
  }
  if (nextLt > state.cursor) {
    appendXmlText(state, state.xml.slice(state.cursor, nextLt))
    state.cursor = nextLt
  }
  if (state.xml.startsWith('<!', state.cursor)) {
    throwInvalidElement('XML DTD and entity declarations are forbidden')
  }
  const tagEnd = findTagEndIndex(state.xml, state.cursor + 1)
  if (tagEnd < 0) {
    appendXmlText(state, state.xml.slice(state.cursor))
    return false
  }
  if (state.xml[state.cursor + 1] === '/') {
    consumeClosingTag(state, tagEnd)
  } else {
    consumeOpeningTag(state, tagEnd)
  }
  return true
}

function parseXmlElements(xml: string, options: ParseElementOptions = {}): readonly Element[] {
  const maxBytes = options.maxBytes ?? ProtocolLimits.MAX_XML_BYTES
  const maxDepth = options.maxDepth ?? ProtocolLimits.MAX_ELEMENT_DEPTH
  const maxNodes = options.maxNodes ?? ProtocolLimits.MAX_ELEMENT_NODES

  const byteLength = Buffer.byteLength(xml, 'utf8')
  if (byteLength > maxBytes) {
    throwInvalidElement(`XML payload (${byteLength} bytes) exceeds maxBytes (${maxBytes})`, {
      byteLength,
      maxBytes,
    })
  }

  const state: XmlParseState = {
    xml,
    maxDepth,
    maxNodes,
    stack: [],
    rootChildren: [],
    cursor: 0,
    nodeCount: 0,
  }

  while (state.cursor < xml.length && stepXmlParser(state)) {}

  const unclosed = state.stack.at(-1)
  if (unclosed !== undefined) {
    throwInvalidElement(`Unclosed XML tag <${unclosed.type}>`)
  }
  return normalizeTopLevelElements(state.rootChildren, maxDepth, maxNodes)
}

function collectSelectedElements<T extends ElementType>(
  elements: readonly Element[],
  type: T,
  matched: Element<T>[],
  predicate?: (element: Element<T>) => boolean,
): void {
  for (const element of elements) {
    if (element.type === type) {
      const typedElement = element as Element<T>
      if (predicate === undefined || predicate(typedElement)) {
        matched.push(typedElement)
      }
    }
    if (element.children.length > 0) {
      collectSelectedElements(element.children, type, matched, predicate)
    }
  }
}

function renderMentionPlainText(attrs: ElementAttrsMap['at'], shouldIncludeAt: boolean): string {
  if (!shouldIncludeAt) return ''
  if (attrs.type === 'all') return '@all'
  if (attrs.type === 'here') return '@here'
  const label = attrs.name ?? attrs.id ?? attrs.role
  return label !== undefined ? `@${label}` : ''
}

function renderMediaPlainText(element: Element, isOmitted: boolean): string {
  if (isOmitted) return ''
  switch (element.type) {
    case ElementType.IMAGE: {
      const alt = (element as Element<'image'>).attrs.alt
      return alt ? `[图片: ${alt}]` : '[图片]'
    }
    case ElementType.AUDIO: {
      const title = (element as Element<'audio'>).attrs.title
      return title ? `[语音: ${title}]` : '[语音]'
    }
    case ElementType.VIDEO:
      return '[视频]'
    case ElementType.FILE:
      return `[文件: ${(element as Element<'file'>).attrs.filename}]`
    default:
      return ''
  }
}

function resolveButtonLabel(button: Element<'button'>, options: PlainTextOptions): string {
  if (button.attrs.label) return button.attrs.label
  const childrenText = renderElementsPlainText(button.children, options).trim()
  if (childrenText.length > 0) return childrenText
  return button.attrs.text ?? button.attrs.id
}

function renderCardPlainText(card: Element<'card'>, options: PlainTextOptions): string {
  const sections: string[] = []
  if (card.attrs.title) sections.push(card.attrs.title)
  if (card.attrs.subtitle) sections.push(card.attrs.subtitle)
  const body = renderElementsPlainText(card.children, options).trim()
  if (body.length > 0) sections.push(body)
  if (card.attrs.footer) sections.push(card.attrs.footer)
  return sections.join('\n')
}

function renderSingleElementPlainText(element: Element, options: PlainTextOptions): string {
  const shouldIncludeAt = options.includeAt ?? true
  const isMediaOmitted = options.mediaStyle === 'omit'
  const shouldIncludeButtons = options.includeButtons ?? true

  switch (element.type) {
    case ElementType.TEXT:
      return (element as Element<'text'>).attrs.content
    case ElementType.AT:
      return renderMentionPlainText((element as Element<'at'>).attrs, shouldIncludeAt)
    case ElementType.SHARP: {
      const sharpAttrs = (element as Element<'sharp'>).attrs
      return `#${sharpAttrs.name ?? sharpAttrs.id}`
    }
    case ElementType.QUOTE:
      return renderElementsPlainText(element.children, options)
    case ElementType.IMAGE:
    case ElementType.AUDIO:
    case ElementType.VIDEO:
    case ElementType.FILE:
      return renderMediaPlainText(element, isMediaOmitted)
    case ElementType.BUTTON:
      return shouldIncludeButtons ? resolveButtonLabel(element as Element<'button'>, options) : ''
    case ElementType.MARKDOWN:
      return degradeMarkdownToPlainText((element as Element<'markdown'>).attrs.content)
    case ElementType.CARD:
      return renderCardPlainText(element as Element<'card'>, options)
    case ElementType.RAW:
      return (element as Element<'raw'>).attrs.fallbackText ?? ''
  }
}

function renderElementsPlainText(elements: readonly Element[], options: PlainTextOptions): string {
  return elements.map((element) => renderSingleElementPlainText(element, options)).join('')
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(INLINE_IMAGE_PATTERN, (_match, alt: string, url: string) =>
      alt.length > 0 ? `[图片: ${alt}] (${url})` : `[图片] (${url})`,
    )
    .replace(INLINE_LINK_PATTERN, '$1 ($2)')
    .replace(INLINE_CODE_PATTERN, '$1')
    .replace(INLINE_BOLD_STAR_PATTERN, '$1')
    .replace(INLINE_BOLD_UNDER_PATTERN, '$1')
    .replace(INLINE_STRIKE_PATTERN, '$1')
    .replace(INLINE_ITALIC_STAR_PATTERN, '$1')
}

function splitMarkdownTableCells(line: string): string[] {
  const trimmed = line.trim().replace(LEADING_PIPE_PATTERN, '').replace(TRAILING_PIPE_PATTERN, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes('|')) return false
  const cells = splitMarkdownTableCells(line)
  return cells.length > 0 && cells.every((cell) => TABLE_SEPARATOR_CELL_PATTERN.test(cell))
}

function formatTableDataRow(headers: readonly string[], rowLine: string): string {
  const cells = splitMarkdownTableCells(rowLine)
  const pairs: string[] = []
  for (let index = 0; index < Math.max(headers.length, cells.length); index += 1) {
    const header = stripInlineMarkdown(headers[index] ?? `列${index + 1}`)
    const cell = stripInlineMarkdown(cells[index] ?? '')
    pairs.push(`${header}: ${cell}`)
  }
  return pairs.join(' | ')
}

function consumeMarkdownTable(
  lines: readonly string[],
  startIndex: number,
  output: string[],
): number {
  const headers = splitMarkdownTableCells(lines[startIndex] ?? '')
  let cursor = startIndex + TABLE_HEADER_AND_SEP_ROWS
  while (cursor < lines.length) {
    const rowLine = lines[cursor] ?? ''
    if (!rowLine.includes('|') || rowLine.trim().length === 0) break
    output.push(formatTableDataRow(headers, rowLine))
    cursor += 1
  }
  return cursor
}

function degradeSingleMarkdownLine(line: string): string {
  if (MARKDOWN_HR_PATTERN.test(line)) return CODE_FENCE_DIVIDER
  const headingMatch = MARKDOWN_HEADING_PATTERN.exec(line)
  if (headingMatch?.[1] !== undefined) return stripInlineMarkdown(headingMatch[1])
  const quoteMatch = MARKDOWN_QUOTE_PATTERN.exec(line)
  if (quoteMatch?.[1] !== undefined) return stripInlineMarkdown(quoteMatch[1])
  const listMatch = MARKDOWN_LIST_PATTERN.exec(line)
  if (listMatch?.[1] !== undefined && listMatch[2] !== undefined) {
    return `${listMatch[1]}• ${stripInlineMarkdown(listMatch[2])}`
  }
  return stripInlineMarkdown(line)
}

function degradeMarkdownToPlainText(content: string): string {
  const lines = content.split(LINE_BREAK_PATTERN)
  const output: string[] = []
  let isInCodeFence = false
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    if (trimmed.startsWith(MARKDOWN_FENCE_PREFIX)) {
      const language = trimmed.slice(MARKDOWN_FENCE_PREFIX.length).trim()
      output.push(
        !isInCodeFence && language.length > 0 ? `--- ${language} ---` : CODE_FENCE_DIVIDER,
      )
      isInCodeFence = !isInCodeFence
      index += 1
      continue
    }
    if (isInCodeFence) {
      output.push(`  ${line}`)
      index += 1
      continue
    }
    const nextLine = lines[index + 1]
    if (line.includes('|') && nextLine !== undefined && isTableSeparatorLine(nextLine)) {
      index = consumeMarkdownTable(lines, index, output)
      continue
    }
    output.push(degradeSingleMarkdownLine(line))
    index += 1
  }

  return output.join('\n').replace(EXCESS_BLANK_LINES_PATTERN, '\n\n').trim()
}

function degradeButtonsToFallback(
  buttons: readonly Element<'button'>[],
  options: DegradeButtonsOptions = {},
): readonly Element[] {
  if (buttons.length === 0) return Object.freeze([])
  const commandPrefix = options.commandPrefix ?? DEFAULT_BUTTON_COMMAND_PREFIX
  const linkLines: string[] = []
  const actionTokens: string[] = []
  let actionIndex = options.degradedActions?.length ?? 0

  for (const button of buttons) {
    const label = resolveButtonLabel(button, {})
    if (button.attrs.type === 'link' && button.attrs.href) {
      linkLines.push(`• ${label}: ${button.attrs.href}`)
      continue
    }
    if (button.attrs.disabled) {
      actionTokens.push(`[已禁用] ${label}`)
      continue
    }
    actionIndex += 1
    actionTokens.push(`[${actionIndex}] ${label}（回复 ${commandPrefix} ${actionIndex}）`)
    options.degradedActions?.push(
      Object.freeze({
        index: actionIndex,
        id: button.attrs.id,
        label,
      }),
    )
  }

  const lines = [...linkLines]
  if (actionTokens.length > 0) lines.push(actionTokens.join('  '))
  return Object.freeze([createFrozenElement(ElementType.TEXT, { content: lines.join('\n') }, [])])
}

function degradeSingleNonButtonElement(
  element: Element,
  capabilities: BotCapabilities,
  options: DegradeElementsOptions,
): Element | null {
  if (element.type === ElementType.MARKDOWN && !capabilities.nativeMarkdown) {
    const degradedText = degradeMarkdownToPlainText((element as Element<'markdown'>).attrs.content)
    return createFrozenElement(ElementType.TEXT, { content: degradedText }, [])
  }
  if (element.type === ElementType.RAW && options.platform !== undefined) {
    const rawAttrs = (element as Element<'raw'>).attrs
    if (rawAttrs.platform !== options.platform) {
      return rawAttrs.fallbackText
        ? createFrozenElement(ElementType.TEXT, { content: rawAttrs.fallbackText }, [])
        : null
    }
  }
  if (element.type === ElementType.CARD && element.children.length > 0) {
    const degradedChildren = degradeElementsForCapabilities(element.children, capabilities, options)
    return createFrozenElement(
      ElementType.CARD,
      (element as Element<'card'>).attrs,
      degradedChildren,
    )
  }
  return element
}

/**
 * Deterministically transform normalized {@link Element} nodes according to a bot's
 * {@link BotCapabilities} and target platform.
 *
 * - Degrades consecutive `button` nodes when `capabilities.nativeButtons` is `false`.
 * - Degrades `markdown` nodes when `capabilities.nativeMarkdown` is `false`.
 * - Degrades foreign `raw` nodes to `fallbackText` (or omits them) when `options.platform` differs.
 * - Recursively degrades `card` children while preserving card structure.
 *
 * @param elements - Normalized element list to degrade.
 * @param capabilities - Target bot static capability profile.
 * @param options - Optional target platform and fallback command prefix.
 * @returns Mutable array of capability-safe elements ready for `runtime/before-send`.
 */
export function degradeElementsForCapabilities(
  elements: readonly Element[],
  capabilities: BotCapabilities,
  options: DegradeElementsOptions = {},
): Element[] {
  const output: Element[] = []
  const pendingButtons: Element<'button'>[] = []

  const flushPendingButtons = (): void => {
    if (pendingButtons.length === 0) return
    if (capabilities.nativeButtons) {
      output.push(...pendingButtons)
    } else {
      output.push(
        ...degradeButtonsToFallback(pendingButtons, {
          commandPrefix: options.commandPrefix,
          degradedActions: options.degradedActions,
        }),
      )
    }
    pendingButtons.length = 0
  }

  for (const element of elements) {
    if (element.type === ElementType.BUTTON) {
      pendingButtons.push(element as Element<'button'>)
      continue
    }
    flushPendingButtons()
    const transformed = degradeSingleNonButtonElement(element, capabilities, options)
    if (transformed !== null) output.push(transformed)
  }

  flushPendingButtons()
  return output
}

function createElement<T extends ElementType>(
  type: T,
  attrs: ElementAttrsMap[T],
  ...children: readonly Fragment[]
): Element<T> {
  const normalizedChildren = children.length > 0 ? normalizeWithDefaultLimits(children) : []
  return createFrozenElement(type, attrs, normalizedChildren)
}

/**
 * Standard callable rich-message element factory (`h`) and AST utility suite.
 */
export const h: ElementFactory = Object.assign(createElement, {
  text(content: string): Element<'text'> {
    return createFrozenElement(ElementType.TEXT, { content }, [])
  },
  at(id: string, name?: string): Element<'at'> {
    return createFrozenElement(
      ElementType.AT,
      name !== undefined ? { id, name, type: 'user' } : { id, type: 'user' },
      [],
    )
  },
  atAll(): Element<'at'> {
    return createFrozenElement(ElementType.AT, { type: 'all' }, [])
  },
  sharp(id: string, name?: string): Element<'sharp'> {
    return createFrozenElement(ElementType.SHARP, name !== undefined ? { id, name } : { id }, [])
  },
  quote(id: string, attrs?: Omit<ElementAttrsMap['quote'], 'id'>): Element<'quote'> {
    return createFrozenElement(ElementType.QUOTE, { ...attrs, id }, [])
  },
  image(src: string, attrs?: Omit<ElementAttrsMap['image'], 'src'>): Element<'image'> {
    return createFrozenElement(ElementType.IMAGE, { ...attrs, src }, [])
  },
  audio(src: string, attrs?: Omit<ElementAttrsMap['audio'], 'src'>): Element<'audio'> {
    return createFrozenElement(ElementType.AUDIO, { ...attrs, src }, [])
  },
  video(src: string, attrs?: Omit<ElementAttrsMap['video'], 'src'>): Element<'video'> {
    return createFrozenElement(ElementType.VIDEO, { ...attrs, src }, [])
  },
  file(
    src: string,
    filename: string,
    attrs?: Omit<ElementAttrsMap['file'], 'src' | 'filename'>,
  ): Element<'file'> {
    return createFrozenElement(ElementType.FILE, { ...attrs, src, filename }, [])
  },
  button(attrs: ElementAttrsMap['button'], ...children: readonly Fragment[]): Element<'button'> {
    return createElement(ElementType.BUTTON, attrs, ...children)
  },
  markdown(content: string, flavor?: ElementAttrsMap['markdown']['flavor']): Element<'markdown'> {
    return createFrozenElement(
      ElementType.MARKDOWN,
      flavor !== undefined ? { content, flavor } : { content },
      [],
    )
  },
  card(attrs: ElementAttrsMap['card'], ...children: readonly Fragment[]): Element<'card'> {
    return createElement(ElementType.CARD, attrs, ...children)
  },
  raw(platform: string, payload: unknown, fallbackText?: string): Element<'raw'> {
    return createFrozenElement(
      ElementType.RAW,
      fallbackText !== undefined ? { platform, payload, fallbackText } : { platform, payload },
      [],
    )
  },
  normalize(fragment: Fragment): readonly Element[] {
    return normalizeWithDefaultLimits(fragment)
  },
  escape: escapeXml,
  unescape: unescapeXml,
  stringify(fragment: Fragment): string {
    return normalizeWithDefaultLimits(fragment).map(stringifySingleElement).join('')
  },
  parse: parseXmlElements,
  select<T extends ElementType>(
    elements: readonly Element[],
    type: T,
    predicate?: (element: Element<T>) => boolean,
  ): readonly Element<T>[] {
    const matched: Element<T>[] = []
    collectSelectedElements(elements, type, matched, predicate)
    return Object.freeze(matched)
  },
  toPlainText(fragment: Fragment, options: PlainTextOptions = {}): string {
    return renderElementsPlainText(normalizeWithDefaultLimits(fragment), options)
  },
  degradeMarkdownToPlainText,
  degradeButtonsToFallback,
})
