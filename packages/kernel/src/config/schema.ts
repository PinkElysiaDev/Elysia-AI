import { z } from 'zod'
import { compileWhenExpression } from '../loader/when-evaluator.ts'
import {
  type ConfigFieldMeta,
  type ElysiaRootConfig,
  HotReloadLevel,
  type JsonPath,
  type PermissionLevelConfig,
  WhenEvalError,
} from './types.ts'

const SCHEMA_VERSION_CURRENT = 1

const DEFAULT_PREFIXES: readonly string[] = ['/', '.']
const DEFAULT_NICKNAMES: readonly string[] = ['爱莉', 'Elysia']
const DEFAULT_LOCALE = 'zh-CN'
const DEFAULT_SELF_MESSAGE_POLICY = 'observe-only' as const
const DEFAULT_FAILOVER_GRACE_MS = 30_000

const DEFAULT_LOG_LEVEL = 'info' as const
const DEFAULT_LOG_RING_BUFFER_SIZE = 1_000
const MIN_LOG_RING_BUFFER_SIZE = 100
const MAX_LOG_RING_BUFFER_SIZE = 20_000

const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 8_000
const DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS = 15_000
const MIN_SHUTDOWN_HARD_TIMEOUT_MS = 1_000

const DEFAULT_DATABASE_DIALECT = 'sqlite' as const
const DEFAULT_DATABASE_URL = 'file:./data/elysia.db'
const DEFAULT_DATABASE_POOL_MAX = 10
const MIN_DATABASE_POOL_MAX = 1
const MAX_DATABASE_POOL_MAX = 200

const DEFAULT_WEBUI_HOST = '127.0.0.1'
const DEFAULT_WEBUI_PORT = 5140
const MIN_PORT_NUMBER = 1
const MAX_PORT_NUMBER = 65_535
const DEFAULT_WEBUI_AUTH_MODE = 'token' as const

const DEFAULT_AGENT_MODEL = 'anthropic/claude-sonnet-4-5'
const DEFAULT_AGENT_MAX_STEPS = 24
const MIN_AGENT_MAX_STEPS = 1
const MAX_AGENT_MAX_STEPS = 200
const DEFAULT_AGENT_MAX_CONCURRENT_TURNS = 8
const MIN_AGENT_MAX_CONCURRENT_TURNS = 1
const MAX_AGENT_MAX_CONCURRENT_TURNS = 256
const DEFAULT_AGENT_TEMPERATURE = 0.7
const MIN_AGENT_TEMPERATURE = 0
const MAX_AGENT_TEMPERATURE = 2
const DEFAULT_AGENT_APPROVAL_TIMEOUT_MS = 300_000
const MIN_AGENT_APPROVAL_TIMEOUT_MS = 1_000

const MIN_NON_EMPTY_LENGTH = 1
const MIN_NON_NEGATIVE = 0
const ENTRY_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/

const DEFAULT_PERMISSION_LEVELS: readonly PermissionLevelConfig[] = [
  { id: 'blocked', label: '已封禁', rank: 0 },
  { id: 'member', label: '普通成员', rank: 10, tierAlias: 'member' },
  { id: 'admin', label: '管理员', rank: 100, tierAlias: 'admin' },
]

const WRAPPED_SCHEMA_TYPES = new Set(['prefault', 'default', 'optional', 'nullable', 'readonly'])
const OBJECT_SCHEMA_TYPE = 'object'
const ARRAY_SCHEMA_TYPE = 'array'

/** Zod v4 schema for a single permission level entry under `runtime.permissionLevels`. */
export const PermissionLevelSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    label: z.string().min(MIN_NON_EMPTY_LENGTH),
    rank: z.number().int().min(MIN_NON_NEGATIVE),
    tierAlias: z.enum(['guest', 'member', 'moderator', 'admin', 'owner']).optional(),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for global multi-bot channel routing defaults (`runtime.defaultChannelRouting`). */
export const DefaultChannelRoutingSchema = z
  .object({
    mode: z
      .enum(['shared', 'mention-only', 'primary-bot', 'exclusive-auto'])
      .default('shared')
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    fallback: z
      .enum(['claim', 'silent'])
      .default('claim')
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    allowMentionOverride: z
      .boolean()
      .default(true)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    failoverGraceMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .default(DEFAULT_FAILOVER_GRACE_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for log file output (`runtime.log.file`, L1 reload tier). */
export const LogFileConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    dir: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for logging settings (`runtime.log`). */
export const RuntimeLogConfigSchema = z
  .object({
    level: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
      .default(DEFAULT_LOG_LEVEL)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    ringBufferSize: z
      .number()
      .int()
      .min(MIN_LOG_RING_BUFFER_SIZE)
      .max(MAX_LOG_RING_BUFFER_SIZE)
      .default(DEFAULT_LOG_RING_BUFFER_SIZE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    file: LogFileConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for graceful shutdown timeouts (`runtime.shutdown`). */
export const RuntimeShutdownConfigSchema = z
  .object({
    drainTimeoutMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .default(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    hardTimeoutMs: z
      .number()
      .int()
      .min(MIN_SHUTDOWN_HARD_TIMEOUT_MS)
      .default(DEFAULT_SHUTDOWN_HARD_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for global runtime settings (`elysia.config.json#runtime`). */
export const RuntimeConfigSchema = z
  .object({
    prefixes: z
      .array(z.string())
      .default(() => [...DEFAULT_PREFIXES])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    nicknames: z
      .array(z.string())
      .default(() => [...DEFAULT_NICKNAMES])
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultLocale: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_LOCALE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    selfMessagePolicy: z
      .enum(['ignore', 'observe-only', 'passthrough'])
      .default(DEFAULT_SELF_MESSAGE_POLICY)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    strictSecrets: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    permissionLevels: z
      .array(PermissionLevelSchema)
      .default(() => DEFAULT_PERMISSION_LEVELS.map((level) => ({ ...level })))
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultChannelRouting: DefaultChannelRoutingSchema.prefault({}),
    log: RuntimeLogConfigSchema.prefault({}),
    shutdown: RuntimeShutdownConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for database connection pool sizing (`database.pool`, L1 reload tier). */
export const DatabasePoolConfigSchema = z
  .object({
    max: z
      .number()
      .int()
      .min(MIN_DATABASE_POOL_MAX)
      .max(MAX_DATABASE_POOL_MAX)
      .default(DEFAULT_DATABASE_POOL_MAX)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    min: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    idleTimeoutMs: z
      .number()
      .int()
      .min(MIN_NON_NEGATIVE)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for database configuration (`elysia.config.json#database`). */
export const DatabaseConfigSchema = z
  .object({
    dialect: z
      .enum(['sqlite', 'postgres'])
      .default(DEFAULT_DATABASE_DIALECT)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    url: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_DATABASE_URL)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    pool: DatabasePoolConfigSchema.prefault({}),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/** Zod v4 schema for WebUI authentication settings (`webui.auth`, L0 reload tier). */
export const WebuiAuthConfigSchema = z
  .object({
    mode: z
      .enum(['token', 'cookie', 'both'])
      .default(DEFAULT_WEBUI_AUTH_MODE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    adminToken: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      secret: true,
      reloadTier: HotReloadLevel.L0_HOT_READ,
    }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for optional WebUI TLS certificate paths (`webui.tls`, L2 reload tier). */
export const WebuiTlsConfigSchema = z
  .object({
    certPath: z.string().min(MIN_NON_EMPTY_LENGTH).meta({
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    keyPath: z.string().min(MIN_NON_EMPTY_LENGTH).meta({
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
    caPath: z.string().min(MIN_NON_EMPTY_LENGTH).optional().meta({
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for the resident WebUI control plane (`elysia.config.json#webui`). */
export const WebuiConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    host: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_WEBUI_HOST)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    port: z
      .number()
      .int()
      .min(MIN_PORT_NUMBER)
      .max(MAX_PORT_NUMBER)
      .default(DEFAULT_WEBUI_PORT)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    auth: WebuiAuthConfigSchema.prefault({}),
    tls: WebuiTlsConfigSchema.optional(),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART })

/** Zod v4 schema for global Agent runtime defaults (`elysia.config.json#agent`). */
export const AgentGlobalConfigSchema = z
  .object({
    defaultModel: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .default(DEFAULT_AGENT_MODEL)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxStepsPerTurn: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_STEPS)
      .max(MAX_AGENT_MAX_STEPS)
      .default(DEFAULT_AGENT_MAX_STEPS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    maxConcurrentTurns: z
      .number()
      .int()
      .min(MIN_AGENT_MAX_CONCURRENT_TURNS)
      .max(MAX_AGENT_MAX_CONCURRENT_TURNS)
      .default(DEFAULT_AGENT_MAX_CONCURRENT_TURNS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    defaultTemperature: z
      .number()
      .min(MIN_AGENT_TEMPERATURE)
      .max(MAX_AGENT_TEMPERATURE)
      .default(DEFAULT_AGENT_TEMPERATURE)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    approvalTimeoutMs: z
      .number()
      .int()
      .min(MIN_AGENT_APPROVAL_TIMEOUT_MS)
      .default(DEFAULT_AGENT_APPROVAL_TIMEOUT_MS)
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L0_HOT_READ })

/** Zod v4 schema for a single declarative plugin entry (`elysia.config.json#entries[i]`). */
export const ConfigEntrySchema = z
  .object({
    id: z.string().regex(ENTRY_ID_PATTERN).meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    plugin: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    enabled: z.boolean().meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    required: z.boolean().default(false).meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    group: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    when: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .superRefine((expression, validationCtx) => {
        try {
          compileWhenExpression(expression)
        } catch (error: unknown) {
          if (error instanceof WhenEvalError) {
            validationCtx.addIssue({
              code: 'custom',
              message: `Invalid "when" expression: ${error.reason}`,
            })
            return
          }
          throw error
        }
      })
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    filter: z
      .union([z.string().min(MIN_NON_EMPTY_LENGTH), z.record(z.string(), z.unknown())])
      .optional()
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
    config: z
      .record(z.string(), z.unknown())
      .default(() => ({}))
      .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
  })
  .strict()
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

const ConfigEntriesSchema = z
  .array(ConfigEntrySchema)
  .default(() => [])
  .superRefine((entries, validationCtx) => {
    const seenIds = new Set<string>()
    for (const [index, entry] of entries.entries()) {
      if (seenIds.has(entry.id)) {
        validationCtx.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: `Duplicate entry id "${entry.id}"`,
        })
        continue
      }
      seenIds.add(entry.id)
    }
  })
  .meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })

/**
 * Authoritative seven-key `.strict()` Zod v4 schema for `elysia.config.json`.
 *
 * All nested objects use `.prefault({})` per Zod v4 conventions, sensitive fields
 * carry `.meta({ secret: true })`, and every branch declares its `reloadTier`.
 */
export const ElysiaRootConfigSchema = z
  .object({
    $schema: z
      .string()
      .min(MIN_NON_EMPTY_LENGTH)
      .optional()
      .meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    schemaVersion: z
      .literal(SCHEMA_VERSION_CURRENT)
      .default(SCHEMA_VERSION_CURRENT)
      .meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
    runtime: RuntimeConfigSchema.prefault({}),
    database: DatabaseConfigSchema.prefault({}),
    webui: WebuiConfigSchema.prefault({}),
    agent: AgentGlobalConfigSchema.prefault({}),
    entries: ConfigEntriesSchema,
  })
  .strict() satisfies z.ZodType<ElysiaRootConfig>

interface IntrospectableZodNode {
  readonly def: {
    readonly type: string
    readonly innerType?: IntrospectableZodNode
    readonly element?: IntrospectableZodNode
    readonly shape?: Readonly<Record<string, IntrospectableZodNode>>
  }
  meta?: () => Record<string, unknown> | undefined
}

function readNodeFieldMeta(node: IntrospectableZodNode): ConfigFieldMeta {
  const rawMeta = node.meta?.()
  if (!rawMeta) return {}
  return {
    secret: rawMeta.secret === true ? true : undefined,
    reloadTier: isHotReloadLevel(rawMeta.reloadTier) ? rawMeta.reloadTier : undefined,
    description: typeof rawMeta.description === 'string' ? rawMeta.description : undefined,
  }
}

function isHotReloadLevel(value: unknown): value is HotReloadLevel {
  return (
    value === HotReloadLevel.L0_HOT_READ ||
    value === HotReloadLevel.L1_SUBTREE_RELOAD ||
    value === HotReloadLevel.L2_PROCESS_RESTART
  )
}

function mergeFieldMeta(parentMeta: ConfigFieldMeta, childMeta: ConfigFieldMeta): ConfigFieldMeta {
  return {
    secret: parentMeta.secret || childMeta.secret ? true : undefined,
    reloadTier: childMeta.reloadTier ?? parentMeta.reloadTier,
    description: childMeta.description ?? parentMeta.description,
  }
}

function unwrapSchemaNode(
  node: IntrospectableZodNode,
  accumulatedMeta: ConfigFieldMeta,
): { readonly node: IntrospectableZodNode; readonly meta: ConfigFieldMeta } {
  let current = node
  let merged = mergeFieldMeta(accumulatedMeta, readNodeFieldMeta(current))

  while (WRAPPED_SCHEMA_TYPES.has(current.def.type) && current.def.innerType) {
    current = current.def.innerType
    merged = mergeFieldMeta(merged, readNodeFieldMeta(current))
  }

  return { node: current, meta: merged }
}

/**
 * Resolve the merged `.meta({ secret, reloadTier, description })` metadata for a JSON Path
 * by walking {@link ElysiaRootConfigSchema} (or a supplied Zod v4 schema).
 *
 * @param segments - Path segments such as `['database', 'url']` or `['webui', 'auth', 'adminToken']`.
 * @param rootSchema - Optional Zod v4 schema root; defaults to {@link ElysiaRootConfigSchema}.
 * @returns Merged field metadata with the most specific `reloadTier` and cumulative `secret` flag.
 */
export function resolveConfigFieldMeta(
  segments: JsonPath,
  rootSchema: z.ZodType = ElysiaRootConfigSchema,
): ConfigFieldMeta {
  let step = unwrapSchemaNode(rootSchema as unknown as IntrospectableZodNode, {})

  for (const segment of segments) {
    if (
      step.node.def.type === OBJECT_SCHEMA_TYPE &&
      step.node.def.shape &&
      typeof segment === 'string'
    ) {
      const child = step.node.def.shape[segment]
      if (!child) break
      step = unwrapSchemaNode(child, step.meta)
      continue
    }
    if (step.node.def.type === ARRAY_SCHEMA_TYPE && step.node.def.element) {
      step = unwrapSchemaNode(step.node.def.element, step.meta)
      continue
    }
    break
  }

  return step.meta
}

/**
 * Determine whether a JSON Path targets a field annotated with `.meta({ secret: true })`.
 *
 * @param segments - Path segments within the configuration tree.
 * @param rootSchema - Optional Zod v4 schema root; defaults to {@link ElysiaRootConfigSchema}.
 * @returns `true` if the field or an ancestor is marked as secret.
 */
export function isSecretConfigPath(
  segments: JsonPath,
  rootSchema: z.ZodType = ElysiaRootConfigSchema,
): boolean {
  return resolveConfigFieldMeta(segments, rootSchema).secret === true
}

function visitSecretPaths(
  node: IntrospectableZodNode,
  prefix: readonly string[],
  collected: (readonly string[])[],
): void {
  const unwrapped = unwrapSchemaNode(node, {})
  if (unwrapped.meta.secret) {
    collected.push(prefix)
    return
  }
  if (unwrapped.node.def.type !== OBJECT_SCHEMA_TYPE || !unwrapped.node.def.shape) {
    return
  }
  for (const [key, childNode] of Object.entries(unwrapped.node.def.shape)) {
    visitSecretPaths(childNode, [...prefix, key], collected)
  }
}

/**
 * Discover all field paths marked with `.meta({ secret: true })` inside a Zod v4 schema.
 *
 * @param rootSchema - Optional Zod v4 schema root; defaults to {@link ElysiaRootConfigSchema}.
 * @returns Array of segment paths for every sensitive field declared in the schema.
 */
export function collectSchemaSecretPaths(
  rootSchema: z.ZodType = ElysiaRootConfigSchema,
): readonly (readonly string[])[] {
  const collected: (readonly string[])[] = []
  visitSecretPaths(rootSchema as unknown as IntrospectableZodNode, [], collected)
  return collected
}
