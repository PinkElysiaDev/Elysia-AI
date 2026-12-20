/**
 * Register/stack bytecode VM executing lowered {@link VmProgram} instances
 * under strict {@link EvaluationBudget} step, depth, buffer-byte, and state-item
 * enforcement.
 */

import { DEFAULT_LIMITS, IssueCode, type Limits } from '../core/index.ts'
import {
  createJsonArrayOutput,
  isAbsentOutputNode,
  type JsonOutputNode,
  type JsonOutputObjectField,
  type JsonValue,
} from '../value/index.ts'
import { DslOp } from './ast.ts'
import {
  buildObjectOutput,
  executeAssociate,
  executeCheckFields,
  executeConcat,
  executeEntries,
  executeFromEntries,
  executeKeys,
  executeLength,
  executeMerge,
  executeMergeDeep,
  executePointerJoin,
  executeProject,
  executeSort,
} from './ops/containers.ts'
import {
  areOutputsSemanticallyEqual,
  booleanOutput,
  isNullOutputNode,
  outputToValue,
  readOutputArrayItems,
  readOutputAtPointer,
  readOutputBoolean,
  readOutputString,
  safeIntOutput,
  valueToOutput,
} from './ops/helpers.ts'
import {
  executeForget,
  executeIndexSize,
  executeIndexValues,
  executeRecall,
  executeRemember,
} from './ops/indexes.ts'
import {
  buildGroupRunsOutput,
  executeCaptureNative,
  executeCaptureSource,
  executeIsCarrier,
  executeNativeMatches,
  executeReplayNative,
  resolveNativeReadLocation,
} from './ops/iteration.ts'
import {
  executeAll,
  executeAny,
  executeCast,
  executeEqual,
  executeEqualText,
  executeExists,
  executeInteger,
  executeIsInteger,
  executeIsIntegral,
  executeJsonDigest,
  executeNot,
  executePresent,
  executeType,
} from './ops/predicates.ts'
import { executeReject, readRuntimeMetadata, requireReadResult } from './ops/reads.ts'
import { executeCheckLinks, executeCheckUsage, executeMergeUsage } from './ops/semantic.ts'
import {
  executeBufferOp,
  executeProjectRange,
  executeReadDeliveredItem,
  executeRequireDisposition,
  executeResolveItem,
  executeResumeText,
  executeResumeTool,
  executeTrackArray,
  executeTrackPosition,
  executeTrackText,
  executeTrackTool,
} from './ops/stream.ts'
import {
  executeContains,
  executeHasControl,
  executeHasPrefix,
  executeJoin,
  executeJoinArray,
  executeLower,
  executeMatchesCharset,
  executeParseJson,
  executeQuoteString,
  executeSplitDataUri,
  executeStringifyJson,
  executeStripPrefix,
  executeTrimPrefix,
  executeUtf16Length,
} from './ops/strings.ts'
import {
  chargeDepth,
  chargeStep,
  createDslError,
  createEvaluationBudget,
  createStreamTransactionState,
  type DslIndexStore,
  EMPTY_NATIVE_LOCATION,
  type EvaluationBudget,
  type NativeCaptureState,
  type NativeLocation,
  OMITTED_OUTPUT,
  type RuntimeMetadataView,
  type StreamTransactionState,
} from './types.ts'
import {
  type VmInstr,
  type VmLeafOperand,
  VmLoopMode,
  VmOpcode,
  type VmOpDescriptor,
  type VmProgram,
  type VmReadSpec,
} from './vm-isa.ts'

const INDEX_POLICY_FIRST = 1
const INDEX_POLICY_REJECT = 2
const JOIN_ARRAY_OP = 'join_array'
const DEFAULT_REJECT_PATH = '/'

/** Runtime inputs supplied to execute a compiled {@link VmProgram}. */
export interface VmExecutionContext {
  readonly input: JsonValue
  readonly root?: JsonValue
  readonly item?: JsonValue
  readonly index?: number
  readonly context?: JsonValue
  readonly stateSlots?: readonly JsonValue[]
  readonly bindings?: readonly JsonValue[]
  readonly runtime?: RuntimeMetadataView
  readonly nativeCapture?: NativeCaptureState
  readonly streamTransaction?: StreamTransactionState
  readonly streamIndexes?: readonly DslIndexStore[]
  readonly limits?: Limits
  readonly budget?: EvaluationBudget
}

interface ValueSlot {
  readonly location: NativeLocation
  readonly itemLocations?: readonly NativeLocation[]
}

const EMPTY_VALUE_SLOT: ValueSlot = Object.freeze({ location: EMPTY_NATIVE_LOCATION })

interface LoopFrame {
  readonly mode: number
  readonly items: readonly JsonOutputNode[]
  readonly itemLocations: readonly NativeLocation[] | undefined
  readonly sourceLocation: NativeLocation
  readonly results: JsonOutputNode[]
  readonly resultLocations: NativeLocation[]
  readonly predicates: boolean[]
  readonly prevItem: JsonOutputNode
  readonly prevItemLocation: NativeLocation
  readonly prevIndex: number
  readonly walkIndex: number
  index: number
}

interface VisitFrame {
  readonly prevItem: JsonOutputNode
  readonly prevItemLocation: NativeLocation
  readonly prevIndex: number
  readonly walkIndex: number
}

/** Stateful bytecode VM executing lowered DSL 3 programs. */
export class VmRuntime {
  private readonly program: VmProgram
  private readonly budget: EvaluationBudget
  private readonly root: JsonOutputNode
  private readonly contextNode: JsonOutputNode
  private readonly stateSlots: readonly JsonOutputNode[]
  private readonly runtime: RuntimeMetadataView | undefined
  private readonly nativeCapture: NativeCaptureState | undefined
  private readonly streamTx: StreamTransactionState
  private readonly streamIndexes: readonly DslIndexStore[]

  private currentInput: JsonOutputNode
  private currentItem: JsonOutputNode
  private currentIndex: number
  private readonly bindings: JsonOutputNode[] = []
  private readonly bindingUndo: JsonOutputNode[][] = []
  private readonly bindingLocationUndo: NativeLocation[][] = []
  private readonly inputUndo: JsonOutputNode[] = []
  private readonly inputLocationUndo: NativeLocation[] = []
  private readonly indexes: (DslIndexStore | undefined)[] = []
  private readonly indexUndo: (DslIndexStore | undefined)[][] = []
  private readonly values: JsonOutputNode[] = []
  private readonly valueSlots: ValueSlot[] = []
  private readonly objects: JsonOutputObjectField[][] = []
  private readonly arrays: JsonOutputNode[][] = []
  private readonly operands: JsonOutputNode[][] = []
  private readonly loops: LoopFrame[] = []
  private readonly visits: VisitFrame[] = []
  private readonly activeWalks: number[] = []
  private callDepth = 0

  constructor(program: VmProgram, context: VmExecutionContext) {
    this.program = program
    this.budget = context.budget ?? createEvaluationBudget(context.limits ?? DEFAULT_LIMITS)
    this.currentInput = valueToOutput(context.input)
    this.root = context.root !== undefined ? valueToOutput(context.root) : this.currentInput
    this.currentItem = context.item !== undefined ? valueToOutput(context.item) : OMITTED_OUTPUT
    this.currentIndex = context.index ?? 0
    this.contextNode =
      context.context !== undefined ? valueToOutput(context.context) : OMITTED_OUTPUT
    this.stateSlots = (context.stateSlots ?? []).map(valueToOutput)
    this.runtime = context.runtime
    this.nativeCapture = context.nativeCapture
    this.streamTx = context.streamTransaction ?? createStreamTransactionState()
    this.streamIndexes = context.streamIndexes ?? []
    if (context.bindings !== undefined) {
      context.bindings.forEach((bindingValue, slotIndex) => {
        this.bindings[slotIndex] = valueToOutput(bindingValue)
      })
    }
  }

  /** Execute the program from `entryPc` and return the final {@link JsonOutputNode}. */
  run(): JsonOutputNode {
    const startHeight = this.values.length
    this.execRange(this.program.entryPc, this.program.code.length)
    return this.values.length > startHeight ? this.popValue() : OMITTED_OUTPUT
  }

  /** Return the {@link EvaluationBudget} tracking cumulative resource charges. */
  getBudget(): EvaluationBudget {
    return this.budget
  }

  private execRange(startPc: number, endPc: number): void {
    const code = this.program.code
    let pc = startPc
    while (pc < endPc) {
      const instr = this.readTable(code, pc, 'instruction')
      chargeStep(this.budget, this.program.rootPath)
      pc++

      if (instr.op === VmOpcode.RETURN) {
        return
      }
      const nextPc = this.execControlOrBranch(instr, pc)
      if (nextPc !== undefined) {
        pc = nextPc
        continue
      }
      if (this.execScopeOrIndex(instr)) {
        continue
      }
      if (this.execContainerOrOp(instr)) {
        continue
      }
      throw createDslError(
        IssueCode.INVALID_DEFINITION,
        this.program.rootPath,
        `unknown VM opcode ${instr.op}`,
      )
    }
  }

  private execControlOrBranch(instr: VmInstr, pc: number): number | undefined {
    switch (instr.op) {
      case VmOpcode.JUMP:
        return instr.k
      case VmOpcode.JUMP_IF_FALSE: {
        const isConditionTrue = readOutputBoolean(this.popValue(), this.program.rootPath)
        return isConditionTrue ? pc : instr.k
      }
      case VmOpcode.LEAF_EXISTS_BRANCH: {
        const spec = this.readTable(this.program.leafBranches, instr.k, 'leaf branch')
        return isAbsentOutputNode(this.evalRead(spec.read)) ? spec.jumpTarget : pc
      }
      case VmOpcode.LEAF_PRESENT_BRANCH: {
        const spec = this.readTable(this.program.leafBranches, instr.k, 'leaf branch')
        const value = this.evalRead(spec.read)
        return isAbsentOutputNode(value) || isNullOutputNode(value) ? spec.jumpTarget : pc
      }
      case VmOpcode.EQUAL_LEAVES_BRANCH:
      case VmOpcode.NOT_EQUAL_LEAVES_BRANCH: {
        const spec = this.readTable(this.program.equalLeaves, instr.k, 'equal leaves')
        const isEqual = areOutputsSemanticallyEqual(
          this.evalLeafOperand(spec.left),
          this.evalLeafOperand(spec.right),
        )
        const shouldBranch = instr.op === VmOpcode.EQUAL_LEAVES_BRANCH ? !isEqual : isEqual
        return shouldBranch ? spec.jumpTarget : pc
      }
      case VmOpcode.CHOOSE: {
        const table = this.readTable(this.program.chooses, instr.k, 'choose table')
        const key = readOutputString(this.popValue(), table.diagPath)
        const target = table.cases.get(key)
        if (target !== undefined) {
          return target
        }
        if (table.defaultPc >= 0) {
          return table.defaultPc
        }
        throw createDslError(
          IssueCode.INVALID_INPUT,
          table.diagPath,
          `unhandled choose case "${key}"`,
        )
      }
      case VmOpcode.ENUM: {
        const table = this.readTable(this.program.enums, instr.k, 'enum table')
        const key = readOutputString(this.popValue(), table.diagPath)
        const mapped = table.values.get(key)
        if (mapped !== undefined) {
          this.pushValue(mapped)
          return pc
        }
        if (table.otherwisePc >= 0) {
          return table.otherwisePc
        }
        throw createDslError(
          IssueCode.INVALID_INPUT,
          table.diagPath,
          `unmapped enum value "${key}"`,
        )
      }
      case VmOpcode.LOOP_BEGIN:
        return this.execLoopBegin(instr, pc)
      case VmOpcode.LOOP_STEP:
        return this.execLoopStep(instr, pc)
      default:
        return undefined
    }
  }

  private execScopeOrIndex(instr: VmInstr): boolean {
    switch (instr.op) {
      case VmOpcode.LOAD_CONST:
        this.pushValue(this.readTable(this.program.consts, instr.k, 'constant'))
        return true
      case VmOpcode.LOAD_OMIT:
        this.pushValue(OMITTED_OUTPUT)
        return true
      case VmOpcode.READ: {
        const readSpec = this.readTable(this.program.reads, instr.k, 'read spec')
        const value = this.evalRead(readSpec)
        const location =
          this.nativeCapture !== undefined && !isAbsentOutputNode(value)
            ? resolveNativeReadLocation(
                this.nativeCapture,
                readSpec.from,
                readSpec.pointer,
                readSpec.storageSlot,
              )
            : EMPTY_NATIVE_LOCATION
        this.pushValue(value, location)
        return true
      }
      case VmOpcode.EQUAL_LEAVES: {
        const spec = this.readTable(this.program.equalLeaves, instr.k, 'equal leaves')
        this.pushValue(
          booleanOutput(
            areOutputsSemanticallyEqual(
              this.evalLeafOperand(spec.left),
              this.evalLeafOperand(spec.right),
            ),
          ),
        )
        return true
      }
      case VmOpcode.BIND_ENTER: {
        const { value, slot } = this.popValueWithSlot()
        let stack = this.bindingUndo[instr.k]
        if (stack === undefined) {
          stack = []
          this.bindingUndo[instr.k] = stack
        }
        stack.push(this.bindings[instr.k] ?? OMITTED_OUTPUT)
        this.bindings[instr.k] = value
        if (this.nativeCapture !== undefined) {
          let locationStack = this.bindingLocationUndo[instr.k]
          if (locationStack === undefined) {
            locationStack = []
            this.bindingLocationUndo[instr.k] = locationStack
          }
          locationStack.push(this.nativeCapture.bindings[instr.k] ?? EMPTY_NATIVE_LOCATION)
          this.nativeCapture.bindings[instr.k] = slot.location
        }
        return true
      }
      case VmOpcode.BIND_EXIT: {
        const stack = this.bindingUndo[instr.k]
        this.bindings[instr.k] = stack?.pop() ?? OMITTED_OUTPUT
        if (this.nativeCapture !== undefined) {
          const locationStack = this.bindingLocationUndo[instr.k]
          this.nativeCapture.bindings[instr.k] = locationStack?.pop() ?? EMPTY_NATIVE_LOCATION
        }
        return true
      }
      case VmOpcode.INPUT_ENTER: {
        const { value: nextInput, slot } = this.popValueWithSlot()
        this.inputUndo.push(this.currentInput)
        this.currentInput = nextInput
        if (this.nativeCapture !== undefined) {
          this.inputLocationUndo.push(this.nativeCapture.input)
          this.nativeCapture.input = slot.location
        }
        return true
      }
      case VmOpcode.INPUT_EXIT:
        this.currentInput = this.inputUndo.pop() ?? OMITTED_OUTPUT
        if (this.nativeCapture !== undefined) {
          this.nativeCapture.input = this.inputLocationUndo.pop() ?? EMPTY_NATIVE_LOCATION
        }
        return true
      case VmOpcode.INDEX_ENTER: {
        const policy =
          instr.a === INDEX_POLICY_FIRST
            ? 'first'
            : instr.a === INDEX_POLICY_REJECT
              ? 'reject'
              : 'last'
        let stack = this.indexUndo[instr.k]
        if (stack === undefined) {
          stack = []
          this.indexUndo[instr.k] = stack
        }
        stack.push(this.indexes[instr.k])
        this.indexes[instr.k] = { policy, entries: new Map(), bytes: 0 }
        return true
      }
      case VmOpcode.INDEX_EXIT: {
        const removed = this.indexes[instr.k]
        if (removed !== undefined) {
          this.budget.stateItems = Math.max(0, this.budget.stateItems - removed.entries.size)
          this.budget.bufferBytes = Math.max(0, this.budget.bufferBytes - removed.bytes)
        }
        const stack = this.indexUndo[instr.k]
        this.indexes[instr.k] = stack?.pop()
        return true
      }
      case VmOpcode.REMEMBER: {
        const spec = this.readTable(this.program.indexOps, instr.k, 'index op')
        const value = this.popValue()
        const key = this.popValue()
        const store = this.resolveIndexStore(spec.slot, spec.isStreamIndex, spec.diagPath)
        this.pushValue(executeRemember(store, key, value, this.budget, spec.diagPath))
        return true
      }
      case VmOpcode.RECALL: {
        const spec = this.readTable(this.program.indexOps, instr.k, 'index op')
        const key = this.popValue()
        const store = this.resolveIndexStore(spec.slot, spec.isStreamIndex, spec.diagPath)
        this.pushValue(executeRecall(store, key, spec.policy, spec.diagPath))
        return true
      }
      case VmOpcode.FORGET: {
        const spec = this.readTable(this.program.indexOps, instr.k, 'index op')
        const key = this.popValue()
        const store = this.resolveIndexStore(spec.slot, false, spec.diagPath)
        this.pushValue(executeForget(store, key, this.budget, spec.diagPath))
        return true
      }
      case VmOpcode.INDEX_SIZE: {
        const spec = this.readTable(this.program.indexOps, instr.k, 'index op')
        const store = this.resolveIndexStore(spec.slot, spec.isStreamIndex, spec.diagPath)
        this.pushValue(executeIndexSize(store))
        return true
      }
      case VmOpcode.INDEX_VALUES: {
        const spec = this.readTable(this.program.indexOps, instr.k, 'index op')
        const store = this.resolveIndexStore(spec.slot, true, spec.diagPath)
        this.pushValue(executeIndexValues(store))
        return true
      }
      case VmOpcode.ITEM_INDEX:
        this.pushValue(safeIntOutput(this.currentIndex))
        return true
      default:
        return false
    }
  }

  private execContainerOrOp(instr: VmInstr): boolean {
    switch (instr.op) {
      case VmOpcode.OBJECT_BEGIN:
        this.objects.push([])
        return true
      case VmOpcode.OBJECT_FIELD: {
        const value = this.popValue()
        const frame = this.peekFrame(this.objects, 'object frame')
        frame.push({ key: this.readTable(this.program.texts, instr.k, 'field name'), value })
        return true
      }
      case VmOpcode.OBJECT_END:
        this.pushValue(buildObjectOutput(this.popFrame(this.objects, 'object frame')))
        return true
      case VmOpcode.ARRAY_BEGIN:
        this.arrays.push([])
        return true
      case VmOpcode.ARRAY_ITEM: {
        const value = this.popValue()
        if (!isAbsentOutputNode(value)) {
          this.peekFrame(this.arrays, 'array frame').push(value)
        }
        return true
      }
      case VmOpcode.ARRAY_END:
        this.pushValue(createJsonArrayOutput(this.popFrame(this.arrays, 'array frame')))
        return true
      case VmOpcode.OPERANDS_BEGIN:
        this.operands.push([])
        return true
      case VmOpcode.OPERANDS_ADD:
        this.peekFrame(this.operands, 'operand list').push(this.popValue())
        return true
      case VmOpcode.OPERANDS_END: {
        const list = this.popFrame(this.operands, 'operand list')
        const descriptor = this.readTable(this.program.ops, instr.k, 'op descriptor')
        this.pushValue(this.execMultiOp(descriptor, list))
        return true
      }
      case VmOpcode.UNARY: {
        const operand = this.popValue()
        const descriptor = this.readTable(this.program.ops, instr.k, 'op descriptor')
        this.pushValue(this.execUnaryOp(descriptor, operand))
        return true
      }
      case VmOpcode.BINARY: {
        const right = this.popValue()
        const left = this.popValue()
        const descriptor = this.readTable(this.program.ops, instr.k, 'op descriptor')
        this.pushValue(this.execBinaryOp(descriptor, left, right))
        return true
      }
      case VmOpcode.BUFFER_NO_BODY: {
        const keyNode = this.popValue()
        const descriptor = this.readTable(this.program.ops, instr.k, 'op descriptor')
        this.pushValue(
          executeBufferOp(
            this.streamTx,
            descriptor.op === DslOp.BUFFER_TEXT,
            descriptor.trackerName,
            descriptor.operation,
            keyNode,
            undefined,
            this.budget,
            descriptor.diagPath,
          ),
        )
        return true
      }
      case VmOpcode.REJECT: {
        const spec = this.readTable(this.program.rejects, instr.k, 'reject spec')
        const targetPath = spec.hasDynamicSource
          ? readOutputString(this.popValue(), spec.diagPath)
          : (spec.diagnostic.path ?? DEFAULT_REJECT_PATH)
        executeReject(spec.diagnostic, spec.reason, targetPath)
        return true
      }
      case VmOpcode.LOOP_ACCEPT:
        this.execLoopAccept()
        return true
      case VmOpcode.VISIT_ENTER: {
        const { value: item, slot } = this.popValueWithSlot()
        const prevItemLocation = this.nativeCapture?.item ?? EMPTY_NATIVE_LOCATION
        this.visits.push({
          prevItem: this.currentItem,
          prevItemLocation,
          prevIndex: this.currentIndex,
          walkIndex: instr.k,
        })
        this.activeWalks.push(instr.k)
        this.currentItem = item
        this.currentIndex = 0
        if (this.nativeCapture !== undefined) {
          this.nativeCapture.item = slot.location
        }
        return true
      }
      case VmOpcode.VISIT_EXIT: {
        const frame = this.popFrame(this.visits, 'visit frame')
        this.activeWalks.pop()
        this.currentItem = frame.prevItem
        this.currentIndex = frame.prevIndex
        if (this.nativeCapture !== undefined) {
          this.nativeCapture.item = frame.prevItemLocation
        }
        return true
      }
      case VmOpcode.RECUR:
        this.execRecur()
        return true
      default:
        return false
    }
  }

  private execLoopBegin(instr: VmInstr, pc: number): number {
    const { value: sourceValue, slot } = this.popValueWithSlot()
    const items = readOutputArrayItems(sourceValue, this.program.rootPath)
    const [firstItem] = items
    if (firstItem === undefined) {
      this.pushValue(createJsonArrayOutput([]))
      return instr.k
    }
    const prevItemLocation = this.nativeCapture?.item ?? EMPTY_NATIVE_LOCATION
    const frame: LoopFrame = {
      mode: instr.a,
      items,
      itemLocations: slot.itemLocations,
      sourceLocation: slot.location,
      results: [],
      resultLocations: [],
      predicates: [],
      prevItem: this.currentItem,
      prevItemLocation,
      prevIndex: this.currentIndex,
      walkIndex: instr.b,
      index: 0,
    }
    this.loops.push(frame)
    if (frame.mode === VmLoopMode.WALK) {
      this.activeWalks.push(frame.walkIndex)
    }
    this.currentItem = firstItem
    this.currentIndex = 0
    if (this.nativeCapture !== undefined) {
      this.nativeCapture.item = resolveLoopItemLocation(frame, 0)
    }
    return pc
  }

  private execLoopAccept(): void {
    const bodyValue = this.popValue()
    const frame = this.peekFrame(this.loops, 'loop frame')
    switch (frame.mode) {
      case VmLoopMode.MAP:
      case VmLoopMode.WALK:
        if (!isAbsentOutputNode(bodyValue)) {
          frame.results.push(bodyValue)
        }
        return
      case VmLoopMode.FLATMAP: {
        if (isAbsentOutputNode(bodyValue)) {
          return
        }
        const nested = readOutputArrayItems(bodyValue, this.program.rootPath)
        for (const element of nested) {
          if (!isAbsentOutputNode(element)) {
            frame.results.push(element)
          }
        }
        return
      }
      case VmLoopMode.FILTER:
        if (readOutputBoolean(bodyValue, this.program.rootPath)) {
          const item = frame.items[frame.index]
          if (item !== undefined) {
            frame.results.push(item)
            frame.resultLocations.push(resolveLoopItemLocation(frame, frame.index))
          }
        }
        return
      case VmLoopMode.GROUP_RUNS:
        frame.predicates.push(readOutputBoolean(bodyValue, this.program.rootPath))
        return
    }
  }

  private execLoopStep(instr: VmInstr, pc: number): number {
    const frame = this.peekFrame(this.loops, 'loop frame')
    frame.index++
    const nextItem = frame.items[frame.index]
    if (nextItem !== undefined) {
      this.currentItem = nextItem
      this.currentIndex = frame.index
      if (this.nativeCapture !== undefined) {
        this.nativeCapture.item = resolveLoopItemLocation(frame, frame.index)
      }
      return instr.k
    }
    this.loops.pop()
    if (frame.mode === VmLoopMode.WALK) {
      this.activeWalks.pop()
    }
    this.currentItem = frame.prevItem
    this.currentIndex = frame.prevIndex
    if (this.nativeCapture !== undefined) {
      this.nativeCapture.item = frame.prevItemLocation
    }
    const outputSlot: ValueSlot =
      frame.mode === VmLoopMode.FILTER && frame.resultLocations.length > 0
        ? { location: EMPTY_NATIVE_LOCATION, itemLocations: frame.resultLocations }
        : EMPTY_VALUE_SLOT
    this.pushValue(
      frame.mode === VmLoopMode.GROUP_RUNS
        ? buildGroupRunsOutput(frame.items, frame.predicates)
        : createJsonArrayOutput(frame.results),
      outputSlot.location,
      outputSlot.itemLocations,
    )
    return pc
  }

  private execRecur(): void {
    const { value: childrenValue, slot } = this.popValueWithSlot()
    const children = readOutputArrayItems(childrenValue, this.program.rootPath)
    const walkIndex = this.activeWalks[this.activeWalks.length - 1]
    if (walkIndex === undefined) {
      throw createDslError(
        IssueCode.INVALID_DEFINITION,
        this.program.rootPath,
        'recur has no enclosing walk or visit',
      )
    }
    const bodySpec = this.readTable(this.program.walkBodies, walkIndex, 'walk body')
    const collected: JsonOutputNode[] = []
    for (const [childIndex, child] of children.entries()) {
      this.callDepth++
      chargeDepth(this.budget, this.callDepth, this.program.rootPath)
      const savedItem = this.currentItem
      const savedItemLocation = this.nativeCapture?.item ?? EMPTY_NATIVE_LOCATION
      const savedIndex = this.currentIndex
      this.currentItem = child
      this.currentIndex = childIndex
      if (this.nativeCapture !== undefined) {
        this.nativeCapture.item = resolveIndexedNativeLocation(
          slot.location,
          slot.itemLocations,
          childIndex,
        )
      }
      try {
        const stackBase = this.values.length
        this.execRange(bodySpec.bodyStartPc, bodySpec.bodyEndPc)
        const result = this.values.length > stackBase ? this.popValue() : OMITTED_OUTPUT
        if (!isAbsentOutputNode(result)) {
          if (bodySpec.isSingleVisit || result.kind !== 'array') {
            collected.push(result)
          } else {
            const nested = readOutputArrayItems(result, this.program.rootPath)
            for (const element of nested) {
              if (!isAbsentOutputNode(element)) {
                collected.push(element)
              }
            }
          }
        }
      } finally {
        this.currentItem = savedItem
        this.currentIndex = savedIndex
        if (this.nativeCapture !== undefined) {
          this.nativeCapture.item = savedItemLocation
        }
        this.callDepth--
      }
    }
    this.pushValue(createJsonArrayOutput(collected))
  }

  private readTable<T>(table: readonly T[], index: number, label: string): T {
    const entry = table[index]
    if (entry === undefined) {
      throw createDslError(
        IssueCode.INVALID_DEFINITION,
        this.program.rootPath,
        `VM ${label} index ${index} out of bounds`,
      )
    }
    return entry
  }

  private peekFrame<T>(stack: readonly T[], label: string): T {
    const frame = stack[stack.length - 1]
    if (frame === undefined) {
      throw createDslError(
        IssueCode.INVALID_DEFINITION,
        this.program.rootPath,
        `VM ${label} stack underflow`,
      )
    }
    return frame
  }

  private popFrame<T>(stack: T[], label: string): T {
    const frame = stack.pop()
    if (frame === undefined) {
      throw createDslError(
        IssueCode.INVALID_DEFINITION,
        this.program.rootPath,
        `VM ${label} stack underflow`,
      )
    }
    return frame
  }

  private requireDescriptorField<T>(value: T | undefined, label: string, path: string): T {
    if (value === undefined) {
      throw createDslError(IssueCode.INVALID_DEFINITION, path, `VM descriptor missing ${label}`)
    }
    return value
  }

  private pushValue(
    value: JsonOutputNode,
    location: NativeLocation = EMPTY_NATIVE_LOCATION,
    itemLocations?: readonly NativeLocation[],
  ): void {
    this.values.push(value)
    if (!location.isWire && itemLocations === undefined) {
      this.valueSlots.push(EMPTY_VALUE_SLOT)
      return
    }
    this.valueSlots.push({ location, itemLocations })
  }

  private popValueWithSlot(): { value: JsonOutputNode; slot: ValueSlot } {
    const value = this.values.pop() ?? OMITTED_OUTPUT
    const slot = this.valueSlots.pop() ?? EMPTY_VALUE_SLOT
    return { value, slot }
  }

  private popValue(): JsonOutputNode {
    this.valueSlots.pop()
    return this.values.pop() ?? OMITTED_OUTPUT
  }

  private evalLeafOperand(operand: VmLeafOperand): JsonOutputNode {
    return operand.kind === 'const' ? operand.value : this.evalRead(operand.read)
  }

  private evalRead(spec: VmReadSpec): JsonOutputNode {
    let base: JsonOutputNode
    switch (spec.from) {
      case 'input':
        base = this.currentInput
        break
      case 'root':
        base = this.root
        break
      case 'item':
        base = this.currentItem
        break
      case 'context':
        base = this.contextNode
        break
      case 'state':
        base = this.stateSlots[spec.storageSlot] ?? OMITTED_OUTPUT
        break
      case 'binding':
        base = this.bindings[spec.storageSlot] ?? OMITTED_OUTPUT
        break
      case 'runtime':
        return requireReadResult(
          readRuntimeMetadata(this.runtime, spec.pointer, spec.rawPath),
          spec.isRequired,
          spec.diagPath,
        )
      default:
        return OMITTED_OUTPUT
    }
    const result = spec.pointer.length === 0 ? base : readOutputAtPointer(base, spec.pointer)
    return requireReadResult(result, spec.isRequired, spec.diagPath)
  }

  private resolveNativeLocation(readSpec: VmReadSpec | undefined): NativeLocation {
    if (this.nativeCapture === undefined || readSpec === undefined) {
      return EMPTY_NATIVE_LOCATION
    }
    return resolveNativeReadLocation(
      this.nativeCapture,
      readSpec.from,
      readSpec.pointer,
      readSpec.storageSlot,
    )
  }

  private resolveIndexStore(slot: number, isStream: boolean, path: string): DslIndexStore {
    const store = isStream ? this.streamIndexes[slot] : this.indexes[slot]
    if (store === undefined) {
      throw createDslError(IssueCode.INVALID_DEFINITION, path, 'index store is not initialized')
    }
    return store
  }

  private execMultiOp(descriptor: VmOpDescriptor, list: readonly JsonOutputNode[]): JsonOutputNode {
    switch (descriptor.op) {
      case DslOp.INTEGER:
        return executeInteger(descriptor.operation, list, descriptor.diagPath)
      case DslOp.EQUAL: {
        const [left, right] = list
        return executeEqual(left ?? OMITTED_OUTPUT, right ?? OMITTED_OUTPUT)
      }
      case DslOp.EQUAL_TEXT: {
        const [left, right] = list
        return executeEqualText(
          left ?? OMITTED_OUTPUT,
          right ?? OMITTED_OUTPUT,
          descriptor.diagPath,
        )
      }
      case DslOp.ALL:
        return executeAll(list, descriptor.diagPath)
      case DslOp.ANY:
        return executeAny(list, descriptor.diagPath)
      case DslOp.MERGE:
        return executeMerge(list, descriptor.policy, this.budget, descriptor.diagPath)
      case DslOp.MERGE_DEEP:
        return executeMergeDeep(list, descriptor.onConflict, this.budget, descriptor.diagPath)
      case DslOp.CONCAT:
        return executeConcat(list, this.budget, descriptor.diagPath)
      case DslOp.JOIN:
        return executeJoin(list, this.budget, descriptor.diagPath)
      case DslOp.MERGE_USAGE:
        return executeMergeUsage(list) ?? OMITTED_OUTPUT
      case DslOp.POINTER_JOIN: {
        const [prefix, ...segments] = list
        return executePointerJoin(prefix ?? OMITTED_OUTPUT, segments, descriptor.diagPath)
      }
      default:
        throw createDslError(
          IssueCode.INVALID_DEFINITION,
          descriptor.diagPath,
          `unsupported multi-operand op "${descriptor.op}"`,
        )
    }
  }

  private execUnaryOp(descriptor: VmOpDescriptor, operand: JsonOutputNode): JsonOutputNode {
    switch (descriptor.op) {
      case DslOp.EXISTS:
        return executeExists(operand)
      case DslOp.PRESENT:
        return executePresent(operand)
      case DslOp.NOT:
        return executeNot(operand, descriptor.diagPath)
      case DslOp.TYPE:
        return executeType(operand)
      case DslOp.IS_INTEGER:
        return executeIsInteger(operand)
      case DslOp.IS_INTEGRAL:
        return executeIsIntegral(operand)
      case DslOp.CAST:
        return executeCast(
          operand,
          this.requireDescriptorField(descriptor.to, 'cast target', descriptor.diagPath),
          descriptor.diagPath,
        )
      case DslOp.JSON_DIGEST:
        return executeJsonDigest(operand)
      case DslOp.LENGTH:
        return executeLength(operand, descriptor.diagPath)
      case DslOp.UTF16_LENGTH:
        return executeUtf16Length(operand, descriptor.diagPath)
      case DslOp.PARSE_JSON:
        return executeParseJson(operand, descriptor.diagPath)
      case DslOp.STRINGIFY_JSON:
        return executeStringifyJson(operand, descriptor.diagPath)
      case DslOp.SPLIT_DATA_URI:
        return executeSplitDataUri(operand, descriptor.diagPath)
      case DslOp.STRIP_PREFIX:
        return executeStripPrefix(operand, descriptor.literalText, descriptor.diagPath)
      case DslOp.TRIM_PREFIX:
        return executeTrimPrefix(operand, descriptor.literalText, descriptor.diagPath)
      case DslOp.LOWER:
        return executeLower(operand, descriptor.diagPath)
      case DslOp.HAS_CONTROL:
        return executeHasControl(operand, descriptor.diagPath)
      case DslOp.QUOTE_STRING:
        return executeQuoteString(operand, descriptor.diagPath)
      case DslOp.HAS_PREFIX:
        return executeHasPrefix(operand, descriptor.literalText, descriptor.diagPath)
      case DslOp.CONTAINS:
        return executeContains(operand, descriptor.literalText, descriptor.diagPath)
      case DslOp.MATCHES_CHARSET:
        return executeMatchesCharset(operand, descriptor.keys, descriptor.diagPath)
      case JOIN_ARRAY_OP:
        return executeJoinArray(operand, this.budget, descriptor.diagPath)
      case DslOp.KEYS:
        return executeKeys(operand, descriptor.diagPath)
      case DslOp.ENTRIES:
        return executeEntries(operand, descriptor.policy, descriptor.diagPath)
      case DslOp.FROM_ENTRIES:
        return executeFromEntries(
          operand,
          descriptor.policy,
          descriptor.onConflict,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.PROJECT:
        return executeProject(operand, descriptor.keys, descriptor.policy, descriptor.diagPath)
      case DslOp.SORT:
        return executeSort(operand, descriptor.pointer, this.budget, descriptor.diagPath)
      case DslOp.ASSOCIATE:
        return executeAssociate(operand, descriptor.pointer, this.budget, descriptor.diagPath)
      case DslOp.CHECK_FIELDS:
        return executeCheckFields(
          operand,
          this.requireDescriptorField(descriptor.fieldCheck, 'fieldCheck', descriptor.diagPath),
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.CHECK_USAGE:
        return executeCheckUsage(operand, descriptor.diagPath)
      case DslOp.CHECK_LINKS:
        return executeCheckLinks(
          operand,
          descriptor.policy,
          descriptor.isRequired,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.CAPTURE_NATIVE:
        return executeCaptureNative(
          operand,
          this.resolveNativeLocation(descriptor.readSpec),
          this.nativeCapture,
        )
      case DslOp.CAPTURE_SOURCE:
        return executeCaptureSource(
          this.resolveNativeLocation(descriptor.readSpec),
          this.nativeCapture,
        )
      case DslOp.IS_CARRIER:
        return executeIsCarrier(this.resolveNativeLocation(descriptor.readSpec), this.runtime)
      case DslOp.REPLAY_NATIVE:
        return executeReplayNative(operand, descriptor.diagPath)
      case DslOp.NATIVE_MATCHES:
        return executeNativeMatches(
          operand,
          this.requireDescriptorField(
            descriptor.nativeLocation,
            'nativeLocation',
            descriptor.diagPath,
          ),
          descriptor.diagPath,
        )
      case DslOp.RESOLVE_ITEM:
        return executeResolveItem(this.streamTx, operand, this.budget, descriptor.diagPath)
      case DslOp.REQUIRE_DISPOSITION:
        return executeRequireDisposition(
          this.streamTx,
          descriptor.literalText,
          operand,
          descriptor.diagPath,
        )
      case DslOp.READ_DELIVERED_ITEM:
        return executeReadDeliveredItem(
          this.runtime?.outputStream,
          descriptor.streamNamespace,
          operand,
          descriptor.diagPath,
        )
      default:
        throw createDslError(
          IssueCode.INVALID_DEFINITION,
          descriptor.diagPath,
          `unsupported unary op "${descriptor.op}"`,
        )
    }
  }

  private execBinaryOp(
    descriptor: VmOpDescriptor,
    left: JsonOutputNode,
    right: JsonOutputNode,
  ): JsonOutputNode {
    switch (descriptor.op) {
      case DslOp.TRACK_TEXT:
        return executeTrackText(
          this.streamTx,
          descriptor.trackerName,
          descriptor.policy,
          left,
          right,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.TRACK_ARRAY:
        return executeTrackArray(
          this.streamTx,
          descriptor.trackerName,
          descriptor.policy,
          left,
          right,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.TRACK_TOOL:
        return executeTrackTool(
          this.streamTx,
          descriptor.trackerName,
          left,
          right,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.TRACK_POSITION:
        return executeTrackPosition(
          this.streamTx,
          descriptor.trackerName,
          left,
          right,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.PROJECT_RANGE:
        return executeProjectRange(
          this.streamTx,
          descriptor.trackerName,
          left,
          right,
          descriptor.diagPath,
        )
      case DslOp.BUFFER_TEXT:
      case DslOp.BUFFER_ARRAY:
        return executeBufferOp(
          this.streamTx,
          descriptor.op === DslOp.BUFFER_TEXT,
          descriptor.trackerName,
          descriptor.operation,
          left,
          right,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.RESUME_TEXT:
        return executeResumeText(
          this.streamTx,
          this.runtime?.outputStream,
          descriptor.streamNamespace,
          descriptor.trackerName,
          left,
          right,
          this.budget,
          descriptor.diagPath,
        )
      case DslOp.RESUME_TOOL:
        return executeResumeTool(
          this.streamTx,
          this.runtime?.outputStream,
          descriptor.streamNamespace,
          descriptor.trackerName,
          left,
          right,
          this.budget,
          descriptor.diagPath,
        )
      default:
        throw createDslError(
          IssueCode.INVALID_DEFINITION,
          descriptor.diagPath,
          `unsupported binary op "${descriptor.op}"`,
        )
    }
  }
}

function resolveIndexedNativeLocation(
  sourceLocation: NativeLocation,
  itemLocations: readonly NativeLocation[] | undefined,
  index: number,
): NativeLocation {
  const explicit = itemLocations?.[index]
  if (explicit !== undefined) {
    return explicit
  }
  return sourceLocation.isWire
    ? { path: `${sourceLocation.path}/${index}`, isWire: true }
    : EMPTY_NATIVE_LOCATION
}

function resolveLoopItemLocation(frame: LoopFrame, index: number): NativeLocation {
  return resolveIndexedNativeLocation(frame.sourceLocation, frame.itemLocations, index)
}

/** Convenience helper executing a lowered {@link VmProgram} once and returning a raw {@link JsonValue}. */
export function evaluateVmProgram(program: VmProgram, context: VmExecutionContext): JsonValue {
  const runtime = new VmRuntime(program, context)
  return outputToValue(runtime.run())
}
