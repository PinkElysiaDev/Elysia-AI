import { type Context, type Disposable, isPlainRecord, Service } from '@elysia-ai/kernel'
import { type Element, ElementType, h, isValidElementType } from '@elysia-ai/protocol'

const I18N_SERVICE_KEY = 'i18n' as const
const I18N_LOGGER_SCOPE = 'i18n'
const I18N_EFFECT_LABEL = 'i18n:overrides'
const CONFIG_RECONCILED_EVENT = 'config/reconciled' as const
const DEFAULT_FALLBACK_LOCALE = 'en'
const SCRIPT_SUBTAG_LENGTH = 4
const REGION_SUBTAG_LENGTH = 2
const PLACEHOLDER_OR_TAG_PATTERN = /\{\{|\}\}|\{([A-Za-z0-9_.-]+)\}|<([a-z][a-z0-9_-]*)([^>]*?)\/>/g
const ATTR_PAIR_PATTERN = /([a-zA-Z][a-zA-Z0-9_-]*)="([^"]*)"/g
const INLINE_VAR_PATTERN = /\{([A-Za-z0-9_.-]+)\}/g

/** Locale resolution input following the three-tier `user > channel > global` order. */
export interface ResolveLocaleInput {
  readonly userLocale?: string | null
  readonly channelLocale?: string | null
}

/** Optional defaults passed when mounting {@link I18nServiceImpl}. */
export interface I18nServiceOptions {
  /** Final fallback root locale (defaults to `'en'`). */
  readonly fallbackLocale?: string
  /** Optional initial runtime template overrides (`locale -> key -> template`). */
  readonly initialOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>
}

/** Authoritative contract for the `ctx.i18n` localization and Element-interpolation service. */
export interface I18nService extends Service {
  /** Register a nested or flat translation dictionary for `locale`; auto-restores previous entries on dispose. */
  define(locale: string, dict: Readonly<Record<string, unknown>>): Disposable
  /** Render a plain-text localized string with BCP-47 fallback and L0 override precedence. */
  t(key: string, params?: Readonly<Record<string, unknown>>, locale?: string): string
  /** Render a rich-message `Element[]` preserving passed `Element` params at the same array level. */
  renderElements(
    key: string,
    params?: Readonly<Record<string, unknown>>,
    locale?: string,
  ): readonly Element[]
  /** Compute the effective locale following `user > channel > runtime.defaultLocale`. */
  resolveLocale(input: ResolveLocaleInput): string
  /** Expand a BCP-47 locale tag into an ordered deduplicated fallback chain. */
  getFallbackChain(locale: string): readonly string[]
}

type CompiledTemplateSegment =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'var'; readonly path: readonly string[]; readonly rawKey: string }
  | {
      readonly kind: 'tag'
      readonly tagName: string
      readonly attrs: Readonly<Record<string, string>>
    }

interface DictEntryFrame {
  readonly token: symbol
  readonly compiled: readonly CompiledTemplateSegment[]
}

interface RuntimeI18nConfigExtension {
  readonly defaultLocale: string
  readonly fallbackLocale?: string
  readonly i18nOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>
}

/**
 * Normalize a BCP-47 locale tag (`zh_hans_cn` -> `zh-Hans-CN`, `en_us` -> `en-US`).
 *
 * @param rawLocale - Raw BCP-47 locale identifier.
 * @returns Canonically cased BCP-47 locale tag.
 */
export function normalizeBcp47Locale(rawLocale: string): string {
  const parts = rawLocale
    .trim()
    .replace(/_/g, '-')
    .split('-')
    .filter((segment) => segment.length > 0)
  if (parts.length === 0) return ''

  const normalized: string[] = []
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      normalized.push(part.toLowerCase())
    } else if (part.length === SCRIPT_SUBTAG_LENGTH) {
      normalized.push(`${part[0]?.toUpperCase() ?? ''}${part.slice(1).toLowerCase()}`)
    } else if (part.length === REGION_SUBTAG_LENGTH) {
      normalized.push(part.toUpperCase())
    } else {
      normalized.push(part)
    }
  }
  return normalized.join('-')
}

function appendUniqueLocale(chain: string[], tag: string): void {
  if (tag.length > 0 && !chain.includes(tag)) {
    chain.push(tag)
  }
}

/**
 * Expand a BCP-47 locale tag into an ordered, deduplicated fallback chain.
 *
 * Examples:
 * - `'zh-Hans-CN'` -> `['zh-Hans-CN', 'zh-CN', 'zh-Hans', 'zh', 'en']`
 * - `'zh-SG'` -> `['zh-SG', 'zh-Hans', 'zh-CN', 'zh', 'en']`
 * - `'zh-TW'` -> `['zh-TW', 'zh-Hant', 'zh', 'en']`
 *
 * @param locale - Target BCP-47 locale tag.
 * @param fallbackLocale - Final root fallback locale (defaults to `'en'`).
 * @returns Ordered readonly fallback chain.
 */
export function buildBcp47FallbackChain(
  locale: string,
  fallbackLocale: string = DEFAULT_FALLBACK_LOCALE,
): readonly string[] {
  const normalized = normalizeBcp47Locale(locale)
  const normalizedFallback = normalizeBcp47Locale(fallbackLocale) || DEFAULT_FALLBACK_LOCALE
  const chain: string[] = []

  if (normalized.length > 0) {
    appendUniqueLocale(chain, normalized)
    const parts = normalized.split('-')
    const language = parts[0] ?? ''
    const second = parts[1]
    const third = parts[2]

    if (parts.length >= 3 && second !== undefined && third !== undefined) {
      // e.g. zh-Hans-CN -> zh-CN, zh-Hans, zh
      appendUniqueLocale(chain, `${language}-${third}`)
      appendUniqueLocale(chain, `${language}-${second}`)
    } else if (parts.length === 2 && second !== undefined) {
      appendChineseRegionAliases(chain, language, second)
    }
    appendUniqueLocale(chain, language)
  }

  appendUniqueLocale(chain, normalizedFallback)
  return Object.freeze(chain)
}

function appendChineseRegionAliases(chain: string[], language: string, subtag: string): void {
  if (language !== 'zh') return
  if (subtag === 'SG') {
    appendUniqueLocale(chain, 'zh-Hans')
    appendUniqueLocale(chain, 'zh-CN')
    return
  }
  if (subtag === 'CN') {
    appendUniqueLocale(chain, 'zh-Hans')
    return
  }
  if (subtag === 'TW' || subtag === 'HK' || subtag === 'MO') {
    appendUniqueLocale(chain, 'zh-Hant')
  }
}

function isElementNode(value: unknown): value is Element {
  if (!isPlainRecord(value)) return false
  return (
    typeof value.type === 'string' &&
    isValidElementType(value.type) &&
    isPlainRecord(value.attrs) &&
    Array.isArray(value.children)
  )
}

function flattenDictionary(
  source: Readonly<Record<string, unknown>>,
  prefix: string,
  target: Map<string, string>,
): void {
  for (const [key, value] of Object.entries(source)) {
    const fullKey = prefix.length > 0 ? `${prefix}.${key}` : key
    if (typeof value === 'string') {
      target.set(fullKey, value)
    } else if (isPlainRecord(value)) {
      flattenDictionary(value, fullKey, target)
    }
  }
}

function parseTagAttributes(rawAttrChunk: string): Readonly<Record<string, string>> {
  const attrs: Record<string, string> = {}
  ATTR_PAIR_PATTERN.lastIndex = 0
  let match = ATTR_PAIR_PATTERN.exec(rawAttrChunk)
  while (match !== null) {
    const attrName = match[1]
    const attrVal = match[2]
    if (attrName !== undefined && attrVal !== undefined) {
      attrs[attrName] = attrVal
    }
    match = ATTR_PAIR_PATTERN.exec(rawAttrChunk)
  }
  return Object.freeze(attrs)
}

function compileTemplate(template: string): readonly CompiledTemplateSegment[] {
  const segments: CompiledTemplateSegment[] = []
  let lastIndex = 0
  PLACEHOLDER_OR_TAG_PATTERN.lastIndex = 0
  let match = PLACEHOLDER_OR_TAG_PATTERN.exec(template)

  while (match !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: 'literal', text: template.slice(lastIndex, match.index) })
    }
    const token = match[0]
    if (token === '{{' || token === '}}') {
      segments.push({ kind: 'literal', text: token[0] ?? '' })
    } else if (match[1] !== undefined) {
      segments.push({ kind: 'var', rawKey: match[1], path: match[1].split('.') })
    } else if (match[2] !== undefined) {
      segments.push({ kind: 'tag', tagName: match[2], attrs: parseTagAttributes(match[3] ?? '') })
    }
    lastIndex = match.index + token.length
    match = PLACEHOLDER_OR_TAG_PATTERN.exec(template)
  }

  if (lastIndex < template.length) {
    segments.push({ kind: 'literal', text: template.slice(lastIndex) })
  }
  return Object.freeze(segments)
}

function readParamByPath(
  params: Readonly<Record<string, unknown>> | undefined,
  path: readonly string[],
): unknown {
  if (params === undefined) return undefined
  const fullKey = path.join('.')
  if (Object.hasOwn(params, fullKey)) return params[fullKey]

  let current: unknown = params
  for (const segment of path) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

function interpolateInlineString(
  raw: string,
  params: Readonly<Record<string, unknown>> | undefined,
): string {
  return raw.replace(INLINE_VAR_PATTERN, (full, varName: string) => {
    const resolved = readParamByPath(params, varName.split('.'))
    if (resolved === undefined || resolved === null) return full
    return String(resolved)
  })
}

function instantiateTemplateTag(
  tagName: string,
  rawAttrs: Readonly<Record<string, string>>,
  params: Readonly<Record<string, unknown>> | undefined,
): Element | null {
  const resolved: Record<string, string> = {}
  for (const [attrKey, attrVal] of Object.entries(rawAttrs)) {
    resolved[attrKey] = interpolateInlineString(attrVal, params)
  }
  if (tagName === ElementType.AT) {
    if (resolved.id !== undefined) return h.at(resolved.id, resolved.name)
    if (resolved.type === 'all') return h.atAll()
    return null
  }
  if (tagName === ElementType.SHARP && resolved.id !== undefined) {
    return h.sharp(resolved.id, resolved.name)
  }
  if (tagName === ElementType.IMAGE && resolved.src !== undefined) {
    return h.image(resolved.src, { alt: resolved.alt })
  }
  return null
}

function appendInterpolatedValue(target: Element[], rawKey: string, value: unknown): void {
  if (value === undefined || value === null) {
    target.push(h.text(`{${rawKey}}`))
    return
  }
  if (isElementNode(value)) {
    target.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isElementNode(item)) target.push(item)
      else if (item !== undefined && item !== null) target.push(h.text(String(item)))
    }
    return
  }
  target.push(h.text(String(value)))
}

function renderCompiledToElements(
  compiled: readonly CompiledTemplateSegment[],
  params?: Readonly<Record<string, unknown>>,
): readonly Element[] {
  const nodes: Element[] = []
  for (const segment of compiled) {
    if (segment.kind === 'literal') {
      nodes.push(h.text(segment.text))
      continue
    }
    if (segment.kind === 'var') {
      appendInterpolatedValue(nodes, segment.rawKey, readParamByPath(params, segment.path))
      continue
    }
    const tagElement = instantiateTemplateTag(segment.tagName, segment.attrs, params)
    if (tagElement !== null) nodes.push(tagElement)
  }
  return h.normalize(nodes)
}

function compileOverridesMap(
  rawOverrides: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
): Map<string, Map<string, readonly CompiledTemplateSegment[]>> {
  const compiled = new Map<string, Map<string, readonly CompiledTemplateSegment[]>>()
  if (rawOverrides === undefined) return compiled

  for (const [rawLocale, entries] of Object.entries(rawOverrides)) {
    const locale = normalizeBcp47Locale(rawLocale)
    if (locale.length === 0) continue
    const flat = new Map<string, string>()
    flattenDictionary(entries, '', flat)
    const localeMap = new Map<string, readonly CompiledTemplateSegment[]>()
    for (const [key, template] of flat) {
      localeMap.set(key, compileTemplate(template))
    }
    compiled.set(locale, localeMap)
  }
  return compiled
}

/**
 * Core L2 localization service (`ctx.i18n`) providing three-tier locale resolution,
 * BCP-47 fallback chains, same-level `Element[]` interpolation, reversible plugin
 * dictionary registration, and zero-restart L0 `runtime.i18nOverrides` hot reloads.
 */
export class I18nServiceImpl extends Service implements I18nService {
  /** Authoritative Cordis service key registered on `ctx.i18n`. */
  static readonly provide = I18N_SERVICE_KEY
  /** Strong dependency ensuring `ctx.config` is active before initialization. */
  static readonly inject = ['config'] as const

  private readonly options: I18nServiceOptions
  private readonly pluginDicts = new Map<string, Map<string, DictEntryFrame[]>>()
  private overrideStore = new Map<string, Map<string, readonly CompiledTemplateSegment[]>>()

  /**
   * Construct an {@link I18nServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context providing `config`.
   * @param options - Optional fallback locale and initial overrides.
   */
  constructor(ctx: Context, options?: I18nServiceOptions) {
    super(ctx, I18nServiceImpl.provide)
    this.options = options ?? {}
  }

  /**
   * Load initial `runtime.i18nOverrides` and subscribe to L0 `config/reconciled` updates.
   */
  async [Service.init](): Promise<void> {
    await this.ctx.effect(() => {
      this.refreshOverridesFromConfig()
      const unsubscribe = this.ctx.on(CONFIG_RECONCILED_EVENT, () => {
        this.refreshOverridesFromConfig()
      })
      return () => {
        unsubscribe()
        this.overrideStore.clear()
        this.pluginDicts.clear()
      }
    }, I18N_EFFECT_LABEL)
  }

  /** @inheritdoc */
  define(locale: string, dict: Readonly<Record<string, unknown>>): Disposable {
    const normalizedLocale = normalizeBcp47Locale(locale)
    const flattened = new Map<string, string>()
    flattenDictionary(dict, '', flattened)

    const token = Symbol(`i18n:${normalizedLocale}`)
    const registeredKeys: string[] = []

    const disposeEffect = this.ctx.effect(() => {
      let localeBucket = this.pluginDicts.get(normalizedLocale)
      if (localeBucket === undefined) {
        localeBucket = new Map<string, DictEntryFrame[]>()
        this.pluginDicts.set(normalizedLocale, localeBucket)
      }

      for (const [key, template] of flattened) {
        let stack = localeBucket.get(key)
        if (stack === undefined) {
          stack = []
          localeBucket.set(key, stack)
        }
        stack.push({ token, compiled: compileTemplate(template) })
        registeredKeys.push(key)
      }

      return () => {
        this.removeDictionaryFrame(normalizedLocale, registeredKeys, token)
      }
    }, `i18n:define:${normalizedLocale}`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  t(key: string, params?: Readonly<Record<string, unknown>>, locale?: string): string {
    const compiled = this.lookupTemplate(key, locale)
    if (compiled === null) {
      this.ctx
        .logger(I18N_LOGGER_SCOPE)
        .debug({ key, locale }, 'i18n key not found in fallback chain')
      return key
    }
    const elements = renderCompiledToElements(compiled, params)
    return h.toPlainText(elements)
  }

  /** @inheritdoc */
  renderElements(
    key: string,
    params?: Readonly<Record<string, unknown>>,
    locale?: string,
  ): readonly Element[] {
    const compiled = this.lookupTemplate(key, locale)
    if (compiled === null) {
      this.ctx
        .logger(I18N_LOGGER_SCOPE)
        .debug({ key, locale }, 'i18n key not found in fallback chain')
      return Object.freeze([h.text(key)])
    }
    return renderCompiledToElements(compiled, params)
  }

  /** @inheritdoc */
  resolveLocale(input: ResolveLocaleInput): string {
    if (typeof input.userLocale === 'string' && input.userLocale.trim().length > 0) {
      return normalizeBcp47Locale(input.userLocale)
    }
    if (typeof input.channelLocale === 'string' && input.channelLocale.trim().length > 0) {
      return normalizeBcp47Locale(input.channelLocale)
    }
    const configuredDefault = this.readRuntimeConfig().defaultLocale
    return normalizeBcp47Locale(configuredDefault)
  }

  /** @inheritdoc */
  getFallbackChain(locale: string): readonly string[] {
    const fallbackLocale =
      this.readRuntimeConfig().fallbackLocale ??
      this.options.fallbackLocale ??
      DEFAULT_FALLBACK_LOCALE
    return buildBcp47FallbackChain(locale, fallbackLocale)
  }

  private readRuntimeConfig(): RuntimeI18nConfigExtension {
    return this.ctx.config.getSnapshot().data.runtime as unknown as RuntimeI18nConfigExtension
  }

  private refreshOverridesFromConfig(): void {
    const configuredOverrides =
      this.readRuntimeConfig().i18nOverrides ?? this.options.initialOverrides
    // Atomically swap override dictionary reference for tear-free L0 hot reads.
    this.overrideStore = compileOverridesMap(configuredOverrides)
  }

  private lookupTemplate(
    key: string,
    explicitLocale?: string,
  ): readonly CompiledTemplateSegment[] | null {
    const effectiveLocale =
      explicitLocale !== undefined && explicitLocale.trim().length > 0
        ? explicitLocale
        : this.readRuntimeConfig().defaultLocale
    const chain = this.getFallbackChain(effectiveLocale)

    for (const candidateLocale of chain) {
      const overrideCompiled = this.overrideStore.get(candidateLocale)?.get(key)
      if (overrideCompiled !== undefined) return overrideCompiled

      const stack = this.pluginDicts.get(candidateLocale)?.get(key)
      const topFrame = stack !== undefined ? stack[stack.length - 1] : undefined
      if (topFrame !== undefined) return topFrame.compiled
    }
    return null
  }

  private removeDictionaryFrame(locale: string, keys: readonly string[], token: symbol): void {
    const localeBucket = this.pluginDicts.get(locale)
    if (localeBucket === undefined) return

    for (const key of keys) {
      const stack = localeBucket.get(key)
      if (stack === undefined) continue
      const idx = stack.findIndex((frame) => frame.token === token)
      if (idx >= 0) stack.splice(idx, 1)
      if (stack.length === 0) localeBucket.delete(key)
    }
    if (localeBucket.size === 0) {
      this.pluginDicts.delete(locale)
    }
  }
}
