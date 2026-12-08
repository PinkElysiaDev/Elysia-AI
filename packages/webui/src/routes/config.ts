/**
 * Built-in configuration, secret management, plugin control, and Filter Dry-Run RPC methods
 * (`config.*`, `secrets.*`, `plugins.*`, `filters.explain`).
 *
 * Enforces strict secret masking on every outgoing payload, optimistic revision locking
 * (`409 CONFIG_CONFLICT`), and zero hard dependency on `ctx.db` or `ctx.filters`.
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  ConfigDomainError,
  ConfigErrorCode,
  computeContentHash,
  type Disposable,
  StaleWriteError,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import type {
  ControlPlaneConfigRevision,
  ControlPlaneRedactedPatchItem,
  FilterAst,
  FilterEvalInput,
  FilterExplainNode,
  FilterExplainResponse,
} from '../contracts/types.ts'
import { probeOptionalService, requireOptionalService } from '../webui-errors.ts'
import {
  type BuiltinRpcRegistrationDeps,
  ConfigValidationIssueOutputSchema,
  EmptyInputSchema,
  EntryRecordOutputSchema,
  FilterExplainNodeOutputSchema,
  HotReloadLevelOutputSchema,
  MIN_NON_EMPTY_LENGTH,
  RedactedPatchItemOutputSchema,
} from './shared.ts'

const DEFAULT_REVISIONS_LIMIT = 30
const MAX_REVISIONS_LIMIT = 200
const BACKUP_FILE_SUFFIX = '.bak'
const MICROSECONDS_PER_MILLISECOND = 1_000

const ConfigMaskedOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    snapshotHash: z.string(),
    rawJsonc: z.string(),
    data: z.record(z.string(), z.unknown()),
    secretKeys: z.array(z.string()),
  })
  .strict()

const ConfigValidateInputSchema = z.object({ rawJsonc: z.string() }).strict()

const ConfigValidateOutputSchema = z
  .object({
    ok: z.boolean(),
    issues: z.array(ConfigValidationIssueOutputSchema),
  })
  .strict()

const JsoncPatchOpSchema = z
  .object({
    path: z.array(z.union([z.string(), z.number().int().min(0)])),
    value: z.unknown(),
  })
  .strict()

const ConfigPatchInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    summary: z.string().min(MIN_NON_EMPTY_LENGTH),
    edits: z.array(JsoncPatchOpSchema).min(MIN_NON_EMPTY_LENGTH),
    dryRun: z.boolean().optional(),
    allowThreeWayMerge: z.boolean().optional(),
  })
  .strict()

const ConfigPatchOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    snapshotHash: z.string(),
    level: HotReloadLevelOutputSchema,
    restartRequired: z.boolean(),
    changedPointers: z.array(z.string()),
    affectedEntryIds: z.array(z.string()),
    redactedPatch: z.array(RedactedPatchItemOutputSchema),
    reconciledAt: z.number(),
  })
  .strict()

const ConfigRevisionsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(MAX_REVISIONS_LIMIT).default(DEFAULT_REVISIONS_LIMIT),
  })
  .strict()
  .prefault({})

const ConfigRevisionOutputSchema = z
  .object({
    rev: z.number().int().min(0),
    actor: z.string(),
    summary: z.string(),
    patch: z.array(RedactedPatchItemOutputSchema),
    snapshotHash: z.string(),
    createdAt: z.number(),
    source: z.enum(['db', 'backup']),
  })
  .strict()

const ConfigRevisionsOutputSchema = z
  .object({
    items: z.array(ConfigRevisionOutputSchema),
    source: z.enum(['db', 'backup']),
    isDbAvailable: z.boolean(),
  })
  .strict()

const SecretsListKeysOutputSchema = z.object({ keys: z.array(z.string()) }).strict()

const SecretsSetKeyInputSchema = z
  .object({
    key: z.string().min(MIN_NON_EMPTY_LENGTH),
    value: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const SecretsSetKeyOutputSchema = z.object({ ok: z.literal(true), key: z.string() }).strict()

const SecretsDeleteKeyInputSchema = z.object({ key: z.string().min(MIN_NON_EMPTY_LENGTH) }).strict()

const SecretsDeleteKeyOutputSchema = z.object({ isDeleted: z.boolean(), key: z.string() }).strict()

const PluginsToggleInputSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    enabled: z.boolean(),
  })
  .strict()

const PluginsToggleOutputSchema = z
  .object({
    id: z.string(),
    enabled: z.boolean(),
    record: EntryRecordOutputSchema.nullable(),
  })
  .strict()

const PluginsReloadInputSchema = z.object({ id: z.string().min(MIN_NON_EMPTY_LENGTH) }).strict()

const PluginsReloadOutputSchema = z.object({ record: EntryRecordOutputSchema }).strict()

const FiltersExplainInputSchema = z
  .object({
    ast: z.record(z.string(), z.unknown()),
    input: z.record(z.string(), z.unknown()).default(() => ({})),
  })
  .strict()

const FiltersExplainOutputSchema = z
  .object({
    matched: z.boolean(),
    elapsedUs: z.number().min(0),
    tree: FilterExplainNodeOutputSchema,
  })
  .strict()

interface ConfigRevisionsQueryBuilderLike {
  selectAll(): ConfigRevisionsQueryBuilderLike
  orderBy(column: string, direction: 'asc' | 'desc'): ConfigRevisionsQueryBuilderLike
  limit(limit: number): ConfigRevisionsQueryBuilderLike
  execute(): Promise<readonly Readonly<Record<string, unknown>>[]>
}

interface OptionalDbForRevisionsLike {
  readonly kysely: {
    selectFrom(table: string): ConfigRevisionsQueryBuilderLike
  }
}

interface OptionalFilterServiceLike {
  explain(ast: FilterAst, input: FilterEvalInput): FilterExplainNode
}

function parseRedactedPatchJson(rawJson: unknown): readonly ControlPlaneRedactedPatchItem[] {
  if (typeof rawJson !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(rawJson)
    return Array.isArray(parsed) ? (parsed as readonly ControlPlaneRedactedPatchItem[]) : []
  } catch {
    return []
  }
}

async function queryDbConfigRevisions(
  db: OptionalDbForRevisionsLike,
  limit: number,
): Promise<readonly ControlPlaneConfigRevision[]> {
  const rows = await db.kysely
    .selectFrom('config_revisions')
    .selectAll()
    .orderBy('rev', 'desc')
    .limit(limit)
    .execute()

  return rows.map((row) => ({
    rev: typeof row.rev === 'number' ? row.rev : 0,
    actor: typeof row.actor === 'string' ? row.actor : 'unknown',
    summary: typeof row.summary === 'string' ? row.summary : '',
    patch: parseRedactedPatchJson(row.patch_json),
    snapshotHash: typeof row.snapshot_hash === 'string' ? row.snapshot_hash : '',
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    source: 'db' as const,
  }))
}

async function listLocalBackupRevisions(
  backupDir: string | undefined,
  limit: number,
): Promise<readonly ControlPlaneConfigRevision[]> {
  if (backupDir === undefined) return []
  try {
    const names = (await readdir(backupDir))
      .filter((name) => name.endsWith(BACKUP_FILE_SUFFIX))
      .sort()
      .reverse()
      .slice(0, limit)

    const items: ControlPlaneConfigRevision[] = []
    for (const [index, filename] of names.entries()) {
      const fullPath = path.join(backupDir, filename)
      const [fileStat, rawContent] = await Promise.all([stat(fullPath), readFile(fullPath, 'utf8')])
      items.push({
        rev: names.length - index,
        actor: 'local:backup',
        summary: filename,
        patch: [],
        snapshotHash: computeContentHash(rawContent),
        createdAt: Math.floor(fileStat.mtimeMs),
        source: 'backup',
      })
    }
    return items
  } catch {
    return []
  }
}

function enrichStaleWriteError(
  error: StaleWriteError,
  deps: BuiltinRpcRegistrationDeps,
): ConfigDomainError {
  const latestSnapshot = deps.ctx.config.getMaskedSnapshot()
  return new ConfigDomainError({
    name: 'StaleWriteError',
    code: ConfigErrorCode.CONFLICT,
    message: error.message,
    httpStatus: error.httpStatus,
    retryable: true,
    details: {
      expectedRev: error.expectedRev,
      currentRev: error.currentRev,
      conflictPointers: error.conflictPointers,
      latestSnapshot,
    },
    cause: error,
  })
}

function registerConfigReadRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'config',
      method: 'getMasked',
      summary: 'Read fully secret-masked configuration snapshot and registered secret key names',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: ConfigMaskedOutputSchema,
      handler: () => {
        const snapshot = deps.ctx.config.getMaskedSnapshot()
        return {
          rev: snapshot.rev,
          snapshotHash: snapshot.snapshotHash,
          rawJsonc: snapshot.rawJsonc,
          data: { ...snapshot.data },
          secretKeys: [...deps.ctx.config.listSecretKeys()],
        }
      },
    }),
    deps.registerRpc({
      namespace: 'config',
      method: 'validate',
      summary: 'Validate raw JSONC text without mutating disk or live runtime state',
      access: RpcAccessLevel.OBSERVER,
      input: ConfigValidateInputSchema,
      output: ConfigValidateOutputSchema,
      handler: (input) => {
        const result = deps.ctx.config.validate(input.rawJsonc)
        return { ok: result.ok, issues: [...result.issues] }
      },
    }),
  ]
}

function registerConfigPatchRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'config',
    method: 'patch',
    summary: 'Apply optimistic-locked comment-preserving config edits (409 on conflict)',
    access: RpcAccessLevel.OWNER,
    input: ConfigPatchInputSchema,
    output: ConfigPatchOutputSchema,
    handler: async (input, rpcCtx) => {
      try {
        const outcome = await deps.ctx.config.patch({
          expectedRev: input.expectedRev,
          actor: `webui:${rpcCtx.principal.username}`,
          summary: input.summary,
          edits: input.edits,
          dryRun: input.dryRun,
          allowThreeWayMerge: input.allowThreeWayMerge,
        })
        return {
          ...outcome,
          changedPointers: [...outcome.changedPointers],
          affectedEntryIds: [...outcome.affectedEntryIds],
          redactedPatch: [...outcome.redactedPatch],
        }
      } catch (error: unknown) {
        if (error instanceof StaleWriteError) throw enrichStaleWriteError(error, deps)
        throw error
      }
    },
  })
}

function registerConfigRevisionsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'config',
    method: 'revisions',
    summary: 'List recent config revisions from DB with graceful fallback to local backups',
    access: RpcAccessLevel.OBSERVER,
    input: ConfigRevisionsInputSchema,
    output: ConfigRevisionsOutputSchema,
    handler: async (input) => {
      const optionalDb = probeOptionalService<OptionalDbForRevisionsLike>(deps.ctx, 'db')
      if (optionalDb !== undefined) {
        try {
          const items = await queryDbConfigRevisions(optionalDb, input.limit)
          return { items: [...items], source: 'db' as const, isDbAvailable: true }
        } catch {
          // DB may be mid-reload or faulty; fall back to local rolling backups.
        }
      }
      const items = await listLocalBackupRevisions(deps.backupDir, input.limit)
      return { items: [...items], source: 'backup' as const, isDbAvailable: false }
    },
  })
}

function registerSecretsRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'secrets',
      method: 'listKeys',
      summary: 'List registered secret key names without ever exposing plaintext values',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: SecretsListKeysOutputSchema,
      handler: () => ({ keys: [...deps.ctx.config.listSecretKeys()] }),
    }),
    deps.registerRpc({
      namespace: 'secrets',
      method: 'setKey',
      summary: 'Write or overwrite a managed secret in data/secrets.json (write-only)',
      access: RpcAccessLevel.OWNER,
      input: SecretsSetKeyInputSchema,
      output: SecretsSetKeyOutputSchema,
      handler: async (input) => {
        await deps.ctx.config.setSecret(input.key, input.value)
        deps.redactor.register(input.value)
        return { ok: true as const, key: input.key }
      },
    }),
    deps.registerRpc({
      namespace: 'secrets',
      method: 'deleteKey',
      summary: 'Delete a managed secret key from data/secrets.json',
      access: RpcAccessLevel.OWNER,
      input: SecretsDeleteKeyInputSchema,
      output: SecretsDeleteKeyOutputSchema,
      handler: async (input) => {
        const isDeleted = await deps.ctx.config.deleteSecret(input.key)
        return { isDeleted, key: input.key }
      },
    }),
  ]
}

function registerPluginControlRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'plugins',
      method: 'toggle',
      summary: 'Enable or disable a declarative plugin entry via optimistic config patch',
      access: RpcAccessLevel.OWNER,
      input: PluginsToggleInputSchema,
      output: PluginsToggleOutputSchema,
      handler: async (input, rpcCtx) => {
        const actor = `webui:${rpcCtx.principal.username}`
        if (input.enabled) await deps.ctx.loader.enableEntry(input.id, actor)
        else await deps.ctx.loader.disableEntry(input.id, actor)
        return {
          id: input.id,
          enabled: input.enabled,
          record: deps.ctx.loader.getEntryStatus(input.id) ?? null,
        }
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'reload',
      summary: 'Trigger isolated L1 subtree reload of a single plugin entry',
      access: RpcAccessLevel.OWNER,
      input: PluginsReloadInputSchema,
      output: PluginsReloadOutputSchema,
      handler: async (input) => ({ record: await deps.ctx.loader.reloadEntry(input.id) }),
    }),
  ]
}

function registerFilterExplainRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'filters',
    method: 'explain',
    summary: 'Run Dry-Run Filter AST explain evaluation via optional ctx.filters probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['filters'],
    input: FiltersExplainInputSchema,
    output: FiltersExplainOutputSchema,
    handler: (input): FilterExplainResponse => {
      const filterService = requireOptionalService<OptionalFilterServiceLike>(deps.ctx, 'filters')
      const startedAt = performance.now()
      const tree = filterService.explain(
        input.ast as unknown as FilterAst,
        input.input as unknown as FilterEvalInput,
      )
      const elapsedUs = Math.max(
        0,
        Math.round((performance.now() - startedAt) * MICROSECONDS_PER_MILLISECOND),
      )
      return { matched: tree.matched, elapsedUs, tree }
    },
  })
}

/**
 * Register built-in configuration, secret, plugin control, and Filter Dry-Run RPC routes.
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerConfigRpcRoutes(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    ...registerConfigReadRpcs(deps),
    registerConfigPatchRpc(deps),
    registerConfigRevisionsRpc(deps),
    ...registerSecretsRpcs(deps),
    ...registerPluginControlRpcs(deps),
    registerFilterExplainRpc(deps),
  ]
}
