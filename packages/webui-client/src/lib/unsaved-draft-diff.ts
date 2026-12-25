import type { ControlPlaneProjectedConfigSchema } from '@elysia-ai/webui/contracts'
import { useEffect, useRef } from 'react'
import {
  buildResolvedGroupSections,
  getFlattenedSoleObjectField,
  isPlainRecord,
  type ResolvedFieldSpec,
  resolveObjectFields,
  resolvePrimarySchemaType,
} from '../components/schema-form/schema-types.ts'
import { type UnsavedDraftChangeItem, useStudioStore } from './store.ts'

const MAX_SUMMARY_VALUE_CHARS = 36
const TRUNCATION_ELLIPSIS = '…'
const SECRET_REF_PREFIX = '$' + '{secret:'
const ENV_REF_PREFIX = '$' + '{env:'
const REF_SUFFIX = '}'
const MASKED_SECRET_SOURCE_SECRET = 'secret'
const MASKED_SECRET_SOURCE_ENV = 'env'
const MASKED_SECRET_SOURCE_PLAINTEXT = 'plaintext'
const MASKED_SECRET_SOURCES: ReadonlySet<string> = new Set([
  MASKED_SECRET_SOURCE_SECRET,
  MASKED_SECRET_SOURCE_ENV,
  MASKED_SECRET_SOURCE_PLAINTEXT,
])
const MASKED_SOURCE_TO_REF_PREFIX: Readonly<Record<string, string>> = {
  [MASKED_SECRET_SOURCE_SECRET]: SECRET_REF_PREFIX,
  [MASKED_SECRET_SOURCE_ENV]: ENV_REF_PREFIX,
}
const SCHEMA_TYPE_STRING = 'string'
const SCHEMA_TYPE_ARRAY = 'array'
const WIDGET_OBJECT = 'object'
const SECRET_CHANGE_SUMMARY = '密钥配置已变更'
const BOOLEAN_ON_LABEL = '已开启'
const BOOLEAN_OFF_LABEL = '已关闭'
const RESTORED_DEFAULT_SUMMARY = '已恢复默认'
const NULL_VALUE_LABEL = '空'
const EMPTY_STRING_LABEL = '""'
const OBJECT_VALUE_LABEL = '对象'
const JSON_ERROR_ITEM_ID = '__json_error__'
const JSON_ERROR_LABEL = 'JSON 源码'
const JSON_ERROR_SUMMARY = '存在语法错误，尚未解析'
const LOCATE_PULSE_CLASS = 'studio-locate-pulse'
const LOCATE_PULSE_DURATION_MS = 1_600
const DEFAULT_LOCATE_DELAY_MS = 100
const SCROLL_OVERFLOW_Y_PATTERN = /(?:auto|scroll|overlay)/
const MAIN_ELEMENT_TAG_NAME = 'MAIN'
const SECTION_SCROLL_TOP_OFFSET_PX = 24
const TALL_FIELD_VIEWPORT_RATIO = 0.75
const FOCUSABLE_CONTROL_SELECTOR =
  'input:not(:disabled), textarea:not(:disabled), select:not(:disabled), button[role="switch"]:not(:disabled)'

/** Vertical alignment mode used when scrolling a located element into its scroll container. */
export type ScrollLocateAlign = 'start' | 'center'

/** Options accepted by {@link highlightAndScrollElement}. */
export interface HighlightAndScrollOptions {
  /** When `true`, moves keyboard focus to the element or its first enabled form control. */
  readonly shouldFocus?: boolean
  /** Vertical alignment mode inside the nearest scrollable container (`'start'` for sections, `'center'` for fields). */
  readonly align?: ScrollLocateAlign
}

/** Options accepted by {@link scrollAndPulseElement}. */
export interface ScrollAndPulseOptions extends HighlightAndScrollOptions {
  /** Optional delay (`ms`) before querying the DOM and scrolling. */
  readonly delayMs?: number
}

/** Options allowing trusted post-save transitions to bypass the unsaved-draft leave guard. */
export interface DraftGuardBypassOptions {
  /** When `true`, skips the unsaved-draft confirmation prompt for this transition. */
  readonly shouldBypassDraftGuard?: boolean
}

/**
 * Resolve the nearest ancestor element acting as an explicit vertical scroll container
 * (`overflow-y: auto|scroll|overlay`) for `element`, stopping before `document.body`.
 *
 * @param element - Descendant DOM element whose scroll container should be located.
 * @returns Nearest scrollable ancestor element, or `null` when none exists.
 */
export function findNearestScrollRoot(element: HTMLElement): HTMLElement | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  let current = element.parentElement
  while (current !== null && current !== document.body && current !== document.documentElement) {
    const overflowY = window.getComputedStyle(current).overflowY
    if (
      SCROLL_OVERFLOW_Y_PATTERN.test(overflowY) &&
      (current.scrollHeight > current.clientHeight || current.tagName === MAIN_ELEMENT_TAG_NAME)
    ) {
      return current
    }
    current = current.parentElement
  }
  return null
}

function scrollWithinNearestScrollContainer(element: HTMLElement, align: ScrollLocateAlign): void {
  const scrollRoot = findNearestScrollRoot(element)
  if (scrollRoot === null) {
    element.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    return
  }
  const elementRect = element.getBoundingClientRect()
  const rootRect = scrollRoot.getBoundingClientRect()
  const elementOffsetInContent = scrollRoot.scrollTop + (elementRect.top - rootRect.top)
  const shouldAlignStart =
    align === 'start' || elementRect.height >= rootRect.height * TALL_FIELD_VIEWPORT_RATIO
  const desiredTop = shouldAlignStart
    ? elementOffsetInContent - SECTION_SCROLL_TOP_OFFSET_PX
    : elementOffsetInContent - (rootRect.height - elementRect.height) / 2
  const maxScrollTop = Math.max(0, scrollRoot.scrollHeight - scrollRoot.clientHeight)
  const clampedTop = Math.max(0, Math.min(desiredTop, maxScrollTop))
  // Scroll strictly on the nearest explicit scroll root so outer wrappers never propagate scroll.
  if (typeof scrollRoot.scrollTo === 'function') {
    scrollRoot.scrollTo({ top: clampedTop, behavior: 'smooth' })
  } else {
    scrollRoot.scrollTop = clampedTop
  }
}

/**
 * Scroll smoothly within the nearest explicit scroll container to `element`, restart the
 * `.studio-locate-pulse` highlight ring, and optionally focus the element (or its first enabled
 * form control).
 *
 * @param element - Target DOM element to scroll into view and highlight.
 * @param options - Optional focus and alignment behavior.
 * @returns Timer handle clearing the pulse class so callers may cancel it on unmount.
 */
export function highlightAndScrollElement(
  element: HTMLElement,
  options?: HighlightAndScrollOptions,
): ReturnType<typeof setTimeout> {
  const shouldFocus = options?.shouldFocus ?? true
  const align = options?.align ?? (shouldFocus ? 'center' : 'start')
  scrollWithinNearestScrollContainer(element, align)
  element.classList.remove(LOCATE_PULSE_CLASS)
  // Force reflow so repeating a locate jump restarts the CSS keyframe animation.
  void element.offsetWidth
  element.classList.add(LOCATE_PULSE_CLASS)
  const pulseTimer = setTimeout(
    () => element.classList.remove(LOCATE_PULSE_CLASS),
    LOCATE_PULSE_DURATION_MS,
  )
  if (shouldFocus) {
    const focusTarget = element.matches(FOCUSABLE_CONTROL_SELECTOR)
      ? element
      : element.querySelector<HTMLElement>(FOCUSABLE_CONTROL_SELECTOR)
    focusTarget?.focus({ preventScroll: true })
  }
  return pulseTimer
}

/**
 * Scroll smoothly to the first element matching `selector`, trigger the `.studio-locate-pulse`
 * highlight ring, and optionally focus the element (or its first enabled input control).
 *
 * @param selector - CSS selector locating the target field or section container.
 * @param options - Optional delay (`ms`), focus behavior, and scroll alignment.
 */
export function scrollAndPulseElement(selector: string, options?: ScrollAndPulseOptions): void {
  if (typeof document === 'undefined') return
  const delayMs = options?.delayMs ?? DEFAULT_LOCATE_DELAY_MS
  setTimeout(() => {
    const element = document.querySelector<HTMLElement>(selector)
    if (element) highlightAndScrollElement(element, options)
  }, delayMs)
}

/** Target descriptor passed to `onLocateField` when jumping to a schema-backed change item. */
export interface SchemaFieldLocateTarget {
  readonly dottedPath: string
  readonly groupId: string
  readonly isAdvanced: boolean
}

/** Input accepted by {@link computeSchemaDraftChanges}. */
export interface ComputeSchemaDraftChangesParams {
  readonly baseline: Readonly<Record<string, unknown>>
  readonly draft: Readonly<Record<string, unknown>>
  readonly projectedSchema?: ControlPlaneProjectedConfigSchema | null
  readonly jsonParseError?: string | null
  readonly onLocateField?: (target: SchemaFieldLocateTarget) => void
  readonly onLocateJson?: () => void
}

/** Input accepted by {@link useUnsavedDraftRegistration}. */
export interface UseUnsavedDraftRegistrationParams {
  readonly sourceId: string
  readonly label: string
  readonly isDirty: boolean
  readonly changes: readonly UnsavedDraftChangeItem[]
}

interface IndexedSchemaFieldMeta {
  readonly label: string
  readonly sectionTitle: string
  readonly groupId: string
  readonly isAdvanced: boolean
  readonly isSecret: boolean
  readonly defaultValue: unknown
  readonly primaryType: string | undefined
  readonly widget: ResolvedFieldSpec['widget']
}

const STRING_LIKE_WIDGETS: ReadonlySet<ResolvedFieldSpec['widget']> = new Set([
  'input',
  'textarea',
  'code',
  'color',
  'path',
  'combobox',
  'secret',
])

const ARRAY_LIKE_WIDGETS: ReadonlySet<ResolvedFieldSpec['widget']> = new Set([
  'tags',
  'multi-select',
  'object-list',
])

interface MaskedSecretDescriptor extends Readonly<Record<string, unknown>> {
  readonly masked: true
  readonly source: string
  readonly ref?: unknown
}

function hasWrappedRefSyntax(value: unknown, prefix: string): boolean {
  return typeof value === 'string' && value.startsWith(prefix) && value.endsWith(REF_SUFFIX)
}

function isMaskedSecretDescriptor(value: unknown): value is MaskedSecretDescriptor {
  return (
    isPlainRecord(value) &&
    value.masked === true &&
    typeof value.source === 'string' &&
    MASKED_SECRET_SOURCES.has(value.source)
  )
}

function isOpaqueSecretValue(value: unknown): boolean {
  return (
    hasWrappedRefSyntax(value, SECRET_REF_PREFIX) ||
    hasWrappedRefSyntax(value, ENV_REF_PREFIX) ||
    isMaskedSecretDescriptor(value)
  )
}

/**
 * Normalize masked secret/env descriptors returned by the server to their reference token strings
 * so client-side drafts and server-projected configs compare semantically equal.
 */
function canonicalizeComparableValue(value: unknown): unknown {
  if (isMaskedSecretDescriptor(value)) {
    const refPrefix = MASKED_SOURCE_TO_REF_PREFIX[value.source]
    if (refPrefix !== undefined && typeof value.ref === 'string' && value.ref.length > 0) {
      return `${refPrefix}${value.ref}${REF_SUFFIX}`
    }
    return value
  }
  if (Array.isArray(value)) return value.map(canonicalizeComparableValue)
  if (isPlainRecord(value)) {
    const normalized: Record<string, unknown> = {}
    for (const [key, entryValue] of Object.entries(value)) {
      if (entryValue !== undefined) {
        normalized[key] = canonicalizeComparableValue(entryValue)
      }
    }
    return normalized
  }
  return value
}

function truncateSummaryText(text: string): string {
  if (text.length <= MAX_SUMMARY_VALUE_CHARS) return text
  return `${text.slice(0, MAX_SUMMARY_VALUE_CHARS - 1)}${TRUNCATION_ELLIPSIS}`
}

function formatPrimitiveSummary(value: unknown): string {
  if (typeof value === 'boolean') return value ? BOOLEAN_ON_LABEL : BOOLEAN_OFF_LABEL
  if (value === null) return NULL_VALUE_LABEL
  if (typeof value === 'string') {
    return truncateSummaryText(value.length === 0 ? EMPTY_STRING_LABEL : value)
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (isPlainRecord(value)) return OBJECT_VALUE_LABEL
  return truncateSummaryText(String(value))
}

function formatChangeSummary(prev: unknown, next: unknown, isSecretField: boolean): string {
  if (isSecretField || isOpaqueSecretValue(prev) || isOpaqueSecretValue(next)) {
    return SECRET_CHANGE_SUMMARY
  }
  if (Array.isArray(next)) {
    return `共 ${String(next.length)} 项（已修改）`
  }
  if (next === undefined) {
    return RESTORED_DEFAULT_SUMMARY
  }
  if (Array.isArray(prev)) {
    return formatPrimitiveSummary(next)
  }
  if (prev === undefined) {
    return `新增: ${formatPrimitiveSummary(next)}`
  }
  return truncateSummaryText(`${formatPrimitiveSummary(prev)} → ${formatPrimitiveSummary(next)}`)
}

/**
 * Compare two JSON-compatible values deeply while ignoring object key insertion order and
 * explicit `undefined` object properties.
 *
 * @param left - First JSON-compatible value.
 * @param right - Second JSON-compatible value.
 * @returns `true` when both values represent the same JSON structure.
 */
export function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => areJsonValuesEqual(item, right[index]))
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false

  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined)
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined)
  if (leftKeys.length !== rightKeys.length) return false

  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !areJsonValuesEqual(left[key], right[key])) return false
  }
  return true
}

function isEmptyArrayValue(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0
}

function isStringFieldMeta(meta: IndexedSchemaFieldMeta): boolean {
  return (
    meta.isSecret || meta.primaryType === SCHEMA_TYPE_STRING || STRING_LIKE_WIDGETS.has(meta.widget)
  )
}

function isArrayFieldMeta(meta: IndexedSchemaFieldMeta): boolean {
  return meta.primaryType === SCHEMA_TYPE_ARRAY || ARRAY_LIKE_WIDGETS.has(meta.widget)
}

function isEmptyOptionalScalarEquivalent(
  rawPrev: unknown,
  rawNext: unknown,
  meta: IndexedSchemaFieldMeta | undefined,
): boolean {
  if (!meta) return false
  const hasOneUndefined = (rawPrev === undefined) !== (rawNext === undefined)
  if (!hasOneUndefined) return false
  const definedValue = rawPrev === undefined ? rawNext : rawPrev
  if (isStringFieldMeta(meta) && meta.defaultValue === undefined && definedValue === '') {
    return true
  }
  if (
    isArrayFieldMeta(meta) &&
    isEmptyArrayValue(definedValue) &&
    (meta.defaultValue === undefined || isEmptyArrayValue(meta.defaultValue))
  ) {
    return true
  }
  return false
}

function resolveEffectiveLeafValue(
  rawValue: unknown,
  meta: IndexedSchemaFieldMeta | undefined,
): unknown {
  return rawValue === undefined ? meta?.defaultValue : rawValue
}

function resolveEffectiveRecordSide(
  rawValue: unknown,
  meta: IndexedSchemaFieldMeta | undefined,
): Readonly<Record<string, unknown>> {
  if (isPlainRecord(rawValue)) return rawValue
  return isPlainRecord(meta?.defaultValue) ? meta.defaultValue : {}
}

function indexFieldTree(params: {
  readonly index: Map<string, IndexedSchemaFieldMeta>
  readonly fields: readonly ResolvedFieldSpec[]
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly sectionTitle: string
  readonly groupId: string
  readonly isParentAdvanced: boolean
}): void {
  const { index, fields, projectedSchema, sectionTitle, groupId, isParentAdvanced } = params
  for (const field of fields) {
    const isFieldAdvanced = isParentAdvanced || field.isAdvanced
    index.set(field.dottedPath, {
      label: field.label,
      sectionTitle,
      groupId,
      isAdvanced: isFieldAdvanced,
      isSecret: field.isSecret,
      defaultValue: field.effectiveSchema.default,
      primaryType: resolvePrimarySchemaType(field.effectiveSchema),
      widget: field.widget,
    })
    if (field.widget === WIDGET_OBJECT && field.effectiveSchema.properties !== undefined) {
      const childFields = resolveObjectFields(field.effectiveSchema, field.path, projectedSchema)
      indexFieldTree({
        index,
        fields: childFields,
        projectedSchema,
        sectionTitle,
        groupId,
        isParentAdvanced: isFieldAdvanced,
      })
    }
  }
}

function buildSchemaFieldIndex(
  projectedSchema: ControlPlaneProjectedConfigSchema | null | undefined,
): Map<string, IndexedSchemaFieldMeta> {
  const index = new Map<string, IndexedSchemaFieldMeta>()
  if (!projectedSchema) return index
  const sections = buildResolvedGroupSections(projectedSchema)
  for (const section of sections) {
    const isSectionAdvanced = Boolean(section.spec.advanced)
    const flattenedObject = getFlattenedSoleObjectField(section)
    if (flattenedObject !== null) {
      const isParentAdvanced = isSectionAdvanced || flattenedObject.isAdvanced
      const childFields = resolveObjectFields(
        flattenedObject.effectiveSchema,
        flattenedObject.path,
        projectedSchema,
      )
      indexFieldTree({
        index,
        fields: childFields,
        projectedSchema,
        sectionTitle: section.spec.title,
        groupId: section.spec.id,
        isParentAdvanced,
      })
      continue
    }
    indexFieldTree({
      index,
      fields: section.fields,
      projectedSchema,
      sectionTitle: section.spec.title,
      groupId: section.spec.id,
      isParentAdvanced: isSectionAdvanced,
    })
  }
  return index
}

interface CollectDiffContext {
  readonly fieldIndex: ReadonlyMap<string, IndexedSchemaFieldMeta>
  readonly onLocateField?: (target: SchemaFieldLocateTarget) => void
  readonly onLocateJson?: () => void
  readonly output: UnsavedDraftChangeItem[]
}

function buildDiffChangeItem(params: {
  readonly dottedPath: string
  readonly prevValue: unknown
  readonly nextValue: unknown
  readonly context: CollectDiffContext
}): UnsavedDraftChangeItem {
  const { dottedPath, prevValue, nextValue, context } = params
  const meta = context.fieldIndex.get(dottedPath)
  const { onLocateField } = context
  const onLocate =
    meta !== undefined && onLocateField !== undefined
      ? () =>
          onLocateField({
            dottedPath,
            groupId: meta.groupId,
            isAdvanced: meta.isAdvanced,
          })
      : context.onLocateJson

  return {
    id: dottedPath,
    label: meta?.label ?? dottedPath,
    ...(meta !== undefined ? { sectionTitle: meta.sectionTitle } : {}),
    summary: formatChangeSummary(prevValue, nextValue, Boolean(meta?.isSecret)),
    ...(onLocate !== undefined ? { onLocate } : {}),
  }
}

function shouldRecurseRecordDiff(
  rawPrev: unknown,
  rawNext: unknown,
  meta: IndexedSchemaFieldMeta | undefined,
): boolean {
  // Keep secret descriptors opaque rather than diffing internal masked fields individually.
  const isOpaqueSecretLeaf =
    Boolean(meta?.isSecret) ||
    isMaskedSecretDescriptor(rawPrev) ||
    isMaskedSecretDescriptor(rawNext)
  if (isOpaqueSecretLeaf) return false
  const isPrevRecord = isPlainRecord(rawPrev)
  const isNextRecord = isPlainRecord(rawNext)
  return (
    (isPrevRecord && (isNextRecord || rawNext === undefined)) ||
    (isNextRecord && rawPrev === undefined)
  )
}

function collectRecordDiffItems(
  prefix: string,
  baseline: Readonly<Record<string, unknown>>,
  draft: Readonly<Record<string, unknown>>,
  context: CollectDiffContext,
): void {
  const keys = new Set([...Object.keys(baseline), ...Object.keys(draft)])

  for (const key of keys) {
    const dottedPath = prefix.length > 0 ? `${prefix}.${key}` : key
    const rawPrev = baseline[key]
    const rawNext = draft[key]
    if (rawPrev === rawNext) continue

    const meta = context.fieldIndex.get(dottedPath)
    if (shouldRecurseRecordDiff(rawPrev, rawNext, meta)) {
      collectRecordDiffItems(
        dottedPath,
        resolveEffectiveRecordSide(rawPrev, meta),
        resolveEffectiveRecordSide(rawNext, meta),
        context,
      )
      continue
    }

    if (isEmptyOptionalScalarEquivalent(rawPrev, rawNext, meta)) continue

    const effectivePrev = resolveEffectiveLeafValue(rawPrev, meta)
    const effectiveNext = resolveEffectiveLeafValue(rawNext, meta)
    if (
      areJsonValuesEqual(
        canonicalizeComparableValue(effectivePrev),
        canonicalizeComparableValue(effectiveNext),
      )
    ) {
      continue
    }

    context.output.push(
      buildDiffChangeItem({
        dottedPath,
        prevValue: effectivePrev,
        nextValue: rawNext === undefined ? undefined : effectiveNext,
        context,
      }),
    )
  }
}

/**
 * Compute schema-aware human-readable diff items between a baseline configuration and a live
 * draft, preserving field labels, section headings, secret masking, and one-click locate callbacks.
 *
 * Sparse baselines omitting schema defaults, reordered object keys, orphan empty objects, and
 * empty optional string/array clears matching an unset default produce zero diff items.
 *
 * @param params - Baseline record, live draft, optional projected schema, JSON parse error, and locate handlers.
 * @returns Ordered list of {@link UnsavedDraftChangeItem} descriptors.
 */
export function computeSchemaDraftChanges(
  params: ComputeSchemaDraftChangesParams,
): readonly UnsavedDraftChangeItem[] {
  const output: UnsavedDraftChangeItem[] = []
  if (params.jsonParseError != null && params.jsonParseError.length > 0) {
    output.push({
      id: JSON_ERROR_ITEM_ID,
      label: JSON_ERROR_LABEL,
      summary: JSON_ERROR_SUMMARY,
      ...(params.onLocateJson !== undefined ? { onLocate: params.onLocateJson } : {}),
    })
  }
  collectRecordDiffItems('', params.baseline, params.draft, {
    fieldIndex: buildSchemaFieldIndex(params.projectedSchema),
    onLocateField: params.onLocateField,
    onLocateJson: params.onLocateJson,
    output,
  })
  return output
}

/**
 * Return `true` when two plugin config objects are semantically equivalent under the optional
 * projected schema (ignoring key insertion order, sparse defaults, and empty optional clears).
 *
 * @param params - Baseline config, draft config, and optional projected schema.
 * @returns Whether `baseline` and `draft` have zero semantic differences.
 */
export function arePluginConfigsSemanticallyEqual(params: {
  readonly baseline: Readonly<Record<string, unknown>>
  readonly draft: Readonly<Record<string, unknown>>
  readonly projectedSchema?: ControlPlaneProjectedConfigSchema | null
}): boolean {
  return computeSchemaDraftChanges(params).length === 0
}

function buildChangesSignature(changes: readonly UnsavedDraftChangeItem[]): string {
  return JSON.stringify(
    changes.map((item) => [item.id, item.label, item.sectionTitle ?? '', item.summary ?? '']),
  )
}

function wrapChangesWithStableLocators(
  changes: readonly UnsavedDraftChangeItem[],
  locateHandlersRef: { readonly current: ReadonlyMap<string, () => void> },
): readonly UnsavedDraftChangeItem[] {
  return changes.map((item) => ({
    id: item.id,
    label: item.label,
    ...(item.sectionTitle !== undefined ? { sectionTitle: item.sectionTitle } : {}),
    ...(item.summary !== undefined ? { summary: item.summary } : {}),
    ...(locateHandlersRef.current.has(item.id)
      ? {
          onLocate: () => {
            locateHandlersRef.current.get(item.id)?.()
          },
        }
      : {}),
  }))
}

/**
 * Safely synchronize a component's unsaved-draft metadata and `onLocate` jump handlers into
 * the keyed Zustand `unsavedDrafts` registry without triggering infinite re-render loops.
 *
 * Locate callbacks are stored inside a ref map so every click invokes the latest closure while
 * store updates fire strictly when `isDirty`, `sourceId`, `label`, or the serialized diff
 * signature changes. Unmounting cleans up solely the owned `sourceId`.
 *
 * @param params - Unique `sourceId`, display label, dirty flag, and diff items.
 */
export function useUnsavedDraftRegistration(params: UseUnsavedDraftRegistrationParams): void {
  const { sourceId, label, isDirty, changes } = params
  const locateHandlersRef = useRef<Map<string, () => void>>(new Map())
  const latestChangesRef = useRef<readonly UnsavedDraftChangeItem[]>(changes)

  const nextLocateMap = new Map<string, () => void>()
  for (const item of changes) {
    if (item.onLocate !== undefined) {
      nextLocateMap.set(item.id, item.onLocate)
    }
  }
  locateHandlersRef.current = nextLocateMap
  latestChangesRef.current = changes

  const signature = buildChangesSignature(changes)
  const lastRegisteredKeyRef = useRef<string | null>(null)
  const isRegisteredInStore = useStudioStore((state) => sourceId in state.unsavedDrafts)

  useEffect(() => {
    const store = useStudioStore.getState()
    if (!isDirty) {
      lastRegisteredKeyRef.current = null
      if (isRegisteredInStore) store.removeUnsavedDraft(sourceId)
      return
    }
    const nextKey = `${sourceId}\n${label}\n${signature}`
    if (lastRegisteredKeyRef.current === nextKey && isRegisteredInStore) return
    lastRegisteredKeyRef.current = nextKey
    store.upsertUnsavedDraft({
      sourceId,
      label,
      changes: wrapChangesWithStableLocators(latestChangesRef.current, locateHandlersRef),
    })
  }, [isDirty, isRegisteredInStore, label, signature, sourceId])

  useEffect(
    () => () => {
      lastRegisteredKeyRef.current = null
      useStudioStore.getState().removeUnsavedDraft(sourceId)
    },
    [sourceId],
  )
}

/**
 * Invoke `onDiscard` whenever global unsaved drafts are discarded via
 * `clearAllUnsavedDrafts`, allowing mounted editors that stay alive across same-page
 * transitions to reset local state back to their latest clean baseline.
 *
 * The latest `onDiscard` closure is tracked via a ref so the callback fires strictly when
 * `draftDiscardNonce` increments rather than on unrelated render dependency changes.
 *
 * @param onDiscard - Callback resetting local draft state back to the clean server baseline.
 */
export function useDraftDiscardReset(onDiscard: () => void): void {
  const draftDiscardNonce = useStudioStore((state) => state.draftDiscardNonce)
  const handledDiscardNonceRef = useRef(draftDiscardNonce)
  const latestOnDiscardRef = useRef(onDiscard)
  latestOnDiscardRef.current = onDiscard

  useEffect(() => {
    if (draftDiscardNonce === handledDiscardNonceRef.current) return
    handledDiscardNonceRef.current = draftDiscardNonce
    latestOnDiscardRef.current()
  }, [draftDiscardNonce])
}
