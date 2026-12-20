import type {
  ControlPlaneFiberStatus,
  ControlPlaneLogLevel,
  ControlPlaneRuleScopeType,
} from '@elysia-ai/webui/contracts'
import type { LunarTone } from '../components/ui/index.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  RpcClientError,
} from './rpc-client.ts'

const HTTP_STATUS_NOT_FOUND = 404
const RPC_UNAVAILABLE_ERROR_MESSAGE = 'RPC client unavailable'

/** Shared bordered badge and alert tone utility classes backed by Studio CSS tokens. */
export const STUDIO_TONE_CLASSES = {
  ok: 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]',
  info: 'border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]',
  warn: 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]',
  danger:
    'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]',
  accent:
    'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]',
  muted:
    'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]',
  secondary:
    'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)]',
} as const

/** Localized display metadata for plugin runtime execution statuses. */
export interface EntryStatusDisplayMeta {
  readonly label: string
  readonly tone: LunarTone
  readonly textClass: string
}

/** Shared Chinese label, diamond tone, and text color mapping for plugin entry states. */
export const ENTRY_STATUS_META: Readonly<Record<ControlPlaneFiberStatus, EntryStatusDisplayMeta>> =
  {
    active: { label: '运行中', tone: 'ok', textClass: 'text-[var(--studio-ok)]' },
    pending: { label: '等待依赖', tone: 'warn', textClass: 'text-[var(--studio-warn)]' },
    loading: { label: '加载中', tone: 'accent', textClass: 'text-[var(--studio-info)]' },
    failed: { label: '启动失败', tone: 'danger', textClass: 'text-[var(--studio-danger)]' },
    unloading: { label: '卸载中', tone: 'warn', textClass: 'text-[var(--studio-warn)]' },
    disposed: { label: '已停用', tone: 'idle', textClass: 'text-[var(--studio-ink-muted)]' },
  }

/** Localized display metadata for structured runtime log levels. */
export interface LogLevelDisplayMeta {
  readonly label: string
  readonly tone: LunarTone
  readonly textClass: string
}

/** Shared Chinese label, diamond tone, and text color mapping for log levels. */
export const LOG_LEVEL_META: Readonly<Record<ControlPlaneLogLevel, LogLevelDisplayMeta>> = {
  trace: { label: '追踪', tone: 'idle', textClass: 'text-[var(--studio-ink-muted)]' },
  debug: { label: '调试', tone: 'idle', textClass: 'text-[var(--studio-ink-muted)]' },
  info: { label: '信息', tone: 'accent', textClass: 'text-[var(--studio-info)]' },
  warn: { label: '警告', tone: 'warn', textClass: 'text-[var(--studio-warn)]' },
  error: { label: '错误', tone: 'danger', textClass: 'text-[var(--studio-danger)]' },
  fatal: { label: '致命', tone: 'pulse', textClass: 'text-[var(--studio-danger)]' },
}

/** Ordered select options for structured log levels (`trace` through `fatal`). */
export const LOG_LEVEL_OPTIONS: readonly {
  readonly value: ControlPlaneLogLevel
  readonly label: string
}[] = (Object.entries(LOG_LEVEL_META) as [ControlPlaneLogLevel, LogLevelDisplayMeta][]).map(
  ([value, meta]) => ({ value, label: meta.label }),
)

/** Shared Chinese labels for rule and policy scope types. */
export const RULE_SCOPE_LABELS: Readonly<Record<ControlPlaneRuleScopeType, string>> = {
  global: '全局',
  platform: '平台',
  guild: '群组',
  channel: '频道',
}

/** Ordered select options for rule and policy scope types derived from {@link RULE_SCOPE_LABELS}. */
export const RULE_SCOPE_OPTIONS: readonly {
  readonly value: ControlPlaneRuleScopeType
  readonly label: string
}[] = buildLabeledOptions(RULE_SCOPE_LABELS)

/**
 * Derive an ordered `{ value, label }` option list from a typed label record so select
 * menus and row badges never duplicate enum-to-Chinese mappings.
 *
 * @param labels - Exhaustive record mapping wire enum keys to Chinese labels.
 * @returns Array of option descriptors preserving key insertion order.
 */
export function buildLabeledOptions<TKey extends string>(
  labels: Readonly<Record<TKey, string>>,
): readonly { readonly value: TKey; readonly label: string }[] {
  return (Object.entries(labels) as [TKey, string][]).map(([value, label]) => ({
    value,
    label,
  }))
}

/**
 * Extract a non-empty user-facing error message from an unknown thrown value.
 *
 * @param error - Unknown error caught from an RPC call or UI handler.
 * @param fallbackMessage - Localized fallback string when no readable message exists.
 * @returns Readable error message suitable for alerts or toasts.
 */
export function extractErrorMessage(error: unknown, fallbackMessage: string): string {
  if (error instanceof RpcClientError && error.message.length > 0) {
    return error.message
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message
  }
  return fallbackMessage
}

/**
 * Determine whether an optional control-plane plugin service is offline or not mounted (503 / 404).
 *
 * @param error - Query or mutation error returned by the RPC client.
 * @returns `true` when the error represents an unavailable or unmounted service.
 */
export function isOptionalServiceUnavailable(error: unknown): boolean {
  return (
    isServiceUnavailableError(error) ||
    (error instanceof RpcClientError && error.status === HTTP_STATUS_NOT_FOUND)
  )
}

/**
 * Narrow an optional RPC client reference before issuing a request inside TanStack Query hooks.
 *
 * @param rpcClient - Optional RPC client instance passed via component props.
 * @returns Defined RPC client instance.
 * @throws When no RPC client has been provided.
 */
export function requireRpcClient(
  rpcClient: ControlPlaneRpcClient | undefined,
): ControlPlaneRpcClient {
  if (!rpcClient) throw new Error(RPC_UNAVAILABLE_ERROR_MESSAGE)
  return rpcClient
}
