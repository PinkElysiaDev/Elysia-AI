import { ErrorDomain, SessionUserError } from '@elysia-ai/kernel'
import { type Element, ElementType, h } from '@elysia-ai/protocol'
import { z } from 'zod'
import {
  type CommandToken,
  type OptionCommandToken,
  RUNTIME_COMMAND_INVALID_ARGS_CODE,
} from './tokenizer.ts'

const HTTP_STATUS_BAD_REQUEST = 400
const MIN_NON_EMPTY_LENGTH = 1
const MS_PER_SECOND = 1_000
const MS_PER_MINUTE = 60 * MS_PER_SECOND
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const WRAPPED_SCHEMA_TYPES = new Set(['optional', 'default', 'prefault', 'nullable', 'readonly'])
const DURATION_SEGMENT_PATTERN = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi
const PLAIN_INTEGER_MS_PATTERN = /^\d+$/
const KEBAB_SEGMENT_PATTERN = /-([a-zA-Z0-9])/g
const CAMEL_BOUNDARY_PATTERN = /([a-z0-9])([A-Z])/g

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: MS_PER_SECOND,
  m: MS_PER_MINUTE,
  h: MS_PER_HOUR,
  d: MS_PER_DAY,
}

const TRUE_BOOLEAN_LITERALS = new Set(['true', '1', 'yes', 'on'])
const FALSE_BOOLEAN_LITERALS = new Set(['false', '0', 'no', 'off'])

/** Special semantic argument domain kinds recognized by {@link cmdArgs} and the arg mapper. */
export const CommandArgKind = {
  USER: 'user',
  DURATION: 'duration',
  CHANNEL: 'channel',
  ELEMENTS: 'elements',
} as const

/** Union of semantic {@link CommandArgKind} string literals. */
export type CommandArgKind = (typeof CommandArgKind)[keyof typeof CommandArgKind]

/** Declarative metadata attached via Zod v4 `.meta(...)` on command argument fields. */
export interface CommandArgMeta {
  /** Zero-based positional argument order; omitted means named `--option`. */
  readonly positional?: number
  /** Single-character short flag alias (e.g. `'p'` for `-p`). */
  readonly short?: string
  /** i18n message key used for interactive prompting when this required argument is missing. */
  readonly promptKey?: string
  /** Absorb all trailing positional tokens (valid only on the final positional field). */
  readonly rest?: boolean
  /** Semantic domain tag emitted by {@link cmdArgs} helpers. */
  readonly kind?: CommandArgKind
  /** Optional display placeholder in auto-generated usage help. */
  readonly placeholder?: string
}

/** Introspected descriptor for a single field inside a command's Zod object schema. */
export interface CommandArgFieldDescriptor {
  readonly name: string
  readonly baseType: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'enum' | 'unknown'
  readonly isRequired: boolean
  readonly hasDefault: boolean
  readonly description: string | undefined
  readonly enumValues: readonly string[] | undefined
  readonly meta: CommandArgMeta
}

/** Structured field-level argument validation error returned by {@link resolveCommandArgs}. */
export interface CommandArgIssue {
  readonly field: string
  readonly message: string
}

/** Options controlling {@link resolveCommandArgs} and {@link parseCommandArgs}. */
export interface ParseCommandArgsOptions {
  /** Command name shown in auto-generated usage text (e.g. `'group ban'`). */
  readonly commandName?: string
  /** Command prefix shown in usage lines (defaults to `'/'`). */
  readonly prefix?: string
}

/** Non-throwing discriminated outcome returned by {@link resolveCommandArgs}. */
export type ResolveCommandArgsResult<TArgs> =
  | { readonly ok: true; readonly args: TArgs }
  | {
      readonly ok: false
      readonly issues: readonly CommandArgIssue[]
      readonly missingPromptFields: readonly CommandArgFieldDescriptor[]
      readonly usage: string
    }

interface IntrospectableZodNode {
  readonly def: {
    readonly type: string
    readonly innerType?: IntrospectableZodNode
    readonly shape?: Readonly<Record<string, IntrospectableZodNode>>
    readonly entries?: Readonly<Record<string, string>>
  }
  readonly description?: string
  meta?: () => Record<string, unknown> | undefined
}

const ElementSchema: z.ZodType<Element> = z.object({
  type: z.string(),
  attrs: z.record(z.string(), z.unknown()),
  children: z.array(z.unknown()),
}) as unknown as z.ZodType<Element>

/**
 * Standard JSON-Schema-compatible Zod v4 helpers for common chat command argument domains.
 *
 * Every helper produces a pure synchronous Zod schema with `.meta({ kind })` so the same
 * schema drives human chat parsing, auto-generated `/help`, interactive prompts, and
 * `z.toJSONSchema()` Agent Tool export without transforms.
 */
export const cmdArgs = {
  /** User ID string coerced from `<at id="..."/>` atomic elements, `@id`, or raw string IDs. */
  user(): z.ZodString {
    return z.string().min(MIN_NON_EMPTY_LENGTH).meta({ kind: CommandArgKind.USER })
  },
  /** Non-negative duration in milliseconds coerced from human strings (`30s`, `15m`, `1h30m`) or integer ms. */
  duration(): z.ZodNumber {
    return z.number().int().nonnegative().meta({ kind: CommandArgKind.DURATION })
  },
  /** Channel ID string coerced from `<sharp id="..."/>` atomic elements, `#id`, or raw string IDs. */
  channel(): z.ZodString {
    return z.string().min(MIN_NON_EMPTY_LENGTH).meta({ kind: CommandArgKind.CHANNEL })
  },
  /** Rich-message `Element[]` array preserving `<at/>`, `<image/>`, and text nodes intact. */
  elements(): z.ZodArray<z.ZodType<Element>> {
    return z.array(ElementSchema).min(MIN_NON_EMPTY_LENGTH).meta({ kind: CommandArgKind.ELEMENTS })
  },
} as const

/**
 * Parse a human duration string (`500ms`, `30s`, `15m`, `2h`, `1d`, `1h30m`, or integer ms)
 * into whole milliseconds.
 *
 * @param raw - Raw duration token string.
 * @returns Non-negative integer milliseconds, or `null` if invalid.
 */
export function parseDurationMs(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  if (PLAIN_INTEGER_MS_PATTERN.test(trimmed)) {
    const numeric = Number(trimmed)
    return Number.isSafeInteger(numeric) ? numeric : null
  }

  let totalMs = 0
  let consumedLength = 0
  DURATION_SEGMENT_PATTERN.lastIndex = 0
  let match = DURATION_SEGMENT_PATTERN.exec(trimmed)
  while (match !== null) {
    if (match.index !== consumedLength) return null
    const amount = Number(match[1])
    const unitKey = (match[2] ?? '').toLowerCase()
    const multiplier = DURATION_UNIT_MS[unitKey]
    if (!Number.isFinite(amount) || multiplier === undefined) return null
    totalMs += amount * multiplier
    consumedLength += match[0].length
    match = DURATION_SEGMENT_PATTERN.exec(trimmed)
  }

  if (consumedLength !== trimmed.length) return null
  const rounded = Math.round(totalMs)
  return Number.isSafeInteger(rounded) ? rounded : null
}

function kebabToCamelCase(input: string): string {
  return input.replace(KEBAB_SEGMENT_PATTERN, (_, char: string) => char.toUpperCase())
}

function camelToKebabCase(input: string): string {
  return input.replace(CAMEL_BOUNDARY_PATTERN, '$1-$2').toLowerCase()
}

function readMetaFromNode(node: IntrospectableZodNode): CommandArgMeta {
  const rawMeta = node.meta?.()
  if (rawMeta === undefined) return {}
  return {
    positional: typeof rawMeta.positional === 'number' ? rawMeta.positional : undefined,
    short: typeof rawMeta.short === 'string' ? rawMeta.short : undefined,
    promptKey: typeof rawMeta.promptKey === 'string' ? rawMeta.promptKey : undefined,
    rest: rawMeta.rest === true ? true : undefined,
    kind: isCommandArgKind(rawMeta.kind) ? rawMeta.kind : undefined,
    placeholder: typeof rawMeta.placeholder === 'string' ? rawMeta.placeholder : undefined,
  }
}

function isCommandArgKind(value: unknown): value is CommandArgKind {
  return (
    value === CommandArgKind.USER ||
    value === CommandArgKind.DURATION ||
    value === CommandArgKind.CHANNEL ||
    value === CommandArgKind.ELEMENTS
  )
}

function mergeArgMeta(outer: CommandArgMeta, inner: CommandArgMeta): CommandArgMeta {
  return {
    positional: outer.positional ?? inner.positional,
    short: outer.short ?? inner.short,
    promptKey: outer.promptKey ?? inner.promptKey,
    rest: outer.rest ?? inner.rest,
    kind: outer.kind ?? inner.kind,
    placeholder: outer.placeholder ?? inner.placeholder,
  }
}

function mapZodTypeToBase(zodType: string): CommandArgFieldDescriptor['baseType'] {
  if (zodType === 'string') return 'string'
  if (zodType === 'number' || zodType === 'int') return 'number'
  if (zodType === 'boolean') return 'boolean'
  if (zodType === 'array') return 'array'
  if (zodType === 'object') return 'object'
  if (zodType === 'enum') return 'enum'
  return 'unknown'
}

/**
 * Introspect every field of a Zod v4 `z.object(...)` command argument schema.
 *
 * @param schema - Command arguments Zod object schema.
 * @returns Readonly list of structured {@link CommandArgFieldDescriptor} items.
 */
export function inspectCommandArgsSchema(
  schema: z.ZodObject,
): readonly CommandArgFieldDescriptor[] {
  const rootNode = schema as unknown as IntrospectableZodNode
  const shape = rootNode.def.shape
  if (shape === undefined) return []

  const descriptors: CommandArgFieldDescriptor[] = []
  for (const [name, rawFieldNode] of Object.entries(shape)) {
    let current = rawFieldNode
    let isOptional = false
    let hasDefault = false
    let description = current.description
    let mergedMeta = readMetaFromNode(current)

    while (WRAPPED_SCHEMA_TYPES.has(current.def.type) && current.def.innerType !== undefined) {
      if (current.def.type === 'optional') isOptional = true
      if (current.def.type === 'default' || current.def.type === 'prefault') hasDefault = true
      current = current.def.innerType
      description = description ?? current.description
      mergedMeta = mergeArgMeta(mergedMeta, readMetaFromNode(current))
    }

    const enumValues =
      current.def.type === 'enum' && current.def.entries !== undefined
        ? Object.values(current.def.entries)
        : undefined

    descriptors.push(
      Object.freeze({
        name,
        baseType: mapZodTypeToBase(current.def.type),
        isRequired: !isOptional && !hasDefault,
        hasDefault,
        description,
        enumValues,
        meta: Object.freeze(mergedMeta),
      }),
    )
  }

  return Object.freeze(descriptors)
}

function tokenToElement(token: CommandToken): Element {
  if (token.kind === 'element') return token.element
  if (token.kind === 'text') return h.text(token.value)
  const rawFlag = token.isShort ? `-${token.name}` : `--${token.name}`
  return h.text(rawFlag)
}

function tokenToPlainText(token: CommandToken): string {
  if (token.kind === 'text') return token.value
  if (token.kind === 'element') return extractElementStringValue(token.element)
  return token.isShort ? `-${token.name}` : `--${token.name}`
}

function extractElementStringValue(element: Element): string {
  if (element.type === ElementType.AT) {
    const attrs = element.attrs as { readonly id?: string; readonly name?: string }
    return attrs.id ?? attrs.name ?? ''
  }
  if (element.type === ElementType.SHARP) {
    const attrs = element.attrs as { readonly id: string }
    return attrs.id
  }
  if (
    element.type === ElementType.IMAGE ||
    element.type === ElementType.AUDIO ||
    element.type === ElementType.VIDEO ||
    element.type === ElementType.FILE
  ) {
    const attrs = element.attrs as { readonly src: string }
    return attrs.src
  }
  if (element.type === ElementType.TEXT) {
    const attrs = element.attrs as { readonly content: string }
    return attrs.content
  }
  return ''
}

function coerceBooleanLiteral(raw: string): boolean | string {
  const lowered = raw.trim().toLowerCase()
  if (TRUE_BOOLEAN_LITERALS.has(lowered)) return true
  if (FALSE_BOOLEAN_LITERALS.has(lowered)) return false
  return raw
}

function coerceSingleTokenValue(field: CommandArgFieldDescriptor, token: CommandToken): unknown {
  if (field.meta.kind === CommandArgKind.ELEMENTS) {
    return [tokenToElement(token)]
  }
  if (field.meta.kind === CommandArgKind.USER) {
    if (token.kind === 'element' && token.element.type === ElementType.AT) {
      return extractElementStringValue(token.element)
    }
    const text = tokenToPlainText(token)
    return text.startsWith('@') ? text.slice(1) : text
  }
  if (field.meta.kind === CommandArgKind.CHANNEL) {
    if (token.kind === 'element' && token.element.type === ElementType.SHARP) {
      return extractElementStringValue(token.element)
    }
    const text = tokenToPlainText(token)
    return text.startsWith('#') ? text.slice(1) : text
  }
  if (field.meta.kind === CommandArgKind.DURATION) {
    const parsed = parseDurationMs(tokenToPlainText(token))
    return parsed !== null ? parsed : tokenToPlainText(token)
  }

  return coerceScalarByBaseType(field.baseType, tokenToPlainText(token))
}

function coerceScalarByBaseType(
  baseType: CommandArgFieldDescriptor['baseType'],
  rawText: string,
): unknown {
  if (baseType === 'number') {
    const trimmed = rawText.trim()
    if (trimmed.length === 0) return rawText
    const numeric = Number(trimmed)
    return Number.isFinite(numeric) ? numeric : rawText
  }
  if (baseType === 'boolean') {
    return coerceBooleanLiteral(rawText)
  }
  return rawText
}

function coerceRestTokens(
  field: CommandArgFieldDescriptor,
  tokens: readonly CommandToken[],
): unknown {
  if (field.meta.kind === CommandArgKind.ELEMENTS) {
    return tokens.map(tokenToElement)
  }
  return tokens.map(tokenToPlainText).join(' ')
}

function lookupOptionField(
  option: OptionCommandToken,
  byName: ReadonlyMap<string, CommandArgFieldDescriptor>,
  byShort: ReadonlyMap<string, CommandArgFieldDescriptor>,
): CommandArgFieldDescriptor | undefined {
  if (option.isShort) return byShort.get(option.name)
  return byName.get(option.name) ?? byName.get(kebabToCamelCase(option.name))
}

function buildFieldLookupMaps(descriptors: readonly CommandArgFieldDescriptor[]): {
  readonly byName: ReadonlyMap<string, CommandArgFieldDescriptor>
  readonly byShort: ReadonlyMap<string, CommandArgFieldDescriptor>
  readonly positionals: readonly CommandArgFieldDescriptor[]
} {
  const byName = new Map<string, CommandArgFieldDescriptor>()
  const byShort = new Map<string, CommandArgFieldDescriptor>()
  const positionals: CommandArgFieldDescriptor[] = []

  for (const field of descriptors) {
    byName.set(field.name, field)
    if (field.meta.short !== undefined) byShort.set(field.meta.short, field)
    if (field.meta.positional !== undefined) positionals.push(field)
  }
  positionals.sort((left, right) => (left.meta.positional ?? 0) - (right.meta.positional ?? 0))
  return { byName, byShort, positionals }
}

function mapTokensToRawObject(
  descriptors: readonly CommandArgFieldDescriptor[],
  tokens: readonly CommandToken[],
): { readonly rawArgs: Record<string, unknown>; readonly parseIssues: CommandArgIssue[] } {
  const { byName, byShort, positionals } = buildFieldLookupMaps(descriptors)
  const rawArgs: Record<string, unknown> = {}
  const parseIssues: CommandArgIssue[] = []
  const positionalTokens: CommandToken[] = []

  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (token === undefined) break
    if (token.kind !== 'option') {
      positionalTokens.push(token)
      index += 1
      continue
    }

    const field = lookupOptionField(token, byName, byShort)
    if (field === undefined) {
      const displayFlag = token.isShort ? `-${token.name}` : `--${token.name}`
      parseIssues.push({ field: token.name, message: `Unknown option "${displayFlag}"` })
      index += 1
      continue
    }

    index = consumeOptionValue(field, token, tokens, index, rawArgs, parseIssues)
  }

  assignPositionalTokens(positionals, positionalTokens, rawArgs)
  return { rawArgs, parseIssues }
}

function consumeOptionValue(
  field: CommandArgFieldDescriptor,
  option: OptionCommandToken,
  tokens: readonly CommandToken[],
  currentIndex: number,
  rawArgs: Record<string, unknown>,
  parseIssues: CommandArgIssue[],
): number {
  if (field.baseType === 'boolean') {
    rawArgs[field.name] =
      option.inlineValue !== undefined
        ? coerceBooleanLiteral(option.inlineValue)
        : !option.isNegated
    return currentIndex + 1
  }

  if (option.inlineValue !== undefined) {
    rawArgs[field.name] = coerceSingleTokenValue(field, {
      kind: 'text',
      value: option.inlineValue,
      isQuoted: false,
      isAfterTerminator: false,
      rawOffset: option.rawOffset,
    })
    return currentIndex + 1
  }

  const nextToken = tokens[currentIndex + 1]
  if (nextToken === undefined || nextToken.kind === 'option') {
    parseIssues.push({
      field: field.name,
      message: `Option "--${camelToKebabCase(field.name)}" requires a value`,
    })
    return currentIndex + 1
  }

  rawArgs[field.name] = coerceSingleTokenValue(field, nextToken)
  return currentIndex + 2
}

function assignPositionalTokens(
  positionals: readonly CommandArgFieldDescriptor[],
  positionalTokens: readonly CommandToken[],
  rawArgs: Record<string, unknown>,
): void {
  let tokenCursor = 0
  for (const [idx, field] of positionals.entries()) {
    if (rawArgs[field.name] !== undefined) continue
    if (tokenCursor >= positionalTokens.length) break

    const isLastPositional = idx === positionals.length - 1
    if (field.meta.rest && isLastPositional) {
      rawArgs[field.name] = coerceRestTokens(field, positionalTokens.slice(tokenCursor))
      return
    }
    const token = positionalTokens[tokenCursor]
    if (token !== undefined) {
      rawArgs[field.name] = coerceSingleTokenValue(field, token)
    }
    tokenCursor += 1
  }
}

function formatFieldPlaceholder(field: CommandArgFieldDescriptor): string {
  const label = field.meta.placeholder ?? field.name
  const suffix = field.meta.rest ? '...' : ''
  return field.isRequired ? `<${label}${suffix}>` : `[${label}${suffix}]`
}

function formatOptionSummary(field: CommandArgFieldDescriptor): string {
  const kebab = camelToKebabCase(field.name)
  const flagPart =
    field.meta.short !== undefined ? `-${field.meta.short}, --${kebab}` : `--${kebab}`
  const valuePart = field.baseType === 'boolean' ? '' : ` <${field.meta.kind ?? field.baseType}>`
  const descPart = field.description !== undefined ? `  ${field.description}` : ''
  const reqTag = field.isRequired ? ' (required)' : ''
  return `  ${flagPart}${valuePart}${reqTag}${descPart}`
}

/**
 * Generate clean localized-friendly command usage and option help text directly from a Zod schema.
 *
 * @param commandName - Canonical command name (e.g. `'announce'` or `'group ban'`).
 * @param schema - Optional Zod object schema describing command arguments.
 * @param prefix - Display command prefix (defaults to `'/'`).
 * @returns Multi-line formatted usage summary string.
 */
export function formatCommandUsage(
  commandName: string,
  schema?: z.ZodObject,
  prefix = '/',
): string {
  if (schema === undefined) {
    return `Usage: ${prefix}${commandName}`
  }
  const descriptors = inspectCommandArgsSchema(schema)
  const { positionals } = buildFieldLookupMaps(descriptors)
  const optionFields = descriptors.filter((field) => field.meta.positional === undefined)

  const headerParts = [`${prefix}${commandName}`]
  for (const posField of positionals) {
    headerParts.push(formatFieldPlaceholder(posField))
  }
  if (optionFields.length > 0) {
    headerParts.push('[options]')
  }

  const lines = [`Usage: ${headerParts.join(' ')}`]
  if (positionals.length > 0) {
    lines.push('Arguments:')
    for (const posField of positionals) {
      const desc = posField.description !== undefined ? `  ${posField.description}` : ''
      lines.push(`  ${formatFieldPlaceholder(posField)}${desc}`)
    }
  }
  if (optionFields.length > 0) {
    lines.push('Options:')
    for (const optField of optionFields) {
      lines.push(formatOptionSummary(optField))
    }
  }
  return lines.join('\n')
}

/**
 * Map tokenized command arguments against a Zod v4 object schema without throwing,
 * surfacing missing interactive-promptable fields, field-level issues, and auto-generated usage.
 *
 * @param schema - Command Zod v4 object schema.
 * @param tokens - Tokenized input produced by {@link tokenizeCommandElements}.
 * @param options - Optional command name and prefix for usage generation.
 * @returns Discriminated {@link ResolveCommandArgsResult}.
 */
export function resolveCommandArgs<TSchema extends z.ZodObject>(
  schema: TSchema,
  tokens: readonly CommandToken[],
  options?: ParseCommandArgsOptions,
): ResolveCommandArgsResult<z.infer<TSchema>> {
  const descriptors = inspectCommandArgsSchema(schema)
  const { rawArgs, parseIssues } = mapTokensToRawObject(descriptors, tokens)
  const usage = formatCommandUsage(options?.commandName ?? 'command', schema, options?.prefix)

  if (parseIssues.length > 0) {
    return { ok: false, issues: Object.freeze(parseIssues), missingPromptFields: [], usage }
  }

  const parsed = schema.safeParse(rawArgs)
  if (parsed.success) {
    return { ok: true, args: parsed.data }
  }

  const issues: CommandArgIssue[] = parsed.error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.map(String).join('.') : 'args',
    message: issue.message,
  }))
  const missingPromptFields = descriptors.filter(
    (field) =>
      field.isRequired && field.meta.promptKey !== undefined && rawArgs[field.name] === undefined,
  )

  return {
    ok: false,
    issues: Object.freeze(issues),
    missingPromptFields: Object.freeze(missingPromptFields),
    usage,
  }
}

/**
 * Parse and validate tokenized command arguments against a Zod v4 schema, throwing a
 * user-facing {@link SessionUserError} (`RUNTIME_COMMAND_INVALID_ARGS`) with auto-generated
 * usage text on any failure.
 *
 * @param schema - Command Zod v4 object schema.
 * @param tokens - Tokenized input produced by {@link tokenizeCommandElements}.
 * @param options - Optional command name and prefix for usage text.
 * @returns Validated typed command arguments object.
 * @throws {SessionUserError} With code `RUNTIME_COMMAND_INVALID_ARGS` on invalid arguments.
 */
export function parseCommandArgs<TSchema extends z.ZodObject>(
  schema: TSchema,
  tokens: readonly CommandToken[],
  options?: ParseCommandArgsOptions,
): z.infer<TSchema> {
  const result = resolveCommandArgs(schema, tokens, options)
  if (result.ok) return result.args

  const issueSummary = result.issues.map((item) => `${item.field}: ${item.message}`).join('; ')
  throw new SessionUserError({
    code: RUNTIME_COMMAND_INVALID_ARGS_CODE,
    domain: ErrorDomain.RUNTIME,
    message: `Invalid command arguments (${issueSummary})\n${result.usage}`,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    userMessageKey: 'runtime.command.invalidArgs',
    userMessageParams: {
      commandName: options?.commandName ?? 'command',
      errors: issueSummary,
      usage: result.usage,
    },
    details: {
      issues: result.issues,
      usage: result.usage,
    },
  })
}
