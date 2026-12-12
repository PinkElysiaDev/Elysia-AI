/**
 * Built-in `runtime/before-send` outbound redaction and moderation pipeline (`高-3`).
 *
 * Recursively scrubs registered secrets and inline credentials from outbound {@link Element}
 * trees (`text`, `markdown`, `card`, `quote`), then applies configured L0 keyword and
 * linear-safe regex moderation rules (`redact` or `block`).
 */

import type { RuntimeOutboundConfig, SecretRedactor } from '@elysia-ai/kernel'
import { type Element, ElementType } from '@elysia-ai/protocol'
import { validateLinearRegex } from '../filters/regex-guard.ts'

/** Canonical cancellation reason returned when `moderationAction === 'block'` trips. */
export const OUTBOUND_MODERATION_BLOCKED_REASON = 'outbound_moderation_blocked' as const

const DEFAULT_MODERATION_REPLACEMENT = '[已过滤]'
const REGEX_VALIDATE_FLAGS = 'i' as const
const REGEX_GLOBAL_INSENSITIVE_FLAGS = 'gi'
const REGEX_SPECIAL_CHARS_PATTERN = /[.*+?^${}()|[\]\\]/g

/** Outcome returned by {@link applyOutboundModeration}. */
export type OutboundModerationOutcome =
  | { readonly isBlocked: true; readonly reason: string }
  | { readonly isBlocked: false; readonly elements: Element[]; readonly didModify: boolean }

/** Outcome returned by {@link applyOutboundTextModeration} for non-IM text sinks (TTS, subtitles). */
export type OutboundTextModerationOutcome =
  | { readonly isBlocked: true; readonly reason: string }
  | { readonly isBlocked: false; readonly text: string; readonly didModify: boolean }

function escapeLiteralRegex(text: string): string {
  return text.replace(REGEX_SPECIAL_CHARS_PATTERN, '\\$&')
}

function compileSafeModerationMatchers(
  config: RuntimeOutboundConfig | undefined,
  onInvalidPattern?: (pattern: string, reason: string) => void,
): readonly RegExp[] {
  if (config === undefined) return []
  const matchers: RegExp[] = []

  for (const keyword of config.blockedKeywords ?? []) {
    if (keyword.length === 0) continue
    matchers.push(new RegExp(escapeLiteralRegex(keyword), REGEX_GLOBAL_INSENSITIVE_FLAGS))
  }

  for (const pattern of config.blockedPatterns ?? []) {
    if (pattern.length === 0) continue
    const safety = validateLinearRegex(pattern, REGEX_VALIDATE_FLAGS)
    if (!safety.isSafe) {
      onInvalidPattern?.(pattern, safety.reason ?? 'unsafe regex pattern')
      continue
    }
    try {
      matchers.push(new RegExp(pattern, REGEX_GLOBAL_INSENSITIVE_FLAGS))
    } catch {
      onInvalidPattern?.(pattern, 'syntax error')
    }
  }
  return matchers
}

interface TextTransformState {
  isBlocked: boolean
  didModify: boolean
}

function transformOutboundText(
  rawText: string,
  redactor: SecretRedactor,
  shouldRedactSecrets: boolean,
  matchers: readonly RegExp[],
  moderationAction: 'redact' | 'block',
  replacementText: string,
  state: TextTransformState,
): string {
  let current = shouldRedactSecrets ? redactor.redactString(rawText) : rawText
  if (current !== rawText) state.didModify = true

  for (const matcher of matchers) {
    matcher.lastIndex = 0
    if (!matcher.test(current)) continue
    if (moderationAction === 'block') {
      state.isBlocked = true
      return current
    }
    matcher.lastIndex = 0
    const nextText = current.replace(matcher, replacementText)
    if (nextText !== current) {
      current = nextText
      state.didModify = true
    }
  }
  return current
}

function transformElementNode(
  element: Element,
  transformText: (text: string) => string,
  state: TextTransformState,
): Element {
  if (state.isBlocked) return element

  if (element.type === ElementType.TEXT || element.type === ElementType.MARKDOWN) {
    const textAttrs = element.attrs as { readonly content: string }
    const nextContent = transformText(textAttrs.content)
    if (state.isBlocked || nextContent === textAttrs.content) return element
    return {
      ...element,
      attrs: { ...textAttrs, content: nextContent },
    } as Element
  }

  if (element.type === ElementType.CARD) {
    const attrs = element.attrs as {
      readonly title?: string
      readonly subtitle?: string
      readonly footer?: string
    }
    const nextTitle = attrs.title !== undefined ? transformText(attrs.title) : undefined
    const nextSubtitle =
      !state.isBlocked && attrs.subtitle !== undefined
        ? transformText(attrs.subtitle)
        : attrs.subtitle
    const nextFooter =
      !state.isBlocked && attrs.footer !== undefined ? transformText(attrs.footer) : attrs.footer
    const nextChildren = element.children.map((child) =>
      transformElementNode(child, transformText, state),
    )
    if (state.isBlocked) return element
    const didAttrsChange =
      nextTitle !== attrs.title || nextSubtitle !== attrs.subtitle || nextFooter !== attrs.footer
    const didChildrenChange = nextChildren.some((child, idx) => child !== element.children[idx])
    if (!didAttrsChange && !didChildrenChange) return element
    return {
      ...element,
      attrs: {
        ...element.attrs,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextSubtitle !== undefined ? { subtitle: nextSubtitle } : {}),
        ...(nextFooter !== undefined ? { footer: nextFooter } : {}),
      },
      children: nextChildren,
    } as Element
  }

  if (element.type === ElementType.IMAGE) {
    const attrs = element.attrs as { readonly alt?: unknown }
    if (typeof attrs.alt === 'string') {
      const nextAlt = transformText(attrs.alt)
      if (!state.isBlocked && nextAlt !== attrs.alt) {
        return { ...element, attrs: { ...element.attrs, alt: nextAlt } } as Element
      }
    }
    return element
  }

  if (element.type === ElementType.AUDIO) {
    const attrs = element.attrs as { readonly title?: unknown }
    if (typeof attrs.title === 'string') {
      const nextTitle = transformText(attrs.title)
      if (!state.isBlocked && nextTitle !== attrs.title) {
        return { ...element, attrs: { ...element.attrs, title: nextTitle } } as Element
      }
    }
    return element
  }

  if (element.type === ElementType.FILE) {
    const attrs = element.attrs as { readonly filename?: unknown }
    if (typeof attrs.filename === 'string') {
      const nextFilename = transformText(attrs.filename)
      if (!state.isBlocked && nextFilename !== attrs.filename) {
        return { ...element, attrs: { ...element.attrs, filename: nextFilename } } as Element
      }
    }
    return element
  }

  if (element.children.length > 0) {
    const nextChildren = element.children.map((child) =>
      transformElementNode(child, transformText, state),
    )
    const didChildrenChange = nextChildren.some((child, idx) => child !== element.children[idx])
    if (!didChildrenChange) return element
    return { ...element, children: nextChildren } as Element
  }

  return element
}

/**
 * Evaluate and transform an outbound {@link Element} list against secret redaction and
 * L0 moderation keywords/regexes before platform encoding.
 *
 * @param elements - Outbound message elements about to be encoded.
 * @param config - Active `runtime.outbound` L0 configuration snapshot.
 * @param redactor - Active {@link SecretRedactor} scrubbing registered secrets and credentials.
 * @param onInvalidPattern - Optional logger callback invoked if a configured regex is rejected.
 * @returns Either `{ isBlocked: true, reason }` or rewritten `{ isBlocked: false, elements, didModify }`.
 */
export function applyOutboundModeration(
  elements: readonly Element[],
  config: RuntimeOutboundConfig | undefined,
  redactor: SecretRedactor,
  onInvalidPattern?: (pattern: string, reason: string) => void,
): OutboundModerationOutcome {
  const shouldRedactSecrets = config?.redactSecrets !== false
  const moderationAction = config?.moderationAction ?? 'redact'
  const replacementText = config?.replacementText ?? DEFAULT_MODERATION_REPLACEMENT
  const matchers = compileSafeModerationMatchers(config, onInvalidPattern)

  if (!shouldRedactSecrets && matchers.length === 0) {
    return { isBlocked: false, elements: [...elements], didModify: false }
  }

  const state: TextTransformState = { isBlocked: false, didModify: false }
  const transformText = (text: string): string =>
    transformOutboundText(
      text,
      redactor,
      shouldRedactSecrets,
      matchers,
      moderationAction,
      replacementText,
      state,
    )

  const rewritten = elements.map((element) => transformElementNode(element, transformText, state))
  if (state.isBlocked) {
    return { isBlocked: true, reason: OUTBOUND_MODERATION_BLOCKED_REASON }
  }
  return { isBlocked: false, elements: rewritten, didModify: state.didModify }
}

/**
 * Evaluate and transform plain outbound text (e.g. TTS speech or Live2D/OBS subtitles)
 * against the same secret redaction and L0 moderation rules as IM messages (`R3-N9`).
 *
 * @param text - Raw outbound text string.
 * @param config - Active `runtime.outbound` L0 configuration snapshot.
 * @param redactor - Active {@link SecretRedactor}.
 * @param onInvalidPattern - Optional logger callback invoked if a configured regex is rejected.
 * @returns Either `{ isBlocked: true, reason }` or rewritten `{ isBlocked: false, text, didModify }`.
 */
export function applyOutboundTextModeration(
  text: string,
  config: RuntimeOutboundConfig | undefined,
  redactor: SecretRedactor,
  onInvalidPattern?: (pattern: string, reason: string) => void,
): OutboundTextModerationOutcome {
  if (text.length === 0) {
    return { isBlocked: false, text, didModify: false }
  }
  const shouldRedactSecrets = config?.redactSecrets !== false
  const moderationAction = config?.moderationAction ?? 'redact'
  const replacementText = config?.replacementText ?? DEFAULT_MODERATION_REPLACEMENT
  const matchers = compileSafeModerationMatchers(config, onInvalidPattern)

  if (!shouldRedactSecrets && matchers.length === 0) {
    return { isBlocked: false, text, didModify: false }
  }

  const state: TextTransformState = { isBlocked: false, didModify: false }
  const rewritten = transformOutboundText(
    text,
    redactor,
    shouldRedactSecrets,
    matchers,
    moderationAction,
    replacementText,
    state,
  )
  if (state.isBlocked) {
    return { isBlocked: true, reason: OUTBOUND_MODERATION_BLOCKED_REASON }
  }
  return { isBlocked: false, text: rewritten, didModify: state.didModify }
}
