import {
  type FilterEvalInput,
  type FilterExplainNode,
  FilterField,
  type FilterNode,
} from './filter-model.ts'

const MAX_LOCAL_REGEX_INPUT_LENGTH = 4096

function readEvalField(evalInput: FilterEvalInput, field: FilterField): unknown {
  if (field === FilterField.USER_LEVEL) return evalInput.principal?.level
  if (field === FilterField.USER_LEVEL_ID) return evalInput.principal?.levelId
  return evalInput[field]
}

function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined
}

function isGlobMatchedLinear(text: string, pattern: string): boolean {
  let textIdx = 0
  let patternIdx = 0
  let starIdx = -1
  let matchIdx = 0

  while (textIdx < text.length) {
    const patternChar = pattern[patternIdx]
    if (patternChar === '?' || patternChar === text[textIdx]) {
      textIdx += 1
      patternIdx += 1
      continue
    }
    if (patternChar === '*') {
      starIdx = patternIdx
      matchIdx = textIdx
      patternIdx += 1
      continue
    }
    if (starIdx === -1) return false
    patternIdx = starIdx + 1
    matchIdx += 1
    textIdx = matchIdx
  }

  while (pattern[patternIdx] === '*') {
    patternIdx += 1
  }
  return patternIdx === pattern.length
}

function buildShortCircuitedNode(node: FilterNode, parentOp: 'and' | 'or'): FilterExplainNode {
  const reason =
    parentOp === 'and' ? '已被前序未命中分支短路跳过 (AND)' : '已被前序命中分支短路跳过 (OR)'
  return 'field' in node
    ? { op: node.op, field: node.field, matched: false, isShortCircuited: true, reason }
    : { op: node.op, matched: false, isShortCircuited: true, reason }
}

function explainLogicalGroup(
  op: 'and' | 'or',
  children: readonly FilterNode[],
  evalInput: FilterEvalInput,
): FilterExplainNode {
  const explainedChildren: FilterExplainNode[] = []
  let isShortCircuited = false
  let isGroupMatched = op === 'and'

  for (const child of children) {
    if (isShortCircuited) {
      explainedChildren.push(buildShortCircuitedNode(child, op))
      continue
    }
    const childExplain = explainFilterAstLocal(child, evalInput)
    explainedChildren.push(childExplain)
    if (op === 'and' && !childExplain.matched) {
      isGroupMatched = false
      isShortCircuited = true
    } else if (op === 'or' && childExplain.matched) {
      isGroupMatched = true
      isShortCircuited = true
    }
  }

  return {
    op,
    matched: isGroupMatched,
    reason:
      op === 'and'
        ? isGroupMatched
          ? '全部子条件均已命中'
          : '存在未命中的子条件'
        : isGroupMatched
          ? '至少一个子条件命中'
          : '所有子条件均未命中',
    children: explainedChildren,
  }
}

function explainMissingField(
  op: FilterNode['op'],
  field: FilterField,
  expected: unknown,
): FilterExplainNode {
  return {
    op,
    field,
    matched: false,
    actualValue: undefined,
    expected,
    reason: `缺失字段 ${field}，严格返回 false（零私聊穿透）`,
  }
}

function explainStringMatchLeaf(
  node: Extract<FilterNode, { op: 'starts_with' | 'contains' | 'glob' | 'regex' }>,
  actualValue: unknown,
): FilterExplainNode {
  const expected = node.op === 'glob' || node.op === 'regex' ? node.pattern : node.value
  if (isNullish(actualValue)) return explainMissingField(node.op, node.field, expected)
  if (typeof actualValue !== 'string') {
    return {
      op: node.op,
      field: node.field,
      matched: false,
      actualValue,
      expected,
      reason: `字段 ${node.field} 类型非字符串`,
    }
  }
  const clipped = actualValue.slice(0, MAX_LOCAL_REGEX_INPUT_LENGTH)
  const isMatched = isStringOperatorMatched(node, clipped)
  return {
    op: node.op,
    field: node.field,
    matched: isMatched,
    actualValue,
    expected,
    reason: isMatched ? `字段 ${node.field} 匹配成功` : `字段 ${node.field} 未匹配期望模式`,
  }
}

function isStringOperatorMatched(
  node: Extract<FilterNode, { op: 'starts_with' | 'contains' | 'glob' | 'regex' }>,
  text: string,
): boolean {
  if (node.op === 'starts_with') {
    const left = node.ignoreCase ? text.toLowerCase() : text
    const right = node.ignoreCase ? node.value.toLowerCase() : node.value
    return left.startsWith(right)
  }
  if (node.op === 'contains') {
    const left = node.ignoreCase ? text.toLowerCase() : text
    const right = node.ignoreCase ? node.value.toLowerCase() : node.value
    return left.includes(right)
  }
  if (node.op === 'glob') {
    const left = node.ignoreCase ? text.toLowerCase() : text
    const right = node.ignoreCase ? node.pattern.toLowerCase() : node.pattern
    return isGlobMatchedLinear(left, right)
  }
  try {
    return new RegExp(node.pattern, node.flags ?? '').test(text)
  } catch {
    return false
  }
}

function explainLeafNode(
  node: Exclude<FilterNode, { op: 'and' | 'or' | 'not' }>,
  evalInput: FilterEvalInput,
): FilterExplainNode {
  const actualValue = readEvalField(evalInput, node.field)
  if (node.op === 'is_null' || node.op === 'not_null') {
    const isMissing = isNullish(actualValue)
    const isMatched = node.op === 'is_null' ? isMissing : !isMissing
    return {
      op: node.op,
      field: node.field,
      matched: isMatched,
      actualValue,
      reason: isMissing ? `字段 ${node.field} 缺失` : `字段 ${node.field} 存在`,
    }
  }
  if (
    node.op === 'starts_with' ||
    node.op === 'contains' ||
    node.op === 'glob' ||
    node.op === 'regex'
  ) {
    return explainStringMatchLeaf(node, actualValue)
  }
  if (node.op === 'in' || node.op === 'nin') {
    if (isNullish(actualValue)) return explainMissingField(node.op, node.field, node.values)
    const isMember = node.values.includes(actualValue as string | number)
    const isMatched = node.op === 'in' ? isMember : !isMember
    return {
      op: node.op,
      field: node.field,
      matched: isMatched,
      actualValue,
      expected: node.values,
      reason: isMatched
        ? `集合判定命中 (${String(actualValue)})`
        : `值 ${String(actualValue)} 未通过集合判定`,
    }
  }
  if (isNullish(actualValue)) return explainMissingField(node.op, node.field, node.value)
  return explainScalarComparison(node, actualValue)
}

function isScalarPredicateMatched(
  node: Extract<FilterNode, { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' }>,
  actualValue: unknown,
): boolean {
  if (node.op === 'eq') return actualValue === node.value
  if (node.op === 'neq') return actualValue !== node.value
  if (typeof actualValue !== 'number') return false
  if (node.op === 'gt') return actualValue > node.value
  if (node.op === 'gte') return actualValue >= node.value
  if (node.op === 'lt') return actualValue < node.value
  return actualValue <= node.value
}

function explainScalarComparison(
  node: Extract<FilterNode, { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' }>,
  actualValue: unknown,
): FilterExplainNode {
  const isMatched = isScalarPredicateMatched(node, actualValue)
  return {
    op: node.op,
    field: node.field,
    matched: isMatched,
    actualValue,
    expected: node.value,
    reason: isMatched
      ? `${node.field} (${String(actualValue)}) 满足 ${node.op} ${String(node.value)}`
      : `${node.field} (${String(actualValue)}) 不满足 ${node.op} ${String(node.value)}`,
  }
}

/**
 * Pure browser-side Filter AST explain evaluator mirroring `424-filter-engine` strict null
 * semantics and short-circuit tracing for offline or fallback Dry-Run previews.
 *
 * @param ast - Validated Filter AST node.
 * @param evalInput - Simulated session/message context.
 * @returns Per-node explain tree with green/red/short-circuited annotations.
 */
export function explainFilterAstLocal(
  ast: FilterNode,
  evalInput: FilterEvalInput,
): FilterExplainNode {
  if (ast.op === 'and' || ast.op === 'or') {
    return explainLogicalGroup(ast.op, ast.children, evalInput)
  }
  if (ast.op === 'not') {
    const childExplain = explainFilterAstLocal(ast.child, evalInput)
    const isMatched = !childExplain.matched
    return {
      op: 'not',
      matched: isMatched,
      reason: isMatched ? '取反命中（子条件未命中）' : '取反未命中（子条件已命中）',
      children: [childExplain],
    }
  }
  return explainLeafNode(ast, evalInput)
}
