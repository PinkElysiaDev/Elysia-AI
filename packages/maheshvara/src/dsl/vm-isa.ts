/**
 * Flat bytecode instruction set and immutable `VmProgram` container for DSL 3
 * execution, including peephole leaf-fusion opcodes matching Go `vm/isa.go`.
 */

import type { RejectDiagnosticSpec } from '../spec/index.ts'
import type { JsonOutputNode, JsonSchemaType } from '../value/index.ts'
import type { DslFieldDiagnostic } from './ast.ts'
import type { CompiledObjectFieldCheck, NativeLocationPattern } from './types.ts'

/** Numeric opcodes for the DSL 3 stack/register bytecode VM. */
export const VmOpcode = {
  RETURN: 0,
  LOAD_CONST: 1,
  LOAD_OMIT: 2,
  READ: 3,
  JUMP: 4,
  JUMP_IF_FALSE: 5,
  CHOOSE: 6,
  ENUM: 7,
  BIND_ENTER: 8,
  BIND_EXIT: 9,
  INPUT_ENTER: 10,
  INPUT_EXIT: 11,
  INDEX_ENTER: 12,
  INDEX_EXIT: 13,
  VISIT_ENTER: 14,
  VISIT_EXIT: 15,
  ITEM_INDEX: 16,
  OBJECT_BEGIN: 17,
  OBJECT_FIELD: 18,
  OBJECT_END: 19,
  ARRAY_BEGIN: 20,
  ARRAY_ITEM: 21,
  ARRAY_END: 22,
  OPERANDS_BEGIN: 23,
  OPERANDS_ADD: 24,
  OPERANDS_END: 25,
  UNARY: 26,
  BINARY: 27,
  LOOP_BEGIN: 28,
  LOOP_STEP: 29,
  LOOP_ACCEPT: 30,
  RECUR: 31,
  REMEMBER: 32,
  RECALL: 33,
  FORGET: 34,
  INDEX_SIZE: 35,
  INDEX_VALUES: 36,
  REJECT: 37,
  BUFFER_NO_BODY: 38,
  // Peephole leaf-fusion fast-path opcodes
  EQUAL_LEAVES: 39,
  LEAF_EXISTS_BRANCH: 40,
  LEAF_PRESENT_BRANCH: 41,
  EQUAL_LEAVES_BRANCH: 42,
  NOT_EQUAL_LEAVES_BRANCH: 43,
} as const

/** Union of all DSL 3 VM opcodes. */
export type VmOpcode = (typeof VmOpcode)[keyof typeof VmOpcode]

/** Loop iteration modes encoded in `LOOP_BEGIN.a`. */
export const VmLoopMode = {
  MAP: 0,
  FLATMAP: 1,
  FILTER: 2,
  GROUP_RUNS: 3,
  WALK: 4,
} as const

/** Union of all DSL 3 VM loop modes. */
export type VmLoopMode = (typeof VmLoopMode)[keyof typeof VmLoopMode]

/** Single bytecode instruction. */
export interface VmInstr {
  readonly op: VmOpcode
  readonly a: number
  readonly b: number
  readonly k: number
}

/** Compiled descriptor for a `read` instruction or fused leaf operand. */
export interface VmReadSpec {
  readonly from: string
  readonly rawPath: string
  readonly pointer: readonly string[]
  readonly storageSlot: number
  readonly isRequired: boolean
  readonly diagPath: string
}

/** Compiled operand for a fused leaf comparison (`read` or constant literal). */
export type VmLeafOperand =
  | { readonly kind: 'read'; readonly read: VmReadSpec }
  | { readonly kind: 'const'; readonly value: JsonOutputNode }

/** Descriptor for fused two-leaf equality / branch instructions. */
export interface VmEqualLeavesSpec {
  readonly left: VmLeafOperand
  readonly right: VmLeafOperand
  readonly jumpTarget: number
}

/** Descriptor for fused `if (exists($leaf))` / `if (present($leaf))` branches. */
export interface VmLeafBranchSpec {
  readonly read: VmReadSpec
  readonly jumpTarget: number
}

/** Dispatch table for `choose`. */
export interface VmChooseTable {
  readonly cases: ReadonlyMap<string, number>
  readonly defaultPc: number
  readonly diagPath: string
}

/** Dispatch table for `enum`. */
export interface VmEnumTable {
  readonly values: ReadonlyMap<string, JsonOutputNode>
  readonly otherwisePc: number
  readonly diagPath: string
}

/** Descriptor for `UNARY`, `BINARY`, `OPERANDS_END`, and `BUFFER_NO_BODY` operations. */
export interface VmOpDescriptor {
  readonly op: string
  readonly diagPath: string
  readonly policy: string
  readonly operation: string
  readonly literalText: string
  readonly trackerName: string
  readonly streamNamespace: string
  readonly keys: readonly string[]
  readonly pointer: readonly string[]
  readonly to: JsonSchemaType | undefined
  readonly isRequired: boolean
  readonly onConflict: DslFieldDiagnostic | undefined
  readonly fieldCheck: CompiledObjectFieldCheck | undefined
  readonly nativeLocation: NativeLocationPattern | undefined
  readonly readSpec: VmReadSpec | undefined
}

/** Descriptor for `REJECT` instruction. */
export interface VmRejectSpec {
  readonly diagnostic: RejectDiagnosticSpec
  readonly reason: string
  readonly hasDynamicSource: boolean
  readonly diagPath: string
}

/** Descriptor for `WALK` / `VISIT` body range invoked recursively by `RECUR`. */
export interface VmWalkBodySpec {
  readonly bodyStartPc: number
  readonly bodyEndPc: number
  readonly isSingleVisit: boolean
}

/** Descriptor for index operations (`REMEMBER`, `RECALL`, `FORGET`, `INDEX_SIZE`, `INDEX_VALUES`). */
export interface VmIndexOpSpec {
  readonly slot: number
  readonly isStreamIndex: boolean
  readonly policy: string
  readonly diagPath: string
}

/** Immutable lowered bytecode program ready for repeated execution by `VmRuntime`. */
export interface VmProgram {
  readonly code: readonly VmInstr[]
  readonly consts: readonly JsonOutputNode[]
  readonly texts: readonly string[]
  readonly reads: readonly VmReadSpec[]
  readonly chooses: readonly VmChooseTable[]
  readonly enums: readonly VmEnumTable[]
  readonly ops: readonly VmOpDescriptor[]
  readonly rejects: readonly VmRejectSpec[]
  readonly walkBodies: readonly VmWalkBodySpec[]
  readonly indexOps: readonly VmIndexOpSpec[]
  readonly equalLeaves: readonly VmEqualLeavesSpec[]
  readonly leafBranches: readonly VmLeafBranchSpec[]
  readonly entryPc: number
  readonly rootPath: string
}
