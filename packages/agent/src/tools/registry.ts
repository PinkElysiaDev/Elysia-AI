import { type Context, type Disposable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'
import type { LlmToolDefinition } from '../llm/types.ts'
import {
  type ToolEntry,
  type ToolEntryMetadata,
  ToolErrorCode,
  type ToolListFilter,
} from './types.ts'

/** Valid tool name syntax supporting namespaced core, command, and MCP tools. */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

/** HTTP status for malformed tool registration names or schemas. */
const HTTP_STATUS_BAD_REQUEST = 400

/** HTTP status for duplicate tool name conflicts. */
const HTTP_STATUS_CONFLICT = 409

/** Cordis effect label prefix attached to caller-scoped tool registrations. */
const TOOL_EFFECT_LABEL_PREFIX = 'agent:tool:'

/** Zod v4 `toJSONSchema` fallback mode for non-JSON-native schema nodes. */
const JSON_SCHEMA_UNREPRESENTABLE_MODE = 'any' as const

/** Top-level meta-schema key stripped from projected tool input schemas. */
const JSON_SCHEMA_META_KEY = '$schema'

interface RegisteredToolRecord {
  readonly entry: ToolEntry
  readonly metadata: ToolEntryMetadata
  readonly definition: LlmToolDefinition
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

function isToolVisibleForFilter(entry: ToolEntry, filter?: ToolListFilter): boolean {
  if (!entry.deferred || filter?.includeDeferred) {
    return true
  }
  return filter?.activatedToolNames?.has(entry.name) === true
}

/**
 * Authoritative registry managing Zod-validated Agent tools, JSON Schema projections,
 * duplicate-name conflict protection, and automatic `ctx.effect` unregistration.
 */
export class ToolRegistry {
  private readonly records = new Map<string, RegisteredToolRecord>()

  /** Total number of currently registered tools. */
  get size(): number {
    return this.records.size
  }

  /**
   * Register a tool entry and optionally bind its unregistration to a Cordis caller context.
   *
   * Rejects duplicate names rather than silently overwriting existing tools.
   *
   * @param entry - Tool specification including Zod schema and execution handler.
   * @param ownerCtx - Optional caller Cordis {@link Context}; when provided, unloads auto-dispose the tool.
   * @returns Idempotent {@link Disposable} unregistering the tool immediately.
   * @throws {ElysiaError} With `TOOL_DUPLICATE_NAME` (409) when `entry.name` is already registered.
   */
  register<TInput, TResolved = TInput>(
    entry: ToolEntry<TInput, TResolved>,
    ownerCtx?: Context,
  ): Disposable {
    assertValidToolName(entry.name)
    assertValidOptionalTimeout(entry.timeoutMs, entry.name)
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
      if (isToolVisibleForFilter(record.entry, filter)) {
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
      if (isToolVisibleForFilter(record.entry, filter)) {
        definitions.push(record.definition)
      }
    }
    return Object.freeze(definitions)
  }

  /**
   * Remove all registered tool entries during service teardown.
   */
  clear(): void {
    this.records.clear()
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
      }
    }

    if (!ownerCtx) {
      this.records.set(toolName, record)
      return removeRecord
    }

    const disposeEffect = ownerCtx.effect(() => {
      this.records.set(toolName, record)
      return removeRecord
    }, `${TOOL_EFFECT_LABEL_PREFIX}${toolName}`)
    return () => {
      removeRecord()
      disposeEffect()
    }
  }
}

/**
 * Create a fresh {@link ToolRegistry} instance.
 *
 * @returns Newly initialized {@link ToolRegistry}.
 */
export function createToolRegistry(): ToolRegistry {
  return new ToolRegistry()
}
