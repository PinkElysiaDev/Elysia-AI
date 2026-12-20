/**
 * Execution engine for all 7 `CoreControls` content layout operations matching
 * Go `core_control_layout.go`, `core_control_group.go`, `core_control_text.go`,
 * `core_control_unfold.go`, and `core_control_wrap.go`.
 *
 * Every mutation clears `native` on the mutated container and root document.
 */

import {
  type CoreNode,
  encodeCoreNodeToValue,
  IssueCode,
  type Limits,
  NodeKind,
  type ResponseMetadata,
} from '../core/index.ts'
import type { DslExpression } from '../dsl/index.ts'
import { measureUtf16Length } from '../spec/index.ts'
import {
  areValuesSemanticallyEqual,
  decodeBooleanValue,
  decodeInt64Value,
  decodeStringValue,
  encodeBooleanValue,
  encodeIntegerValue,
  encodeStringValue,
  isAbsentValue,
  isStringValue,
  type JsonValue,
} from '../value/index.ts'
import {
  ContentLayoutOperation,
  createConversionError,
  encodeResponseMetadataToValue,
  type ProtocolContentLayout,
  type ProtocolTextLayout,
} from './types.ts'

const CONTENT_ROOT_PATH = '/content'
const CONTENT_CHILDREN_PATH = '/content/*/children'
const MIN_MERGE_CHILDREN_COUNT = 2
const MAX_MEASURED_LENGTH_MULTIPLIER = 2
const NOT_FOUND_INDEX = -1

/** Evaluation hooks injected by `core-controls.ts` so layouts stay decoupled. */
export interface LayoutEvalHooks {
  readonly limits: Limits
  readonly rootValue: JsonValue
  evaluateBoolean(
    expr: unknown,
    input: JsonValue,
    root: JsonValue,
    bindings: Readonly<Record<string, JsonValue>>,
  ): boolean
  evaluateValue(
    expr: unknown,
    input: JsonValue,
    root: JsonValue,
    bindings: Readonly<Record<string, JsonValue>>,
  ): JsonValue | undefined
  runSteps(
    node: CoreNode,
    bindings: Readonly<Record<string, JsonValue>>,
    path: string,
  ): { readonly hasChanges: boolean }
}

/** Result returned by applying a single content layout operation. */
export interface LayoutResult {
  readonly content: CoreNode[]
  readonly hasChanges: boolean
}

const PLAIN_TEXT_KINDS: ReadonlySet<string> = new Set([
  NodeKind.TEXT,
  NodeKind.REFUSAL,
  NodeKind.REASONING,
])

/** Report whether `node` has no non-child semantic fields or attachments. */
export function isPlainContentContainer(node: CoreNode): boolean {
  return (
    isAbsentOrUndefined(node.id) &&
    isAbsentOrUndefined(node.callId) &&
    isAbsentOrUndefined(node.name) &&
    isAbsentOrUndefined(node.status) &&
    isAbsentOrUndefined(node.payload) &&
    node.input === undefined &&
    !node.reasoningForm &&
    node.reasoningContent === undefined &&
    isEmptyArray(node.metadata) &&
    isEmptyArray(node.cache) &&
    isEmptyArray(node.resources) &&
    isEmptyObject(node.attributes)
  )
}

/** Report whether `node` is a plain text/refusal/reasoning leaf without extra attachments. */
export function isPlainTextLeaf(node: CoreNode): boolean {
  const withoutPayloadOrMeta: CoreNode = {
    ...node,
    payload: undefined,
    metadata: undefined,
  }
  return (
    isPlainContentContainer(withoutPayloadOrMeta) &&
    isAbsentOrUndefined(node.role) &&
    isEmptyArray(node.children)
  )
}

/** Execute one of the 7 `CoreControls` content layout operations on `content`. */
export function applyContentLayout(
  layout: ProtocolContentLayout,
  content: readonly CoreNode[],
  hooks: LayoutEvalHooks,
): LayoutResult {
  switch (layout.operation) {
    case ContentLayoutOperation.STABLE_PARTITION:
      return applyStablePartition(layout, content, hooks)
    case ContentLayoutOperation.COMBINE_CHILDREN:
      return applyCombineChildren(layout, content, hooks)
    case ContentLayoutOperation.GROUP_RUNS:
      return applyGroupRuns(layout, content, hooks)
    case ContentLayoutOperation.MERGE_TEXT:
      return applyMergeText(layout, content, hooks)
    case ContentLayoutOperation.UNFOLD_CHILDREN:
      return applyRelocateChildren(layout, content, hooks, 'unfold')
    case ContentLayoutOperation.DETACH_CHILDREN:
      return applyRelocateChildren(layout, content, hooks, 'detach')
    case ContentLayoutOperation.WRAP_NODES:
      return applyWrapNodes(layout, content, hooks)
  }
}

function applyStablePartition(
  layout: ProtocolContentLayout,
  content: readonly CoreNode[],
  hooks: LayoutEvalHooks,
): LayoutResult {
  if (layout.path === CONTENT_CHILDREN_PATH) {
    let hasChanges = false
    const nextContent = content.map((node, index) => {
      if (node.kind !== NodeKind.MESSAGE || !node.children || node.children.length === 0) {
        return node
      }
      const childPath = `${CONTENT_ROOT_PATH}/${index}/children`
      const result = partitionNodeSlice(layout, node.children, childPath, hooks)
      if (!result.hasChanges) {
        return node
      }
      hasChanges = true
      return { ...node, children: result.content, native: undefined }
    })
    return { content: hasChanges ? nextContent : [...content], hasChanges }
  }
  return partitionNodeSlice(layout, content, CONTENT_ROOT_PATH, hooks)
}

function partitionNodeSlice(
  layout: ProtocolContentLayout,
  input: readonly CoreNode[],
  basePath: string,
  hooks: LayoutEvalHooks,
): LayoutResult {
  const mutable = input.map((node) => ({ ...node }))
  const isSelectedAtIndex = new Array<boolean>(mutable.length).fill(false)
  let firstUnselected = NOT_FOUND_INDEX
  let selectedCount = 0
  let hasChanges = false

  for (let index = 0; index < mutable.length; index++) {
    const node = mutable[index]
    if (node === undefined) {
      continue
    }
    const location = `${basePath}/${index}`
    const isMoved = index !== selectedCount
    const bindings = buildLayoutBindings(layout, location, isMoved)
    const nodeValue = encodeCoreNodeToValue(node)
    const isSelected = hooks.evaluateBoolean(layout.when, nodeValue, hooks.rootValue, bindings)
    if (!isSelected) {
      if (firstUnselected < 0) {
        firstUnselected = index
      }
      continue
    }
    selectedCount++
    if (layout.steps && layout.steps.length > 0) {
      const stepOutcome = hooks.runSteps(node, bindings, location)
      if (stepOutcome.hasChanges) {
        node.native = undefined
        hasChanges = true
      }
    }
    if (firstUnselected >= 0) {
      isSelectedAtIndex[index] = true
    }
  }

  if (firstUnselected < 0 || selectedCount === 0 || !isSelectedAtIndex.some(Boolean)) {
    return { content: mutable, hasChanges }
  }

  const output: CoreNode[] = mutable.slice(0, firstUnselected)
  for (let index = firstUnselected; index < mutable.length; index++) {
    const node = mutable[index]
    if (isSelectedAtIndex[index] && node !== undefined) {
      output.push(node)
    }
  }
  for (let index = firstUnselected; index < mutable.length; index++) {
    const node = mutable[index]
    if (!isSelectedAtIndex[index] && node !== undefined) {
      output.push(node)
    }
  }
  return { content: output, hasChanges: true }
}

function applyCombineChildren(
  layout: ProtocolContentLayout,
  content: readonly CoreNode[],
  hooks: LayoutEvalHooks,
): LayoutResult {
  const mutable = content.map((node) => ({ ...node }))
  const isRemovedAtIndex = new Array<boolean>(mutable.length).fill(false)
  let firstSelected = NOT_FOUND_INDEX
  let selectedCount = 0
  let combinedChildren: CoreNode[] | undefined
  let hasChanges = false

  for (let index = 0; index < mutable.length; index++) {
    const node = mutable[index]
    if (node === undefined) {
      continue
    }
    const location = `${CONTENT_ROOT_PATH}/${index}`
    const isMoved = index !== selectedCount
    const bindings = buildLayoutBindings(layout, location, isMoved)
    const nodeValue = encodeCoreNodeToValue(node)
    const isSelected = hooks.evaluateBoolean(layout.when, nodeValue, hooks.rootValue, bindings)
    if (!isSelected) {
      continue
    }
    if (!isPlainContentContainer(node)) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        location,
        'combining children requires an explicit representation of container fields',
      )
    }
    if (firstSelected < 0) {
      firstSelected = index
      selectedCount = 1
      continue
    }
    if (index !== firstSelected + selectedCount) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        location,
        'combining children cannot cross an unselected root',
      )
    }
    const anchor = mutable[firstSelected]
    if (
      anchor === undefined ||
      node.kind !== anchor.kind ||
      !areOptionalValuesEqual(node.role, anchor.role)
    ) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        location,
        'combining children requires equal container kind and role',
      )
    }
    if (combinedChildren === undefined) {
      combinedChildren = [...(anchor.children ?? [])]
    }
    isRemovedAtIndex[index] = true
    combinedChildren.push(...(node.children ?? []))
    selectedCount++

    if (layout.steps && layout.steps.length > 0) {
      const stepOutcome = hooks.runSteps(node, bindings, location)
      if (stepOutcome.hasChanges) {
        node.native = undefined
        hasChanges = true
      }
    }
  }

  if (combinedChildren === undefined || firstSelected < 0) {
    return { content: mutable, hasChanges }
  }
  const anchor = mutable[firstSelected]
  if (anchor !== undefined) {
    mutable[firstSelected] = { ...anchor, children: combinedChildren, native: undefined }
  }
  const output = mutable.filter((_, index) => !isRemovedAtIndex[index])
  return { content: output, hasChanges: true }
}

function flushGroupedRun(
  mutable: readonly CoreNode[],
  runStart: number,
  end: number,
  roleValue: JsonValue,
  layout: ProtocolContentLayout,
  hooks: LayoutEvalHooks,
  output: CoreNode[] | undefined,
): CoreNode[] | undefined {
  if (runStart < 0) {
    return output
  }
  const first = mutable[runStart]
  if (end === runStart + 1 && first !== undefined && first.kind === NodeKind.MESSAGE) {
    if (output !== undefined) {
      output.push(first)
    }
    return output
  }
  const nextOutput = output ?? mutable.slice(0, runStart)
  const children: CoreNode[] = []
  for (let index = runStart; index < end; index++) {
    const node = mutable[index]
    if (node === undefined) {
      continue
    }
    const nodePath = `${CONTENT_ROOT_PATH}/${index}`
    if (
      node.kind === NodeKind.MESSAGE &&
      (!areOptionalValuesEqual(node.role, roleValue) || !isPlainContentContainer(node))
    ) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        nodePath,
        'grouping requires a plain container with the declared role',
      )
    }
    if (layout.steps && layout.steps.length > 0) {
      hooks.runSteps(node, buildLayoutBindings(layout, nodePath, true), nodePath)
    }
    if (node.kind === NodeKind.MESSAGE) {
      children.push(...(node.children ?? []))
    } else {
      children.push(node)
    }
  }
  nextOutput.push({ kind: NodeKind.MESSAGE, role: roleValue, children })
  return nextOutput
}

function applyGroupRuns(
  layout: ProtocolContentLayout,
  content: readonly CoreNode[],
  hooks: LayoutEvalHooks,
): LayoutResult {
  if (!layout.role) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/layout/role',
      'grouping nodes requires a container role',
    )
  }
  const roleValue = encodeStringValue(layout.role)
  const mutable = content.map((node) => ({ ...node }))
  let output: CoreNode[] | undefined
  let runStart = NOT_FOUND_INDEX

  for (let index = 0; index < mutable.length; index++) {
    const node = mutable[index]
    if (node === undefined) {
      continue
    }
    const bindings = buildLayoutBindings(layout, `${CONTENT_ROOT_PATH}/${index}`, false)
    const isSelected = hooks.evaluateBoolean(
      layout.when,
      encodeCoreNodeToValue(node),
      hooks.rootValue,
      bindings,
    )
    if (isSelected) {
      if (runStart < 0) {
        runStart = index
      }
      continue
    }
    output = flushGroupedRun(mutable, runStart, index, roleValue, layout, hooks, output)
    runStart = NOT_FOUND_INDEX
    if (output !== undefined) {
      output.push(node)
    }
  }
  output = flushGroupedRun(mutable, runStart, mutable.length, roleValue, layout, hooks, output)

  if (output === undefined) {
    return { content: mutable, hasChanges: false }
  }
  return { content: output, hasChanges: true }
}

function applyMergeText(
  layout: ProtocolContentLayout,
  content: readonly CoreNode[],
  hooks: LayoutEvalHooks,
): LayoutResult {
  const textLayout = layout.text
  if (!textLayout) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/layout/text',
      'merge_text requires text options',
    )
  }
  let hasChanges = false
  const nextContent = content.map((message, index) => {
    if (
      message.kind !== NodeKind.MESSAGE ||
      !message.children ||
      message.children.length < MIN_MERGE_CHILDREN_COUNT
    ) {
      return message
    }
    const path = `${CONTENT_ROOT_PATH}/${index}`
    if (textLayout.messageWhen !== undefined) {
      const bindings = buildTextBindings(layout, path, 0, 0)
      const isSelected = hooks.evaluateBoolean(
        textLayout.messageWhen,
        encodeCoreNodeToValue(message),
        hooks.rootValue,
        bindings,
      )
      if (!isSelected) {
        return message
      }
    }
    const merged = mergeTextChildren(
      layout,
      textLayout,
      message.children,
      `${path}/children`,
      hooks,
    )
    if (!merged.hasChanges) {
      return message
    }
    hasChanges = true
    return { ...message, children: merged.content, native: undefined }
  })
  return { content: hasChanges ? nextContent : [...content], hasChanges }
}

interface TextPart {
  readonly index: number
  text: string
  length: number
}

function collectMergedTextParts(
  layout: ProtocolContentLayout,
  textLayout: ProtocolTextLayout,
  mutable: readonly CoreNode[],
  path: string,
  hooks: LayoutEvalHooks,
): { readonly firstIndex: number; readonly parts: TextPart[] } | undefined {
  let firstIndex = NOT_FOUND_INDEX
  let parts: TextPart[] | undefined

  for (let index = 0; index < mutable.length; index++) {
    const node = mutable[index]
    if (node === undefined) {
      continue
    }
    const location = `${path}/${index}`
    const isSelected = hooks.evaluateBoolean(
      layout.when,
      encodeCoreNodeToValue(node),
      hooks.rootValue,
      buildTextBindings(layout, location, 0, 0),
    )
    if (!isSelected) {
      continue
    }
    if (firstIndex < 0) {
      firstIndex = index
      continue
    }
    const expectedIndex = firstIndex + Math.max(1, parts?.length ?? 1)
    if (!textLayout.across && index !== expectedIndex) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        location,
        'text merging cannot cross an unselected node',
      )
    }
    if (parts === undefined) {
      parts = [{ index: firstIndex, text: '', length: 0 }]
    }
    parts.push({ index, text: '', length: 0 })
  }

  return parts !== undefined && parts.length > 0 ? { firstIndex, parts } : undefined
}

function validateAndMeasureTextParts(
  layout: ProtocolContentLayout,
  textLayout: ProtocolTextLayout,
  mutable: readonly CoreNode[],
  anchorNode: CoreNode,
  parts: readonly TextPart[],
  path: string,
  hooks: LayoutEvalHooks,
): void {
  let totalBytes = 0
  for (const part of parts) {
    const node = mutable[part.index]
    const nodePath = `${path}/${part.index}`
    if (
      node === undefined ||
      node.kind !== anchorNode.kind ||
      !PLAIN_TEXT_KINDS.has(node.kind) ||
      !isPlainTextLeaf(node)
    ) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        nodePath,
        'text merging requires equally typed plain text leaves',
      )
    }
    const rawPayload = node.payload
    if (!rawPayload || !isStringValue(rawPayload)) {
      throw createConversionError(
        IssueCode.INVALID_INPUT,
        nodePath,
        'text merging requires string payload values',
      )
    }
    const text = decodeStringValue(rawPayload)
    if (text.length > hooks.limits.bufferBytes - totalBytes) {
      throw createConversionError(
        IssueCode.LIMIT_EXCEEDED,
        nodePath,
        'text layout exceeds buffer byte limit',
      )
    }
    totalBytes += text.length
    part.text = text
    const measured = hooks.evaluateValue(
      textLayout.measure,
      encodeCoreNodeToValue(node),
      hooks.rootValue,
      buildTextBindings(layout, nodePath, 0, 0),
    )
    const parsedLength =
      measured !== undefined ? Number(decodeInt64Value(measured)) : measureUtf16Length(text)
    if (
      !Number.isInteger(parsedLength) ||
      parsedLength < 0 ||
      parsedLength > text.length * MAX_MEASURED_LENGTH_MULTIPLIER
    ) {
      throw createConversionError(
        IssueCode.INVALID_INPUT,
        nodePath,
        'text measurement must be a bounded nonnegative length',
      )
    }
    part.length = parsedLength
  }
}

function projectTextMetadataEntry(
  metadataEntry: ResponseMetadata,
  textLayout: ProtocolTextLayout,
  partBindings: Readonly<Record<string, JsonValue>>,
  hooks: LayoutEvalHooks,
): ResponseMetadata {
  const program = textLayout.metadata?.[metadataEntry.name]
  if (!program) {
    throw createConversionError(
      IssueCode.UNSUPPORTED_CAPABILITY,
      metadataEntry.path,
      'text metadata has no declared aggregation',
    )
  }
  const metadataInput = encodeResponseMetadataToValue(metadataEntry)
  const projectedValue = hooks.evaluateValue(
    program.value,
    metadataInput,
    hooks.rootValue,
    partBindings,
  )
  if (!projectedValue || isAbsentValue(projectedValue)) {
    throw createConversionError(
      IssueCode.UNSUPPORTED_CAPABILITY,
      metadataEntry.path,
      'text aggregation cannot silently omit metadata',
    )
  }
  let projectedReferences = metadataEntry.references
  if (program.references !== undefined) {
    projectedReferences = hooks.evaluateValue(
      program.references,
      metadataInput,
      hooks.rootValue,
      partBindings,
    )
    if (
      metadataEntry.references !== undefined &&
      (!projectedReferences || isAbsentValue(projectedReferences))
    ) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        metadataEntry.path,
        'text aggregation cannot silently omit references',
      )
    }
  } else if (metadataEntry.references !== undefined && !isAbsentValue(metadataEntry.references)) {
    throw createConversionError(
      IssueCode.UNSUPPORTED_CAPABILITY,
      metadataEntry.path,
      'text references require an explicit aggregation',
    )
  }
  return {
    ...metadataEntry,
    value: projectedValue,
    references: projectedReferences,
  }
}

function mergeTextChildren(
  layout: ProtocolContentLayout,
  textLayout: ProtocolTextLayout,
  input: readonly CoreNode[],
  path: string,
  hooks: LayoutEvalHooks,
): LayoutResult {
  const mutable = input.map((node) => ({ ...node }))
  const selection = collectMergedTextParts(layout, textLayout, mutable, path, hooks)
  if (selection === undefined) {
    return { content: mutable, hasChanges: false }
  }
  const { firstIndex, parts } = selection
  const firstPart = parts[0]
  const anchorNode = firstPart !== undefined ? mutable[firstPart.index] : undefined
  if (anchorNode === undefined) {
    return { content: mutable, hasChanges: false }
  }

  validateAndMeasureTextParts(layout, textLayout, mutable, anchorNode, parts, path, hooks)

  const mergedMetadata: ResponseMetadata[] = []
  let mergedText = ''
  let offset = 0
  const selectedIndexes = new Set<number>()
  for (const part of parts) {
    selectedIndexes.add(part.index)
    const node = mutable[part.index]
    if (node === undefined) {
      continue
    }
    const nodePath = `${path}/${part.index}`
    const partBindings = buildTextBindings(layout, nodePath, offset, part.length)
    if (layout.steps && layout.steps.length > 0) {
      hooks.runSteps(node, partBindings, nodePath)
    }
    for (const metadataEntry of node.metadata ?? []) {
      mergedMetadata.push(projectTextMetadataEntry(metadataEntry, textLayout, partBindings, hooks))
    }
    mergedText += part.text
    offset += part.length
  }

  const mergedNode: CoreNode = {
    ...anchorNode,
    payload: encodeStringValue(mergedText),
    metadata: mergedMetadata.length > 0 ? mergedMetadata : undefined,
    native: undefined,
  }

  const output: CoreNode[] = mutable.slice(0, firstIndex)
  output.push(mergedNode)
  for (let index = firstIndex + 1; index < mutable.length; index++) {
    const node = mutable[index]
    if (!selectedIndexes.has(index) && node !== undefined) {
      output.push(node)
    }
  }
  return { content: output, hasChanges: true }
}

function applyRelocateChildren(
  layout: ProtocolContentLayout,
  content: readonly CoreNode[],
  hooks: LayoutEvalHooks,
  mode: 'unfold' | 'detach',
): LayoutResult {
  const childWhen = layout.childWhen
  if (childWhen === undefined) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/layout/childWhen',
      'unfolding or detaching children requires a child selector',
    )
  }
  let output: CoreNode[] | undefined
  for (let index = 0; index < content.length; index++) {
    const sourceNode = content[index]
    if (sourceNode === undefined) {
      continue
    }
    const node: CoreNode = { ...sourceNode }
    const selected = selectRelocatedChildren(layout, childWhen, node, index, hooks, mode)
    if (selected.length === 0) {
      if (output !== undefined) {
        output.push(node)
      }
      continue
    }
    if (output === undefined) {
      output = content.slice(0, index).map((item) => ({ ...item }))
    }
    if (mode === 'detach') {
      appendDetachedChildren(output, node, selected)
    } else {
      appendUnfoldedChildren(output, node, selected)
    }
  }
  if (output === undefined) {
    return { content: [...content], hasChanges: false }
  }
  return { content: output, hasChanges: true }
}

function selectRelocatedChildren(
  layout: ProtocolContentLayout,
  childWhen: DslExpression,
  node: CoreNode,
  index: number,
  hooks: LayoutEvalHooks,
  mode: 'unfold' | 'detach',
): number[] {
  const path = `${CONTENT_ROOT_PATH}/${index}`
  const isSelected = hooks.evaluateBoolean(
    layout.when,
    encodeCoreNodeToValue(node),
    hooks.rootValue,
    buildLayoutBindings(layout, path, false),
  )
  if (!isSelected || !node.children || node.children.length === 0) {
    return []
  }
  const selected: number[] = []
  for (let childIndex = 0; childIndex < node.children.length; childIndex++) {
    const child = node.children[childIndex]
    if (child === undefined) {
      continue
    }
    const isChildSelected = hooks.evaluateBoolean(
      childWhen,
      encodeCoreNodeToValue(child),
      hooks.rootValue,
      buildLayoutBindings(layout, path, true),
    )
    if (isChildSelected) {
      selected.push(childIndex)
    }
  }
  if (selected.length === 0) {
    return []
  }
  if (node.kind !== NodeKind.MESSAGE || (mode === 'unfold' && !isPlainContentContainer(node))) {
    throw createConversionError(
      IssueCode.UNSUPPORTED_CAPABILITY,
      path,
      'unfolding requires explicit handling of container semantics',
    )
  }
  if (layout.steps && layout.steps.length > 0) {
    hooks.runSteps(node, buildLayoutBindings(layout, path, true), path)
  }
  return selected
}

function appendUnfoldedChildren(
  output: CoreNode[],
  node: CoreNode,
  selected: readonly number[],
): void {
  const children = node.children ?? []
  let start = 0
  for (const childIndex of selected) {
    if (childIndex > start) {
      output.push({ ...node, children: children.slice(start, childIndex), native: undefined })
    }
    const chosen = children[childIndex]
    if (chosen !== undefined) {
      output.push(chosen)
    }
    start = childIndex + 1
  }
  if (start < children.length) {
    output.push({ ...node, children: children.slice(start), native: undefined })
  }
}

function appendDetachedChildren(
  output: CoreNode[],
  node: CoreNode,
  selected: readonly number[],
): void {
  const children = node.children ?? []
  const selectedSet = new Set(selected)
  const remaining = children.filter((_, childIndex) => !selectedSet.has(childIndex))
  output.push({ ...node, children: remaining, native: undefined })
  for (const childIndex of selected) {
    const chosen = children[childIndex]
    if (chosen !== undefined) {
      output.push(chosen)
    }
  }
}

function applyWrapNodes(
  layout: ProtocolContentLayout,
  content: readonly CoreNode[],
  hooks: LayoutEvalHooks,
): LayoutResult {
  if (!layout.role || !layout.wrapper) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      '/layout',
      'wrap_nodes requires role and wrapper expressions',
    )
  }
  const roleValue = encodeStringValue(layout.role)
  let output: CoreNode[] | undefined

  for (let index = 0; index < content.length; index++) {
    const node = content[index]
    if (node === undefined) {
      continue
    }
    const nodePath = `${CONTENT_ROOT_PATH}/${index}`
    const bindings = buildLayoutBindings(layout, nodePath, false)
    const nodeValue = encodeCoreNodeToValue(node)
    const isSelected = hooks.evaluateBoolean(layout.when, nodeValue, hooks.rootValue, bindings)
    if (!isSelected) {
      if (output !== undefined) {
        output.push(node)
      }
      continue
    }
    if (node.kind === NodeKind.MESSAGE) {
      throw createConversionError(
        IssueCode.UNSUPPORTED_CAPABILITY,
        nodePath,
        'wrapping requires a leaf node',
      )
    }
    const idValue = hooks.evaluateValue(layout.wrapper.id, nodeValue, hooks.rootValue, bindings)
    const statusValue = hooks.evaluateValue(
      layout.wrapper.status,
      nodeValue,
      hooks.rootValue,
      bindings,
    )
    if (
      (idValue !== undefined && !isAbsentValue(idValue) && !isStringValue(idValue)) ||
      (statusValue !== undefined && !isAbsentValue(statusValue) && !isStringValue(statusValue))
    ) {
      throw createConversionError(
        IssueCode.INVALID_INPUT,
        nodePath,
        'wrapper identity and status must be strings',
      )
    }
    if (output === undefined) {
      output = content.slice(0, index)
    }
    const wrapped: CoreNode = {
      kind: NodeKind.MESSAGE,
      role: roleValue,
      id: idValue !== undefined && !isAbsentValue(idValue) ? idValue : undefined,
      status: statusValue !== undefined && !isAbsentValue(statusValue) ? statusValue : undefined,
      children: [node],
    }
    output.push(wrapped)
  }
  if (output === undefined) {
    return { content: [...content], hasChanges: false }
  }
  return { content: output, hasChanges: true }
}

function buildLayoutBindings(
  layout: ProtocolContentLayout,
  path: string,
  isMoved: boolean,
): Record<string, JsonValue> {
  const bindings: Record<string, JsonValue> = {}
  if (layout.pathBinding) {
    bindings[layout.pathBinding] = encodeStringValue(path)
  }
  if (layout.movedBinding) {
    bindings[layout.movedBinding] = encodeBooleanValue(isMoved)
  }
  return bindings
}

function buildTextBindings(
  layout: ProtocolContentLayout,
  path: string,
  offset: number,
  length: number,
): Record<string, JsonValue> {
  const bindings: Record<string, JsonValue> = {}
  if (layout.pathBinding) {
    bindings[layout.pathBinding] = encodeStringValue(path)
  }
  if (layout.text?.offsetBinding) {
    bindings[layout.text.offsetBinding] = encodeIntegerValue(BigInt(offset))
  }
  if (layout.text?.lengthBinding) {
    bindings[layout.text.lengthBinding] = encodeIntegerValue(BigInt(length))
  }
  return bindings
}

function isAbsentOrUndefined(value: JsonValue | undefined): boolean {
  return value === undefined || isAbsentValue(value)
}

function isEmptyArray<T>(items: readonly T[] | undefined): boolean {
  return items === undefined || items.length === 0
}

function isEmptyObject(record: Readonly<Record<string, JsonValue>> | undefined): boolean {
  return record === undefined || Object.keys(record).length === 0
}

function areOptionalValuesEqual(
  left: JsonValue | undefined,
  right: JsonValue | undefined,
): boolean {
  const isLeftAbsent = isAbsentOrUndefined(left)
  const isRightAbsent = isAbsentOrUndefined(right)
  if (isLeftAbsent && isRightAbsent) {
    return true
  }
  if (isLeftAbsent || isRightAbsent || left === undefined || right === undefined) {
    return false
  }
  return areValuesSemanticallyEqual(left, right)
}

/** Decode a boolean JSON value safely for callers needing layout boolean checks. */
export function readControlBoolean(value: JsonValue | undefined, path: string): boolean {
  if (value === undefined || isAbsentValue(value)) {
    return false
  }
  try {
    return decodeBooleanValue(value)
  } catch {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      path,
      'control condition must be a boolean',
    )
  }
}
