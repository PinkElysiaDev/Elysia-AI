/**
 * Built-in permission levels and capability policy RPC methods (`permissions.*`).
 *
 * Updates `runtime.permissionLevels` through comment-preserving `ctx.config.patch`
 * (zero DB dependency) and soft-probes optional `ctx.permissions` for dynamic policy CRUD.
 */

import { type Disposable, StaleWriteError } from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import {
  type ControlPlanePermissionLevel,
  type ControlPlanePermissionPolicy,
  type ControlPlanePolicySubjectType,
  type ControlPlaneRuleScopeType,
  WebuiErrorCode,
} from '../contracts/types.ts'
import {
  createWebuiError,
  probeOptionalService,
  requireOptionalService,
  WebuiHttpStatus,
} from '../webui-errors.ts'
import {
  addScopedTargetValidationIssue,
  type BuiltinRpcRegistrationDeps,
  EmptyInputSchema,
  enrichStaleWriteError,
  MIN_NON_EMPTY_LENGTH,
  RuleScopeTypeSchema,
} from './shared.ts'

const DEFAULT_POLICIES_LIMIT = 50
const MAX_POLICIES_LIMIT = 200
const DEFAULT_SAVE_LEVELS_SUMMARY = 'Update runtime.permissionLevels'
const MIN_LEVEL_RANK = 0

const PermissionTierAliasSchema = z.enum(['guest', 'member', 'moderator', 'admin', 'owner'])
const PolicySubjectTypeSchema = z.enum(['user', 'level', 'role', 'everyone'])
const PolicyEffectSchema = z.enum(['allow', 'deny'])

const PermissionLevelItemSchema = z
  .object({
    id: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    label: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    rank: z.number().int().min(MIN_LEVEL_RANK),
    tierAlias: PermissionTierAliasSchema.optional(),
  })
  .strict()

const PermissionsGetLevelsOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    levels: z.array(PermissionLevelItemSchema),
  })
  .strict()

const PermissionsSaveLevelsInputSchema = z
  .object({
    expectedRev: z.number().int().min(1).optional(),
    summary: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
    levels: z.array(PermissionLevelItemSchema).min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const PermissionsSaveLevelsOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    snapshotHash: z.string(),
    levels: z.array(PermissionLevelItemSchema),
  })
  .strict()

const PermissionPolicyOutputSchema = z
  .object({
    id: z.string(),
    subjectType: PolicySubjectTypeSchema,
    subjectId: z.string(),
    scopeType: RuleScopeTypeSchema,
    scopeId: z.string(),
    capability: z.string(),
    effect: PolicyEffectSchema,
    priority: z.number().int(),
    reason: z.string(),
    createdAt: z.number(),
  })
  .strict()

const PermissionsListPoliciesInputSchema = z
  .object({
    subjectType: PolicySubjectTypeSchema.optional(),
    subjectId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    capability: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_POLICIES_LIMIT).default(DEFAULT_POLICIES_LIMIT),
  })
  .strict()
  .prefault({})

const PermissionsListPoliciesOutputSchema = z
  .object({
    items: z.array(PermissionPolicyOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

const PermissionsUpsertPolicyInputSchema = z
  .object({
    subjectType: PolicySubjectTypeSchema,
    subjectId: z.string().min(MIN_NON_EMPTY_LENGTH),
    scopeType: RuleScopeTypeSchema,
    scopeId: z.string().min(MIN_NON_EMPTY_LENGTH),
    capability: z.string().min(MIN_NON_EMPTY_LENGTH),
    effect: PolicyEffectSchema,
    priority: z.number().int().optional(),
    reason: z.string().optional(),
  })
  .strict()
  .superRefine((value, issueCtx) => {
    addScopedTargetValidationIssue(value, issueCtx)
  })

const PermissionsUpsertPolicyOutputSchema = z
  .object({
    policy: PermissionPolicyOutputSchema,
  })
  .strict()

const PermissionsDeletePolicyInputSchema = z
  .object({
    policyId: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const PermissionsDeletePolicyOutputSchema = z
  .object({
    isDeleted: z.boolean(),
    policyId: z.string(),
  })
  .strict()

interface OptionalPolicyMutationLike {
  readonly subjectType: ControlPlanePolicySubjectType
  readonly subjectId: string
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly capability: string
  readonly priority?: number
  readonly reason?: string
}

interface OptionalPermissionServiceLike {
  listLevels?(): readonly ControlPlanePermissionLevel[]
  listPolicies(query?: {
    readonly subjectType?: ControlPlanePolicySubjectType
    readonly subjectId?: string
    readonly capability?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<{
    readonly items: readonly ControlPlanePermissionPolicy[]
    readonly nextCursor: string | null
  }>
  grant(input: OptionalPolicyMutationLike): Promise<ControlPlanePermissionPolicy>
  deny(input: OptionalPolicyMutationLike): Promise<ControlPlanePermissionPolicy>
  revoke(policyId: string): Promise<boolean>
}

function normalizeAndSortLevels(
  levels: readonly ControlPlanePermissionLevel[],
): readonly ControlPlanePermissionLevel[] {
  const seenIds = new Set<string>()
  for (const level of levels) {
    if (seenIds.has(level.id)) {
      throw createWebuiError({
        code: WebuiErrorCode.RPC_INVALID_INPUT,
        message: `Duplicate permission level id "${level.id}"`,
        httpStatus: WebuiHttpStatus.BAD_REQUEST,
        details: { duplicateId: level.id },
      })
    }
    seenIds.add(level.id)
  }
  return [...levels]
    .sort((left, right) => left.rank - right.rank)
    .map((level) => ({
      id: level.id,
      label: level.label,
      rank: level.rank,
      ...(level.tierAlias !== undefined ? { tierAlias: level.tierAlias } : {}),
    }))
}

function clonePolicyRecord(record: ControlPlanePermissionPolicy): ControlPlanePermissionPolicy {
  return {
    id: record.id,
    subjectType: record.subjectType,
    subjectId: record.subjectId,
    scopeType: record.scopeType,
    scopeId: record.scopeId,
    capability: record.capability,
    effect: record.effect,
    priority: record.priority,
    reason: record.reason,
    createdAt: record.createdAt,
  }
}

function registerPermissionLevelsRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'permissions',
      method: 'getLevels',
      summary: 'Read sparse runtime.permissionLevels table (available without DB)',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: PermissionsGetLevelsOutputSchema,
      handler: () => {
        const snapshot = deps.ctx.config.getSnapshot()
        const permissions = probeOptionalService<OptionalPermissionServiceLike>(
          deps.ctx,
          'permissions',
        )
        const rawLevels =
          typeof permissions?.listLevels === 'function'
            ? permissions.listLevels()
            : snapshot.data.runtime.permissionLevels
        const levels = [...rawLevels]
          .sort((left, right) => left.rank - right.rank)
          .map((level) => ({
            id: level.id,
            label: level.label,
            rank: level.rank,
            ...(level.tierAlias !== undefined ? { tierAlias: level.tierAlias } : {}),
          }))
        return { rev: snapshot.rev, levels }
      },
    }),
    deps.registerRpc({
      namespace: 'permissions',
      method: 'saveLevels',
      summary: 'Update runtime.permissionLevels via comment-preserving ctx.config.patch',
      access: RpcAccessLevel.OWNER,
      input: PermissionsSaveLevelsInputSchema,
      output: PermissionsSaveLevelsOutputSchema,
      handler: async (input, rpcCtx) => {
        const sortedLevels = normalizeAndSortLevels(input.levels)
        const expectedRev = input.expectedRev ?? deps.ctx.config.getSnapshot().rev
        try {
          const outcome = await deps.ctx.config.patch({
            expectedRev,
            actor: `webui:${rpcCtx.principal.username}`,
            summary: input.summary ?? DEFAULT_SAVE_LEVELS_SUMMARY,
            edits: [{ path: ['runtime', 'permissionLevels'], value: sortedLevels }],
          })
          return {
            rev: outcome.rev,
            snapshotHash: outcome.snapshotHash,
            levels: [...sortedLevels],
          }
        } catch (error: unknown) {
          if (error instanceof StaleWriteError) throw enrichStaleWriteError(error, deps)
          throw error
        }
      },
    }),
  ]
}

function registerPermissionPolicyRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'permissions',
      method: 'listPolicies',
      summary: 'List dynamic capability permission policies via optional ctx.permissions probe',
      access: RpcAccessLevel.OBSERVER,
      requiresServices: ['permissions'],
      input: PermissionsListPoliciesInputSchema,
      output: PermissionsListPoliciesOutputSchema,
      handler: async (input) => {
        const permissions = requireOptionalService<OptionalPermissionServiceLike>(
          deps.ctx,
          'permissions',
        )
        const page = await permissions.listPolicies({
          ...(input.subjectType !== undefined ? { subjectType: input.subjectType } : {}),
          ...(input.subjectId !== undefined ? { subjectId: input.subjectId } : {}),
          ...(input.capability !== undefined ? { capability: input.capability } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          limit: input.limit,
        })
        return {
          items: page.items.map(clonePolicyRecord),
          nextCursor: page.nextCursor,
        }
      },
    }),
    deps.registerRpc({
      namespace: 'permissions',
      method: 'upsertPolicy',
      summary: 'Grant or deny a capability permission policy via optional ctx.permissions probe',
      access: RpcAccessLevel.OWNER,
      requiresServices: ['permissions'],
      input: PermissionsUpsertPolicyInputSchema,
      output: PermissionsUpsertPolicyOutputSchema,
      handler: async (input) => {
        const permissions = requireOptionalService<OptionalPermissionServiceLike>(
          deps.ctx,
          'permissions',
        )
        const mutationInput: OptionalPolicyMutationLike = {
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          capability: input.capability,
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        }
        const saved =
          input.effect === 'allow'
            ? await permissions.grant(mutationInput)
            : await permissions.deny(mutationInput)
        return { policy: clonePolicyRecord(saved) }
      },
    }),
    deps.registerRpc({
      namespace: 'permissions',
      method: 'deletePolicy',
      summary: 'Revoke a dynamic capability permission policy via optional ctx.permissions probe',
      access: RpcAccessLevel.OWNER,
      requiresServices: ['permissions'],
      input: PermissionsDeletePolicyInputSchema,
      output: PermissionsDeletePolicyOutputSchema,
      handler: async (input) => {
        const permissions = requireOptionalService<OptionalPermissionServiceLike>(
          deps.ctx,
          'permissions',
        )
        const isDeleted = await permissions.revoke(input.policyId)
        return { isDeleted, policyId: input.policyId }
      },
    }),
  ]
}

/**
 * Register built-in permission matrix RPC routes (`permissions/getLevels`, `permissions/saveLevels`,
 * `permissions/listPolicies`, `permissions/upsertPolicy`, `permissions/deletePolicy`).
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerPermissionsRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [...registerPermissionLevelsRpcs(deps), ...registerPermissionPolicyRpcs(deps)]
}
