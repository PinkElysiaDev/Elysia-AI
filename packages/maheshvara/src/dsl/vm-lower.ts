/**
 * Bytecode lowerer converting validated {@link CompiledExprNode} trees into flat
 * {@link VmProgram} instructions with peephole leaf-fusion fast paths.
 * Once lowered, no references to the intermediate compile AST are retained.
 */

import { IssueCode, type Limits } from '../core/index.ts'
import type { JsonOutputNode, JsonValue } from '../value/index.ts'
import { type DslExpression, DslOp } from './ast.ts'
import { DslCompiler } from './compiler.ts'
import { valueToOutput } from './ops/helpers.ts'
import {
  type CompiledExprNode,
  type CompilerScope,
  createDslError,
  OMITTED_OUTPUT,
} from './types.ts'
import {
  type VmChooseTable,
  type VmEnumTable,
  type VmEqualLeavesSpec,
  type VmIndexOpSpec,
  type VmInstr,
  type VmLeafBranchSpec,
  type VmLeafOperand,
  VmLoopMode,
  VmOpcode,
  type VmOpDescriptor,
  type VmProgram,
  type VmReadSpec,
  type VmRejectSpec,
  type VmWalkBodySpec,
} from './vm-isa.ts'

const INDEX_POLICY_LAST = 0
const INDEX_POLICY_FIRST = 1
const INDEX_POLICY_REJECT = 2
const NO_TARGET_PC = -1
const JOIN_ARRAY_OP = 'join_array'

const MULTI_OPERAND_OPS: ReadonlySet<string> = new Set([
  DslOp.INTEGER,
  DslOp.EQUAL,
  DslOp.EQUAL_TEXT,
  DslOp.ALL,
  DslOp.ANY,
  DslOp.MERGE,
  DslOp.MERGE_DEEP,
  DslOp.CONCAT,
  DslOp.MERGE_USAGE,
  DslOp.POINTER_JOIN,
])

const BINARY_STREAM_OPS: ReadonlySet<string> = new Set([
  DslOp.TRACK_TEXT,
  DslOp.TRACK_ARRAY,
  DslOp.TRACK_TOOL,
  DslOp.TRACK_POSITION,
  DslOp.PROJECT_RANGE,
  DslOp.RESUME_TEXT,
  DslOp.RESUME_TOOL,
])

/** Options accepted by {@link compileToVmProgram}. */
export interface CompileToVmProgramOptions {
  readonly limits?: Limits
  readonly references?: Readonly<Record<string, JsonValue | DslExpression>>
  readonly isPackageRegions?: boolean
  readonly streamDispositions?: ReadonlySet<string>
  readonly scope?: CompilerScope
}

/** Compile and lower a raw JSON value or parsed AST into an immutable {@link VmProgram}. */
export function compileToVmProgram(
  input: JsonValue | DslExpression,
  path: string,
  options: CompileToVmProgramOptions = {},
): VmProgram {
  const compiler = new DslCompiler({
    limits: options.limits,
    references: options.references,
    isPackageRegions: options.isPackageRegions,
    streamDispositions: options.streamDispositions,
  })
  const ast = compiler.compile(input, path, options.scope)
  return lowerCompiledExprToVmProgram(ast)
}

/** Lower an already-validated {@link CompiledExprNode} into a flat {@link VmProgram}. */
export function lowerCompiledExprToVmProgram(root: CompiledExprNode): VmProgram {
  const builder = new ProgramBuilder(root.path)
  builder.emit(root)
  builder.push(VmOpcode.RETURN, 0, 0, 0)
  return builder.build()
}

class ProgramBuilder {
  private readonly code: VmInstr[] = []
  private readonly consts: JsonOutputNode[] = []
  private readonly texts: string[] = []
  private readonly textMap = new Map<string, number>()
  private readonly reads: VmReadSpec[] = []
  private readonly chooses: VmChooseTable[] = []
  private readonly enums: VmEnumTable[] = []
  private readonly ops: VmOpDescriptor[] = []
  private readonly rejects: VmRejectSpec[] = []
  private readonly walkBodies: VmWalkBodySpec[] = []
  private readonly indexOps: VmIndexOpSpec[] = []
  private readonly equalLeaves: VmEqualLeavesSpec[] = []
  private readonly leafBranches: VmLeafBranchSpec[] = []
  private readonly rootPath: string

  constructor(rootPath: string) {
    this.rootPath = rootPath
  }

  push(op: VmOpcode, a: number, b: number, k: number): number {
    const pc = this.code.length
    this.code.push({ op, a, b, k })
    return pc
  }

  patchK(pc: number, k: number): void {
    const prev = this.requireEntry(this.code, pc, 'instruction')
    this.code[pc] = { op: prev.op, a: prev.a, b: prev.b, k }
  }

  addConst(node: JsonOutputNode): number {
    const index = this.consts.length
    this.consts.push(node)
    return index
  }

  addText(text: string): number {
    const existing = this.textMap.get(text)
    if (existing !== undefined) {
      return existing
    }
    const index = this.texts.length
    this.texts.push(text)
    this.textMap.set(text, index)
    return index
  }

  addRead(node: CompiledExprNode): number {
    const index = this.reads.length
    this.reads.push(buildReadSpec(node))
    return index
  }

  addOp(node: CompiledExprNode, readSpec?: VmReadSpec): number {
    const index = this.ops.length
    this.ops.push({
      op: node.op,
      diagPath: node.path,
      policy: node.policy,
      operation: node.operation,
      literalText: node.literalText,
      trackerName: node.trackerName,
      streamNamespace: node.streamNamespace,
      keys: [...node.keys],
      pointer: [...node.pointer],
      to: node.to,
      isRequired: node.isRequired,
      onConflict: node.onConflict,
      fieldCheck: node.fieldCheck,
      nativeLocation: node.nativeLocation,
      readSpec,
    })
    return index
  }

  emit(node: CompiledExprNode): void {
    if (node.op === DslOp.EQUAL) {
      const equalSpecIndex = this.tryAddEqualLeaves(node.items)
      if (equalSpecIndex !== undefined) {
        this.push(VmOpcode.EQUAL_LEAVES, 0, 0, equalSpecIndex)
        return
      }
    }

    if (this.emitCoreControlOrScope(node)) {
      return
    }
    if (this.emitIndexOrContainer(node)) {
      return
    }
    if (MULTI_OPERAND_OPS.has(node.op)) {
      this.push(VmOpcode.OPERANDS_BEGIN, 0, 0, 0)
      if (node.op === DslOp.POINTER_JOIN) {
        this.emitRequiredChild(node.source, 'source', node.path)
        this.push(VmOpcode.OPERANDS_ADD, 0, 0, 0)
      }
      for (const item of node.items ?? []) {
        this.emit(item)
        this.push(VmOpcode.OPERANDS_ADD, 0, 0, 0)
      }
      this.push(VmOpcode.OPERANDS_END, 0, 0, this.addOp(node))
      return
    }
    if (BINARY_STREAM_OPS.has(node.op)) {
      this.emitRequiredChild(node.source, 'source', node.path)
      this.emitRequiredChild(node.body, 'body', node.path)
      this.push(VmOpcode.BINARY, 0, 0, this.addOp(node))
      return
    }
    if (node.source !== undefined) {
      this.emit(node.source)
      this.push(VmOpcode.UNARY, 0, 0, this.addOp(node))
      return
    }

    throw createDslError(
      IssueCode.INVALID_DEFINITION,
      node.path,
      `cannot lower unsupported operation "${node.op}"`,
    )
  }

  private emitCoreControlOrScope(node: CompiledExprNode): boolean {
    switch (node.op) {
      case DslOp.OMIT:
        this.push(VmOpcode.LOAD_OMIT, 0, 0, 0)
        return true
      case DslOp.LITERAL: {
        const output = node.value === undefined ? OMITTED_OUTPUT : valueToOutput(node.value)
        this.push(VmOpcode.LOAD_CONST, 0, 0, this.addConst(output))
        return true
      }
      case DslOp.READ:
        this.push(VmOpcode.READ, 0, 0, this.addRead(node))
        return true
      case DslOp.INDEX:
        this.push(VmOpcode.ITEM_INDEX, 0, 0, 0)
        return true
      case DslOp.IF:
        this.emitIf(node)
        return true
      case DslOp.CHOOSE:
        this.emitChoose(node)
        return true
      case DslOp.ENUM:
        this.emitEnum(node)
        return true
      case DslOp.LET:
        this.emitRequiredChild(node.source, 'source', node.path)
        this.push(VmOpcode.BIND_ENTER, 0, 0, node.storageSlot)
        this.emitRequiredChild(node.body, 'body', node.path)
        this.push(VmOpcode.BIND_EXIT, 0, 0, node.storageSlot)
        return true
      case DslOp.WITH_INPUT:
        this.emitRequiredChild(node.source, 'source', node.path)
        this.push(VmOpcode.INPUT_ENTER, 0, 0, 0)
        this.emitRequiredChild(node.body, 'body', node.path)
        this.push(VmOpcode.INPUT_EXIT, 0, 0, 0)
        return true
      case DslOp.MAP:
      case DslOp.FLATMAP:
        this.emitLoop(
          node.op === DslOp.MAP ? VmLoopMode.MAP : VmLoopMode.FLATMAP,
          this.requireChild(node.source, 'source', node.path),
          this.requireChild(node.body, 'body', node.path),
        )
        return true
      case DslOp.FILTER:
      case DslOp.GROUP_RUNS:
        this.emitLoop(
          node.op === DslOp.FILTER ? VmLoopMode.FILTER : VmLoopMode.GROUP_RUNS,
          this.requireChild(node.source, 'source', node.path),
          this.requireChild(node.when, 'when', node.path),
        )
        return true
      case DslOp.WALK:
        this.emitWalk(node)
        return true
      case DslOp.VISIT:
        this.emitVisit(node)
        return true
      case DslOp.RECUR:
        this.emitRequiredChild(node.source, 'source', node.path)
        this.push(VmOpcode.RECUR, 0, 0, 0)
        return true
      case DslOp.REJECT: {
        const rejection = node.rejection
        if (rejection === undefined) {
          throw createDslError(
            IssueCode.INVALID_DEFINITION,
            node.path,
            'reject node is missing compiled rejection metadata',
          )
        }
        const index = this.rejects.length
        this.rejects.push({
          diagnostic: rejection.diagnostic,
          reason: rejection.reason,
          hasDynamicSource: node.source !== undefined,
          diagPath: node.path,
        })
        if (node.source !== undefined) {
          this.emit(node.source)
        }
        this.push(VmOpcode.REJECT, 0, 0, index)
        return true
      }
      default:
        return false
    }
  }

  private emitIndexOrContainer(node: CompiledExprNode): boolean {
    switch (node.op) {
      case DslOp.WITH_INDEX: {
        const policyCode =
          node.policy === 'first'
            ? INDEX_POLICY_FIRST
            : node.policy === 'reject'
              ? INDEX_POLICY_REJECT
              : INDEX_POLICY_LAST
        this.push(VmOpcode.INDEX_ENTER, policyCode, 0, node.storageSlot)
        this.emitRequiredChild(node.body, 'body', node.path)
        this.push(VmOpcode.INDEX_EXIT, 0, 0, node.storageSlot)
        return true
      }
      case DslOp.REMEMBER: {
        const index = this.addIndexOp(node, node.isStreamIndex, node.policy)
        this.emitRequiredChild(node.source, 'source', node.path)
        this.emitRequiredChild(node.body, 'body', node.path)
        this.push(VmOpcode.REMEMBER, 0, 0, index)
        return true
      }
      case DslOp.RECALL: {
        const index = this.addIndexOp(node, node.isStreamIndex, node.policy)
        this.emitRequiredChild(node.source, 'source', node.path)
        this.push(VmOpcode.RECALL, 0, 0, index)
        return true
      }
      case DslOp.FORGET: {
        const index = this.addIndexOp(node, false, '')
        this.emitRequiredChild(node.source, 'source', node.path)
        this.push(VmOpcode.FORGET, 0, 0, index)
        return true
      }
      case DslOp.INDEX_SIZE:
        this.push(VmOpcode.INDEX_SIZE, 0, 0, this.addIndexOp(node, node.isStreamIndex, ''))
        return true
      case DslOp.INDEX_VALUES:
        this.push(VmOpcode.INDEX_VALUES, 0, 0, this.addIndexOp(node, true, ''))
        return true
      case DslOp.OBJECT:
        this.push(VmOpcode.OBJECT_BEGIN, 0, 0, 0)
        if (node.fields !== undefined) {
          for (const key of node.fieldKeys) {
            this.emitRequiredChild(node.fields.get(key), `fields/${key}`, node.path)
            this.push(VmOpcode.OBJECT_FIELD, 0, 0, this.addText(key))
          }
        }
        this.push(VmOpcode.OBJECT_END, 0, 0, 0)
        return true
      case DslOp.ARRAY:
        this.push(VmOpcode.ARRAY_BEGIN, 0, 0, 0)
        if (node.items !== undefined) {
          for (const item of node.items) {
            this.emit(item)
            this.push(VmOpcode.ARRAY_ITEM, 0, 0, 0)
          }
        }
        this.push(VmOpcode.ARRAY_END, 0, 0, 0)
        return true
      case DslOp.JOIN:
        if (node.source !== undefined) {
          this.emit(node.source)
          this.push(VmOpcode.UNARY, 0, 0, this.addOp({ ...node, op: JOIN_ARRAY_OP }))
        } else {
          this.push(VmOpcode.OPERANDS_BEGIN, 0, 0, 0)
          for (const item of node.items ?? []) {
            this.emit(item)
            this.push(VmOpcode.OPERANDS_ADD, 0, 0, 0)
          }
          this.push(VmOpcode.OPERANDS_END, 0, 0, this.addOp(node))
        }
        return true
      case DslOp.BUFFER_TEXT:
      case DslOp.BUFFER_ARRAY:
        this.emitRequiredChild(node.source, 'source', node.path)
        if (node.body !== undefined) {
          this.emit(node.body)
          this.push(VmOpcode.BINARY, 0, 0, this.addOp(node))
        } else {
          this.push(VmOpcode.BUFFER_NO_BODY, 0, 0, this.addOp(node))
        }
        return true
      case DslOp.CAPTURE_NATIVE:
      case DslOp.CAPTURE_SOURCE:
      case DslOp.IS_CARRIER: {
        const sourceNode = this.requireChild(node.source, 'source', node.path)
        const readIndex = this.addRead(sourceNode)
        this.emit(sourceNode)
        this.push(VmOpcode.UNARY, 0, 0, this.addOp(node, this.reads[readIndex]))
        return true
      }
      default:
        return false
    }
  }

  private addIndexOp(node: CompiledExprNode, isStreamIndex: boolean, policy: string): number {
    const index = this.indexOps.length
    this.indexOps.push({
      slot: node.storageSlot,
      isStreamIndex,
      policy,
      diagPath: node.path,
    })
    return index
  }

  private tryAddEqualLeaves(items: readonly CompiledExprNode[] | undefined): number | undefined {
    if (items === undefined || items.length !== 2) {
      return undefined
    }
    const [leftNode, rightNode] = items
    if (leftNode === undefined || rightNode === undefined) {
      return undefined
    }
    const leftLeaf = asLeafOperand(leftNode)
    const rightLeaf = asLeafOperand(rightNode)
    if (leftLeaf === undefined || rightLeaf === undefined) {
      return undefined
    }
    const specIndex = this.equalLeaves.length
    this.equalLeaves.push({ left: leftLeaf, right: rightLeaf, jumpTarget: 0 })
    return specIndex
  }

  private emitIf(node: CompiledExprNode): void {
    const when = this.requireChild(node.when, 'when', node.path)
    const branchPc = this.emitIfConditionBranch(when)

    this.emitRequiredChild(node.thenBranch, 'then', node.path)
    const endJumpPc = this.push(VmOpcode.JUMP, 0, 0, 0)
    const elsePc = this.code.length
    this.patchBranchTarget(branchPc, elsePc)
    if (node.otherwise !== undefined) {
      this.emit(node.otherwise)
    } else {
      this.push(VmOpcode.LOAD_OMIT, 0, 0, 0)
    }
    this.patchK(endJumpPc, this.code.length)
  }

  private emitIfConditionBranch(when: CompiledExprNode): number {
    if (
      (when.op === DslOp.EXISTS || when.op === DslOp.PRESENT) &&
      when.source !== undefined &&
      when.source.op === DslOp.READ
    ) {
      const readIndex = this.addRead(when.source)
      const readSpec = this.requireEntry(this.reads, readIndex, 'read spec')
      const specIndex = this.leafBranches.length
      this.leafBranches.push({ read: readSpec, jumpTarget: 0 })
      const opcode =
        when.op === DslOp.EXISTS ? VmOpcode.LEAF_EXISTS_BRANCH : VmOpcode.LEAF_PRESENT_BRANCH
      return this.push(opcode, 0, 0, specIndex)
    }
    if (when.op === DslOp.EQUAL) {
      const specIndex = this.tryAddEqualLeaves(when.items)
      if (specIndex !== undefined) {
        return this.push(VmOpcode.EQUAL_LEAVES_BRANCH, 0, 0, specIndex)
      }
    }
    if (when.op === DslOp.NOT && when.source !== undefined && when.source.op === DslOp.EQUAL) {
      const specIndex = this.tryAddEqualLeaves(when.source.items)
      if (specIndex !== undefined) {
        return this.push(VmOpcode.NOT_EQUAL_LEAVES_BRANCH, 0, 0, specIndex)
      }
    }
    this.emit(when)
    return this.push(VmOpcode.JUMP_IF_FALSE, 0, 0, 0)
  }

  private patchBranchTarget(pc: number, target: number): void {
    const instr = this.requireEntry(this.code, pc, 'branch instruction')
    if (instr.op === VmOpcode.JUMP_IF_FALSE) {
      this.patchK(pc, target)
      return
    }
    if (instr.op === VmOpcode.LEAF_EXISTS_BRANCH || instr.op === VmOpcode.LEAF_PRESENT_BRANCH) {
      const prev = this.requireEntry(this.leafBranches, instr.k, 'leaf branch spec')
      this.leafBranches[instr.k] = { read: prev.read, jumpTarget: target }
      return
    }
    const prev = this.requireEntry(this.equalLeaves, instr.k, 'equal leaves spec')
    this.equalLeaves[instr.k] = { left: prev.left, right: prev.right, jumpTarget: target }
  }

  private emitChoose(node: CompiledExprNode): void {
    this.emitRequiredChild(node.source, 'source', node.path)
    const tableIndex = this.chooses.length
    const cases = new Map<string, number>()
    this.chooses.push({ cases, defaultPc: 0, diagPath: node.path })
    this.push(VmOpcode.CHOOSE, 0, 0, tableIndex)
    const endJumps: number[] = []
    if (node.cases !== undefined) {
      for (const [key, branch] of node.cases) {
        cases.set(key, this.code.length)
        this.emit(branch)
        endJumps.push(this.push(VmOpcode.JUMP, 0, 0, 0))
      }
    }
    const defaultPc = this.code.length
    if (node.otherwise !== undefined) {
      this.emit(node.otherwise)
    } else {
      this.push(VmOpcode.LOAD_OMIT, 0, 0, 0)
    }
    const endPc = this.code.length
    this.chooses[tableIndex] = {
      cases,
      defaultPc: node.otherwise !== undefined ? defaultPc : NO_TARGET_PC,
      diagPath: node.path,
    }
    for (const jumpPc of endJumps) {
      this.patchK(jumpPc, endPc)
    }
  }

  private emitEnum(node: CompiledExprNode): void {
    this.emitRequiredChild(node.source, 'source', node.path)
    const values = new Map<string, JsonOutputNode>()
    if (node.values !== undefined) {
      for (const [key, entryValue] of node.values) {
        values.set(key, valueToOutput(entryValue))
      }
    }
    const tableIndex = this.enums.length
    this.enums.push({ values, otherwisePc: NO_TARGET_PC, diagPath: node.path })
    this.push(VmOpcode.ENUM, 0, 0, tableIndex)
    if (node.otherwise !== undefined) {
      const skipJumpPc = this.push(VmOpcode.JUMP, 0, 0, 0)
      const otherwisePc = this.code.length
      this.enums[tableIndex] = { values, otherwisePc, diagPath: node.path }
      this.emit(node.otherwise)
      this.patchK(skipJumpPc, this.code.length)
    }
  }

  private emitLoop(mode: number, source: CompiledExprNode, body: CompiledExprNode): void {
    this.emit(source)
    const beginPc = this.push(VmOpcode.LOOP_BEGIN, mode, 0, 0)
    const bodyStartPc = this.code.length
    this.emit(body)
    this.push(VmOpcode.LOOP_ACCEPT, 0, 0, 0)
    this.push(VmOpcode.LOOP_STEP, 0, 0, bodyStartPc)
    this.patchK(beginPc, this.code.length)
  }

  private emitWalk(node: CompiledExprNode): void {
    this.emitRequiredChild(node.source, 'source', node.path)
    const walkIndex = this.walkBodies.length
    this.walkBodies.push({ bodyStartPc: 0, bodyEndPc: 0, isSingleVisit: false })
    const beginPc = this.push(VmOpcode.LOOP_BEGIN, VmLoopMode.WALK, walkIndex, 0)
    const bodyStartPc = this.code.length
    this.emitRequiredChild(node.body, 'body', node.path)
    const bodyEndPc = this.code.length
    this.walkBodies[walkIndex] = { bodyStartPc, bodyEndPc, isSingleVisit: false }
    this.push(VmOpcode.LOOP_ACCEPT, 0, 0, 0)
    this.push(VmOpcode.LOOP_STEP, 0, 0, bodyStartPc)
    this.patchK(beginPc, this.code.length)
  }

  private emitVisit(node: CompiledExprNode): void {
    this.emitRequiredChild(node.source, 'source', node.path)
    const walkIndex = this.walkBodies.length
    this.walkBodies.push({ bodyStartPc: 0, bodyEndPc: 0, isSingleVisit: true })
    this.push(VmOpcode.VISIT_ENTER, 0, 0, walkIndex)
    const bodyStartPc = this.code.length
    this.emitRequiredChild(node.body, 'body', node.path)
    const bodyEndPc = this.code.length
    this.walkBodies[walkIndex] = { bodyStartPc, bodyEndPc, isSingleVisit: true }
    this.push(VmOpcode.VISIT_EXIT, 0, 0, 0)
  }

  private requireChild(
    child: CompiledExprNode | undefined,
    field: string,
    path: string,
  ): CompiledExprNode {
    if (child === undefined) {
      throw createDslError(
        IssueCode.INVALID_DEFINITION,
        `${path}/${field}`,
        `missing required compiled child "${field}"`,
      )
    }
    return child
  }

  private emitRequiredChild(
    child: CompiledExprNode | undefined,
    field: string,
    path: string,
  ): void {
    this.emit(this.requireChild(child, field, path))
  }

  private requireEntry<T>(list: readonly T[], index: number, label: string): T {
    const entry = list[index]
    if (entry === undefined) {
      throw createDslError(
        IssueCode.INVALID_DEFINITION,
        this.rootPath,
        `missing lowered ${label} at index ${index}`,
      )
    }
    return entry
  }

  build(): VmProgram {
    return {
      code: this.code,
      consts: this.consts,
      texts: this.texts,
      reads: this.reads,
      chooses: this.chooses,
      enums: this.enums,
      ops: this.ops,
      rejects: this.rejects,
      walkBodies: this.walkBodies,
      indexOps: this.indexOps,
      equalLeaves: this.equalLeaves,
      leafBranches: this.leafBranches,
      entryPc: 0,
      rootPath: this.rootPath,
    }
  }
}

function buildReadSpec(node: CompiledExprNode): VmReadSpec {
  return {
    from: node.from,
    rawPath: node.from === 'runtime' ? node.rawPath : '',
    pointer: [...node.pointer],
    storageSlot: node.storageSlot,
    isRequired: node.isRequired,
    diagPath: node.path,
  }
}

function asLeafOperand(node: CompiledExprNode): VmLeafOperand | undefined {
  if (node.op === DslOp.READ) {
    return { kind: 'read', read: buildReadSpec(node) }
  }
  if (node.op === DslOp.LITERAL) {
    return {
      kind: 'const',
      value: node.value === undefined ? OMITTED_OUTPUT : valueToOutput(node.value),
    }
  }
  return undefined
}
