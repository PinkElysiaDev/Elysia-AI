import { type Context, type Disposable, ElysiaError, ErrorDomain, Service } from '@elysia-ai/kernel'
import { z } from 'zod'
import type { LlmToolDefinition } from '../llm/types.ts'
import {
  type ToolEntry,
  type ToolEntryMetadata,
  ToolErrorCode,
  type ToolFilterContext,
  type ToolListFilter,
  type ToolRegistryChangeEvent,
  type ToolRegistryChangeListener,
} from './types.ts'

/** Valid tool name syntax supporting namespaced core, command, and MCP tools. */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

/** HTTP status for malformed tool registration names or schemas. */
const HTTP_STATUS_BAD_REQUEST = 400

/** HTTP status for unauthorized reserved-namespace tool registrations. */
const HTTP_STATUS_FORBIDDEN = 403

/** HTTP status for duplicate tool name conflicts. */
const HTTP_STATUS_CONFLICT = 409

/** Cordis effect label prefix attached to caller-scoped tool registrations. */
const TOOL_EFFECT_LABEL_PREFIX = 'agent:tool:'

/** Canonical prefix reserved for official `@elysia-ai/tools-core` built-in tools. */
const CORE_TOOL_NAMESPACE_PREFIX = 'core.' as const

/** Canonical prefix reserved for official `@elysia-ai/plugin-mcp` tools. */
const MCP_TOOL_NAMESPACE_PREFIX = 'mcp__' as const

/** Canonical regex governing raw MCP tool names (shared with `@elysia-ai/plugin-mcp`). */
export const MCP_RAW_TOOL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/

/** Strict two-segment MCP tool identifier shape (`mcp__<serverId>__<toolName>`), enforcing 1..32 char serverId with no `__` or trailing `_`. */
export const MCP_QUALIFIED_TOOL_NAME_PATTERN =
  /^mcp__[a-z0-9](?:[a-z0-9-]|_(?!_)){0,31}(?<!_)__[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/

/** Canonical Cordis service key exclusively provided by `@elysia-ai/plugin-mcp`. */
const MCP_SERVICE_PROVIDE_KEY = 'mcp' as const

/** Canonical plugin name declared by `@elysia-ai/tools-core`. */
const TRUSTED_CORE_TOOLS_PLUGIN_NAME = 'tools-core'

/** Canonical runtime names declared by `@elysia-ai/plugin-mcp`. */
const TRUSTED_MCP_PLUGIN_NAMES: ReadonlySet<string> = new Set([
  'mcp',
  'McpPluginService',
  'ConfiguredMcpPluginService',
])

/** Required Cordis service key declared by `@elysia-ai/tools-core` and `@elysia-ai/plugin-mcp`. */
const AGENT_SERVICE_INJECT_KEY = 'agent'

/** Reserved tool name prefixes restricted to trusted built-in subsystems. */
export const RESERVED_TOOL_NAMESPACE_PREFIXES = Object.freeze([
  CORE_TOOL_NAMESPACE_PREFIX,
  MCP_TOOL_NAMESPACE_PREFIX,
  'skill.',
  'subagent.',
] as const)

/** Reserved exact built-in tool names restricted to trusted agent subsystems. */
export const RESERVED_TOOL_EXACT_NAMES = Object.freeze(['tool_search'] as const)

/** Union of all reserved tool namespace prefixes and exact names guarded by {@link ToolRegistry}. */
export type ReservedToolNamespace =
  | (typeof RESERVED_TOOL_NAMESPACE_PREFIXES)[number]
  | (typeof RESERVED_TOOL_EXACT_NAMES)[number]

/** Canonical built-in `core.*` tool names authorized for `@elysia-ai/tools-core`. */
const TRUSTED_CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'core.get_time',
  'core.web_fetch',
  'core.runtime_status',
  'core.memory_recall',
  'core.memory_save',
  'core.spill_read',
  'core.exec',
])

/** Unforgeable private symbol backing internal reserved-namespace registration grants. */
const INTERNAL_NAMESPACE_GRANT_SYMBOL: unique symbol = Symbol(
  'elysia.agent.internalToolNamespaceGrant',
)

/**
 * Unforgeable internal capability grant authorizing registration under specific reserved tool
 * namespaces (`core.`, `mcp__`, `skill.`, `subagent.`, `tool_search`).
 *
 * Intentionally omitted from the `@elysia-ai/agent` root export surface so external packages
 * and third-party plugins cannot import or forge reserved-namespace credentials (Red Line 5).
 */
export interface ToolNamespaceGrant {
  /** Authorized reserved namespaces granted to the holding internal subsystem. */
  readonly [INTERNAL_NAMESPACE_GRANT_SYMBOL]: ReadonlySet<ReservedToolNamespace>
}

/**
 * Configuration options accepted by {@link ToolRegistry} and {@link createToolRegistry}.
 */
export interface ToolRegistryOptions {
  /**
   * When `true` (used by `AgentService`), enforces reserved namespace authorization even when
   * `ownerCtx` is omitted so no caller can register reserved names without an explicit grant.
   */
  readonly shouldEnforceReservedNamespaces?: boolean
  /**
   * Optional scope predicate invoked when `ToolListFilter.filterContext` is supplied and a tool
   * has a captured `ownerCtx`. Returns `false` to exclude the tool from the active turn.
   */
  readonly matchesFilterContext?: (ownerCtx: Context, filterContext: ToolFilterContext) => boolean
}

/**
 * Optional internal registration options accepted by {@link ToolRegistry.register}.
 */
export interface ToolRegisterOptions {
  /** Unforgeable internal capability grant minted via {@link createToolNamespaceGrant}. */
  readonly namespaceGrant?: ToolNamespaceGrant
}

/**
 * Mint an unforgeable internal capability grant authorizing registration under the specified
 * reserved tool namespaces.
 *
 * @param namespaces - Reserved namespace prefixes or exact names granted to the caller.
 * @returns Frozen {@link ToolNamespaceGrant}.
 */
export function createToolNamespaceGrant(
  namespaces: readonly ReservedToolNamespace[],
): ToolNamespaceGrant {
  return Object.freeze({
    [INTERNAL_NAMESPACE_GRANT_SYMBOL]: new Set<ReservedToolNamespace>(namespaces),
  })
}

/** Zod v4 `toJSONSchema` fallback mode for non-JSON-native schema nodes. */
const JSON_SCHEMA_UNREPRESENTABLE_MODE = 'any' as const

/** Top-level meta-schema key stripped from projected tool input schemas. */
const JSON_SCHEMA_META_KEY = '$schema'

interface RegisteredToolRecord {
  readonly entry: ToolEntry
  readonly metadata: ToolEntryMetadata
  readonly definition: LlmToolDefinition
  readonly ownerCtx?: Context
}

const MIN_TOOL_TIMEOUT_MS = 1

function assertValidToolName(name: string): void {
  if (TOOL_NAME_PATTERN.test(name)) {
    return
  }
  throw new ElysiaError({
    code: ToolErrorCode.INVALID_INPUT,
    domain: ErrorDomain.TOOL,
    message: `Invalid tool name "${name}": must match ${TOOL_NAME_PATTERN.source}`,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details: { toolName: name },
  })
}

function matchReservedToolNamespace(toolName: string): ReservedToolNamespace | null {
  const lowerName = toolName.toLowerCase()
  for (const exactName of RESERVED_TOOL_EXACT_NAMES) {
    if (lowerName === exactName) return exactName
  }
  for (const prefix of RESERVED_TOOL_NAMESPACE_PREFIXES) {
    if (lowerName.startsWith(prefix)) return prefix
  }
  return null
}

function isTrustedCoreToolsContext(toolName: string, ownerCtx: Context): boolean {
  if (!TRUSTED_CORE_TOOL_NAMES.has(toolName)) {
    return false
  }
  const runtime = ownerCtx.fiber.runtime
  if (runtime?.name !== TRUSTED_CORE_TOOLS_PLUGIN_NAME || runtime.Config === undefined) {
    return false
  }
  return AGENT_SERVICE_INJECT_KEY in ownerCtx.fiber.inject
}

function isTrustedMcpPluginContext(toolName: string, ownerCtx: Context): boolean {
  if (!MCP_QUALIFIED_TOOL_NAME_PATTERN.test(toolName)) {
    return false
  }
  const runtime = ownerCtx.fiber.runtime as unknown as
    | {
        readonly name?: string
        readonly Config?: unknown
        readonly callback?: (abstract new (
          ...args: never[]
        ) => unknown) & {
          readonly provide?: unknown
        }
      }
    | null
    | undefined
  if (
    runtime?.name === undefined ||
    !TRUSTED_MCP_PLUGIN_NAMES.has(runtime.name) ||
    runtime.Config === undefined
  ) {
    return false
  }
  if (!(AGENT_SERVICE_INJECT_KEY in ownerCtx.fiber.inject)) {
    return false
  }
  // Require the caller to be a genuine Cordis `Service` class providing `ctx.mcp`
  // (Cordis enforces unique service providers, blocking plain third-party plugins named 'mcp').
  const ctor = runtime.callback
  return (
    typeof ctor === 'function' &&
    ctor.prototype instanceof Service &&
    ctor.provide === MCP_SERVICE_PROVIDE_KEY
  )
}

function assertValidOptionalTimeout(timeoutMs: number | undefined, toolName: string): void {
  if (timeoutMs === undefined) return
  if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TOOL_TIMEOUT_MS) {
    throw new ElysiaError({
      code: ToolErrorCode.INVALID_INPUT,
      domain: ErrorDomain.TOOL,
      message: `Tool "${toolName}" timeoutMs must be a positive finite number`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { toolName, timeoutMs },
    })
  }
}

function toToolEntryMetadata(entry: ToolEntry): ToolEntryMetadata {
  const { execute: _execute, resolveInput: _resolveInput, ...metadata } = entry
  return Object.freeze({
    ...metadata,
    /* check-capabilities: dynamic */
    requiredCapabilities: Object.freeze([...metadata.requiredCapabilities]),
    requiredSkills: metadata.requiredSkills
      ? Object.freeze([...metadata.requiredSkills])
      : undefined,
    tags: metadata.tags ? Object.freeze([...metadata.tags]) : undefined,
  })
}

/**
 * Project a Zod v4 schema into a provider-neutral JSON Schema object suitable for LLM tool specs.
 *
 * Strips the `$schema` draft URI header to maximize compatibility across model providers.
 *
 * @param schema - Synchronous Zod v4 input schema declared on a {@link ToolEntry}.
 * @returns Frozen JSON Schema record.
 */
export function projectZodInputSchema(schema: z.ZodType): Readonly<Record<string, unknown>> {
  const rawSchema = z.toJSONSchema(schema, {
    unrepresentable: JSON_SCHEMA_UNREPRESENTABLE_MODE,
  }) as Record<string, unknown>

  const projected: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawSchema)) {
    if (key === JSON_SCHEMA_META_KEY) continue
    projected[key] = value
  }
  return Object.freeze(projected)
}

function isToolVisibleForFilter(
  record: RegisteredToolRecord,
  filter: ToolListFilter | undefined,
  matchesFilterContext:
    | ((ownerCtx: Context, filterContext: ToolFilterContext) => boolean)
    | undefined,
): boolean {
  const isDeferredAllowed =
    !record.entry.deferred ||
    Boolean(filter?.includeDeferred) ||
    filter?.activatedToolNames?.has(record.entry.name) === true
  if (!isDeferredAllowed) return false
  if (
    filter?.filterContext !== undefined &&
    record.ownerCtx !== undefined &&
    matchesFilterContext !== undefined
  ) {
    return matchesFilterContext(record.ownerCtx, filter.filterContext)
  }
  return true
}

/**
 * Authoritative registry managing Zod-validated Agent tools, JSON Schema projections,
 * duplicate-name conflict protection, and automatic `ctx.effect` unregistration.
 */
export class ToolRegistry {
  private readonly records = new Map<string, RegisteredToolRecord>()
  private readonly changeListeners = new Set<ToolRegistryChangeListener>()
  private readonly shouldEnforceReservedNamespaces: boolean
  private readonly matchesFilterContext:
    | ((ownerCtx: Context, filterContext: ToolFilterContext) => boolean)
    | undefined

  /**
   * Construct a {@link ToolRegistry}.
   *
   * @param options - Optional strict reserved-namespace enforcement flag.
   */
  constructor(options?: ToolRegistryOptions) {
    this.shouldEnforceReservedNamespaces = options?.shouldEnforceReservedNamespaces === true
    this.matchesFilterContext = options?.matchesFilterContext
  }

  /** Total number of currently registered tools. */
  get size(): number {
    return this.records.size
  }

  /**
   * Register a tool entry and optionally bind its unregistration to a Cordis caller context.
   *
   * Enforces reserved namespace protection (`core.`, `mcp__`, `skill.`, `subagent.`,
   * `tool_search`) before rejecting duplicate names so unauthorized hijacking fails with `403`.
   *
   * @param entry - Tool specification including Zod schema and execution handler.
   * @param ownerCtx - Optional caller Cordis {@link Context}; when provided, unloads auto-dispose the tool.
   * @param options - Optional internal registration options carrying a {@link ToolNamespaceGrant}.
   * @returns Idempotent {@link Disposable} unregistering the tool immediately.
   * @throws {ElysiaError} With `TOOL_GUARD_DENIED` (403) when registering a reserved namespace without authority.
   * @throws {ElysiaError} With `TOOL_DUPLICATE_NAME` (409) when `entry.name` is already registered.
   */
  register<TInput, TResolved = TInput>(
    entry: ToolEntry<TInput, TResolved>,
    ownerCtx?: Context,
    options?: ToolRegisterOptions,
  ): Disposable {
    assertValidToolName(entry.name)
    assertValidOptionalTimeout(entry.timeoutMs, entry.name)
    this.assertReservedNamespaceAllowed(entry.name, ownerCtx, options)
    if (this.records.has(entry.name)) {
      throw new ElysiaError({
        code: ToolErrorCode.DUPLICATE_NAME,
        domain: ErrorDomain.TOOL,
        message: `Tool "${entry.name}" is already registered; silent overwrite is forbidden`,
        httpStatus: HTTP_STATUS_CONFLICT,
        details: { toolName: entry.name },
      })
    }

    const erasedEntry = entry as unknown as ToolEntry
    const record: RegisteredToolRecord = {
      entry: erasedEntry,
      metadata: toToolEntryMetadata(erasedEntry),
      definition: Object.freeze({
        name: erasedEntry.name,
        description: erasedEntry.description,
        inputSchema: projectZodInputSchema(erasedEntry.inputSchema),
      }),
      ownerCtx,
    }

    return this.createScopedDisposeHandle(entry.name, record, ownerCtx)
  }

  /**
   * Look up a registered {@link ToolEntry} by exact tool name.
   *
   * @param name - Exact registered tool name.
   * @returns Matching tool entry or `undefined` when not registered.
   */
  get(name: string): ToolEntry | undefined {
    return this.records.get(name)?.entry
  }

  /**
   * Look up the cached frozen {@link ToolEntryMetadata} for a registered tool.
   *
   * @param name - Exact registered tool name.
   * @returns Frozen tool metadata or `undefined` when not registered.
   */
  getMetadata(name: string): ToolEntryMetadata | undefined {
    return this.records.get(name)?.metadata
  }

  /**
   * Look up the captured Cordis caller {@link Context} for a registered tool.
   *
   * @param name - Exact registered tool name.
   * @returns Captured owner context or `undefined` when unregistered or registered without context.
   */
  getOwnerContext(name: string): Context | undefined {
    return this.records.get(name)?.ownerCtx
  }

  /**
   * Check whether a tool with the given exact name is currently registered.
   *
   * @param name - Exact tool name to test.
   * @returns `true` if registered.
   */
  has(name: string): boolean {
    return this.records.has(name)
  }

  /**
   * Return read-only metadata snapshots for registered tools matching `filter`.
   *
   * @param filter - Optional visibility filter controlling deferred tool inclusion.
   * @returns Frozen list of {@link ToolEntryMetadata} snapshots.
   */
  list(filter?: ToolListFilter): readonly ToolEntryMetadata[] {
    const visible: ToolEntryMetadata[] = []
    for (const record of this.records.values()) {
      if (isToolVisibleForFilter(record, filter, this.matchesFilterContext)) {
        visible.push(record.metadata)
      }
    }
    return Object.freeze(visible)
  }

  /**
   * Project matching registered tools into provider-neutral {@link LlmToolDefinition} objects.
   *
   * @param filter - Optional visibility filter controlling deferred tool inclusion.
   * @returns Frozen array of LLM tool definitions with pre-compiled JSON Schemas.
   */
  toLlmDefinitions(filter?: ToolListFilter): readonly LlmToolDefinition[] {
    const definitions: LlmToolDefinition[] = []
    for (const record of this.records.values()) {
      if (isToolVisibleForFilter(record, filter, this.matchesFilterContext)) {
        definitions.push(record.definition)
      }
    }
    return Object.freeze(definitions)
  }

  /**
   * Subscribe to dynamic tool addition and removal notifications.
   *
   * @param listener - Callback invoked whenever a tool is registered or removed.
   * @returns Idempotent {@link Disposable} detaching the listener.
   */
  onChange(listener: ToolRegistryChangeListener): Disposable {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  /**
   * Remove all registered tool entries during service teardown.
   */
  clear(): void {
    const removed = [...this.records.values()]
    this.records.clear()
    for (const record of removed) {
      this.notifyChange({ kind: 'removed', metadata: record.metadata })
    }
  }

  private assertReservedNamespaceAllowed(
    toolName: string,
    ownerCtx?: Context,
    options?: ToolRegisterOptions,
  ): void {
    const matchedNamespace = matchReservedToolNamespace(toolName)
    if (matchedNamespace === null) return

    const grantedNamespaces = options?.namespaceGrant?.[INTERNAL_NAMESPACE_GRANT_SYMBOL]
    if (grantedNamespaces?.has(matchedNamespace)) return

    if (
      ownerCtx !== undefined &&
      ((matchedNamespace === CORE_TOOL_NAMESPACE_PREFIX &&
        isTrustedCoreToolsContext(toolName, ownerCtx)) ||
        (matchedNamespace === MCP_TOOL_NAMESPACE_PREFIX &&
          isTrustedMcpPluginContext(toolName, ownerCtx)))
    ) {
      return
    }

    if (ownerCtx === undefined && !this.shouldEnforceReservedNamespaces) {
      return
    }

    throw new ElysiaError({
      code: ToolErrorCode.GUARD_DENIED,
      domain: ErrorDomain.TOOL,
      message: `Tool "${toolName}" uses reserved namespace "${matchedNamespace}" without trusted registration authority`,
      httpStatus: HTTP_STATUS_FORBIDDEN,
      retryable: false,
      details: { toolName, reservedNamespace: matchedNamespace },
    })
  }

  private createScopedDisposeHandle(
    toolName: string,
    record: RegisteredToolRecord,
    ownerCtx?: Context,
  ): Disposable {
    let isDisposed = false
    const removeRecord = (): void => {
      if (isDisposed) return
      isDisposed = true
      if (this.records.get(toolName) === record) {
        this.records.delete(toolName)
        this.notifyChange({ kind: 'removed', metadata: record.metadata })
      }
    }

    if (!ownerCtx) {
      this.records.set(toolName, record)
      this.notifyChange({ kind: 'added', metadata: record.metadata })
      return removeRecord
    }

    const disposeEffect = ownerCtx.effect(() => {
      this.records.set(toolName, record)
      this.notifyChange({ kind: 'added', metadata: record.metadata })
      return removeRecord
    }, `${TOOL_EFFECT_LABEL_PREFIX}${toolName}`)
    return () => {
      removeRecord()
      disposeEffect()
    }
  }

  private notifyChange(event: ToolRegistryChangeEvent): void {
    const frozenEvent = Object.freeze(event)
    for (const listener of [...this.changeListeners]) {
      try {
        listener(frozenEvent)
      } catch {
        // Isolate observer errors so tool registration/teardown remains atomic.
      }
    }
  }
}

/**
 * Create a fresh {@link ToolRegistry} instance.
 *
 * @param options - Optional registry configuration such as strict reserved-namespace enforcement.
 * @returns Newly initialized {@link ToolRegistry}.
 */
export function createToolRegistry(options?: ToolRegistryOptions): ToolRegistry {
  return new ToolRegistry(options)
}
