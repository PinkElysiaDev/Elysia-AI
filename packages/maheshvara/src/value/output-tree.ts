/**
 * Immutable deferred JSON construction tree matching Go's `JSONOutput`.
 * Automatically omits absent object fields and absent array items, and preserves
 * direct root leaf raw spellings unless `isEmbeddedRoot` is explicitly enabled.
 */

import { compactJsonValue, compareUtf8Bytes, encodeGoCanonicalString } from './canonical-json.ts'
import { ABSENT_VALUE_OMISSION_ERROR, isAbsentValue, type JsonValue } from './raw-value.ts'

const NODE_KIND_LEAF = 'leaf'
const NODE_KIND_OBJECT = 'object'
const NODE_KIND_ARRAY = 'array'

/** Leaf node wrapping an immutable {@link JsonValue}. */
export interface JsonOutputLeafNode {
  readonly kind: typeof NODE_KIND_LEAF
  readonly value: JsonValue
  readonly isEmbeddedRoot: boolean
}

/** Single field entry in a {@link JsonOutputObjectNode}. */
export interface JsonOutputObjectField {
  readonly key: string
  readonly value: JsonOutputNode
}

/** Object container node holding snapshot fields sorted by UTF-8 byte order. */
export interface JsonOutputObjectNode {
  readonly kind: typeof NODE_KIND_OBJECT
  readonly fields: readonly JsonOutputObjectField[]
}

/** Array container node holding ordered non-absent items. */
export interface JsonOutputArrayNode {
  readonly kind: typeof NODE_KIND_ARRAY
  readonly items: readonly JsonOutputNode[]
}

/** Discriminated immutable JSON construction plan. */
export type JsonOutputNode = JsonOutputLeafNode | JsonOutputObjectNode | JsonOutputArrayNode

/** Report whether `node` represents an absent output value to be omitted by containers. */
export function isAbsentOutputNode(node: JsonOutputNode): boolean {
  return node.kind === NODE_KIND_LEAF && isAbsentValue(node.value)
}

/**
 * Create a leaf {@link JsonOutputNode}. Direct root leaves preserve their exact wire
 * spelling unless `isEmbeddedRoot` is `true`, in which case compaction/escaping applies.
 */
export function createJsonLeaf(value: JsonValue, isEmbeddedRoot = false): JsonOutputLeafNode {
  return Object.freeze({ kind: NODE_KIND_LEAF, value, isEmbeddedRoot })
}

/**
 * Create an immutable object {@link JsonOutputNode}, automatically omitting absent
 * fields and sorting remaining keys lexicographically by UTF-8 byte order.
 */
export function createJsonObjectOutput(
  fields: Readonly<Record<string, JsonOutputNode>> | readonly JsonOutputObjectField[],
): JsonOutputObjectNode {
  const folded = new Map<string, JsonOutputNode>()
  if (Array.isArray(fields)) {
    for (const entry of fields) {
      if (isAbsentOutputNode(entry.value)) {
        folded.delete(entry.key)
      } else {
        folded.set(entry.key, entry.value)
      }
    }
  } else {
    for (const [key, value] of Object.entries(fields)) {
      if (!isAbsentOutputNode(value)) {
        folded.set(key, value)
      }
    }
  }

  const snapshot: JsonOutputObjectField[] = [...folded.entries()]
    .sort(([leftKey], [rightKey]) => compareUtf8Bytes(leftKey, rightKey))
    .map(([key, value]) => Object.freeze({ key, value }))
  return Object.freeze({ kind: NODE_KIND_OBJECT, fields: Object.freeze(snapshot) })
}

/**
 * Create an immutable array {@link JsonOutputNode}, automatically omitting absent items.
 */
export function createJsonArrayOutput(items: readonly JsonOutputNode[]): JsonOutputArrayNode {
  const snapshot = items.filter((item) => !isAbsentOutputNode(item))
  return Object.freeze({ kind: NODE_KIND_ARRAY, items: Object.freeze(snapshot) })
}

/**
 * Materialize a {@link JsonOutputNode} into a single immutable {@link JsonValue}.
 * A direct root leaf retains its exact raw spelling unless `isEmbeddedRoot` is `true`;
 * nested leaves and containers undergo Go-canonical compaction and escaping.
 */
export function renderJsonOutput(node: JsonOutputNode): JsonValue {
  if (node.kind === NODE_KIND_LEAF) {
    if (isAbsentValue(node.value)) {
      throw new Error(ABSENT_VALUE_OMISSION_ERROR)
    }
    return node.isEmbeddedRoot ? Object.freeze({ raw: compactJsonValue(node.value) }) : node.value
  }
  return Object.freeze({ raw: renderNodeEmbedded(node) })
}

function renderNodeEmbedded(node: JsonOutputNode): string {
  switch (node.kind) {
    case NODE_KIND_LEAF:
      return compactJsonValue(node.value)
    case NODE_KIND_OBJECT: {
      const parts: string[] = []
      for (const field of node.fields) {
        if (!isAbsentOutputNode(field.value)) {
          parts.push(`${encodeGoCanonicalString(field.key)}:${renderNodeEmbedded(field.value)}`)
        }
      }
      return `{${parts.join(',')}}`
    }
    case NODE_KIND_ARRAY: {
      const parts: string[] = []
      for (const item of node.items) {
        if (!isAbsentOutputNode(item)) {
          parts.push(renderNodeEmbedded(item))
        }
      }
      return `[${parts.join(',')}]`
    }
  }
}
