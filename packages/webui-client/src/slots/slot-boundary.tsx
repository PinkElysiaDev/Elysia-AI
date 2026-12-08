import { Component, type ErrorInfo, type JSX, type ReactNode, useSyncExternalStore } from 'react'
import {
  defaultSlotRegistry,
  type SlotAbdicationRecord,
  type SlotContext,
  type SlotCoreRegistry,
  type SlotEntry,
  SlotKind,
} from './slot-core.ts'

/** Props accepted by `SlotErrorBoundary`. */
export interface SlotErrorBoundaryProps {
  /** Deterministic entry identifier protected by this boundary. */
  readonly entryId: string
  /** Plugin identifier shown in the degraded inline error capsule. */
  readonly pluginId: string
  /** Callback invoked immediately when the child throws during render. */
  readonly onAbdicate: (entryId: string, error: unknown) => void
  /** Callback invoked when the operator clicks the inline Retry button. */
  readonly onRetry: (entryId: string) => void
  /** Whether to render an inline retry card on failure (`list`/`keyed`) or yield (`single`/`chain`). */
  readonly shouldRenderInlineFallback: boolean
  /** Extension UI subtree isolated by this boundary. */
  readonly children: ReactNode
}

interface SlotErrorBoundaryState {
  readonly hasError: boolean
  readonly errorMessage: string
}

/**
 * Isolated React ErrorBoundary wrapping each `SlotCore` entry.
 * Automatically abdicates crashed extensions without tearing down sibling widgets or host views.
 */
export class SlotErrorBoundary extends Component<SlotErrorBoundaryProps, SlotErrorBoundaryState> {
  override state: SlotErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  }

  static getDerivedStateFromError(error: unknown): SlotErrorBoundaryState {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return { hasError: true, errorMessage }
  }

  override componentDidCatch(error: Error, _errorInfo: ErrorInfo): void {
    this.props.onAbdicate(this.props.entryId, error)
  }

  override componentDidUpdate(prevProps: SlotErrorBoundaryProps): void {
    if (prevProps.entryId !== this.props.entryId && this.state.hasError) {
      this.setState({ hasError: false, errorMessage: '' })
    }
  }

  private readonly retryRender = (): void => {
    this.setState({ hasError: false, errorMessage: '' })
    this.props.onRetry(this.props.entryId)
  }

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children
    }
    if (!this.props.shouldRenderInlineFallback) {
      return null
    }
    return (
      <SlotDegradedCard
        entryId={this.props.entryId}
        pluginId={this.props.pluginId}
        reason={this.state.errorMessage}
        onRetry={this.retryRender}
      />
    )
  }
}

interface SlotDegradedCardProps {
  readonly entryId: string
  readonly pluginId: string
  readonly reason: string
  readonly onRetry: () => void
}

function SlotDegradedCard(props: SlotDegradedCardProps): JSX.Element {
  return (
    <div
      role="alert"
      data-slot-degraded={props.entryId}
      className="flex items-center justify-between gap-3 px-3 py-2 text-xs border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] rounded"
    >
      <div className="min-w-0">
        <div className="font-medium truncate">扩展槽位已降级退位 · {props.pluginId}</div>
        <div className="opacity-85 truncate studio-mono">{props.reason}</div>
      </div>
      <button
        type="button"
        onClick={props.onRetry}
        className="shrink-0 px-2 py-1 text-xs font-medium border border-[var(--studio-danger-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] rounded cursor-pointer"
      >
        重试渲染
      </button>
    </div>
  )
}

/** Props accepted by `SlotHost`. */
export interface SlotHostProps<TPayload = unknown> {
  /** Named target mount point (e.g. `'dashboard.widgets'`, `'chat.composer'`). */
  readonly targetSlot: string
  /** Slot rendering strategy (`single`, `list`, `keyed`, `chain`). */
  readonly kind: SlotKind
  /** Bot-aware scope coordinates of this mount point. */
  readonly context: SlotContext
  /** Exact key for `keyed` slots. */
  readonly matchKey?: string
  /** Domain payload delivered to rendered extension components. */
  readonly payload?: TPayload
  /** Optional custom registry; defaults to `defaultSlotRegistry`. */
  readonly registry?: SlotCoreRegistry
  /** Optional fallback UI rendered when no healthy candidates match. */
  readonly fallback?: ReactNode
  /** Optional container class name. */
  readonly className?: string
}

function renderIsolatedEntry(
  entry: SlotEntry,
  registry: SlotCoreRegistry,
  context: SlotContext,
  payload: unknown,
  shouldRenderInlineFallback: boolean,
): JSX.Element {
  const EntryComponent = entry.component
  return (
    <SlotErrorBoundary
      key={entry.id}
      entryId={entry.id}
      pluginId={entry.pluginId}
      shouldRenderInlineFallback={shouldRenderInlineFallback}
      onAbdicate={(id, error) => registry.abdicate(id, error)}
      onRetry={(id) => registry.resetAbdication(id)}
    >
      <EntryComponent
        context={context}
        payload={payload}
        abdicate={(reason) => registry.abdicate(entry.id, reason ?? 'Voluntary abdication')}
      />
    </SlotErrorBoundary>
  )
}

function renderChainSlot(
  entries: readonly SlotEntry[],
  registry: SlotCoreRegistry,
  context: SlotContext,
  payload: unknown,
  fallback: ReactNode,
  className?: string,
): JSX.Element {
  if (entries.length === 0) {
    return <>{fallback ?? null}</>
  }
  // Render base layer first so its DOM node and React key remain mounted while overlays come and go.
  const bottomUpEntries = [...entries].reverse()
  const topIndex = bottomUpEntries.length - 1
  return (
    <div className={`relative ${className ?? ''}`} data-slot-kind={SlotKind.CHAIN}>
      {bottomUpEntries.map((entry, layerIndex) => {
        const isCoveredByOverlay = layerIndex < topIndex
        const isOverlayLayer = Boolean(entry.overlay) && layerIndex > 0
        return (
          <div
            key={entry.id}
            data-slot-entry={entry.id}
            data-slot-overlay={isOverlayLayer ? 'true' : undefined}
            data-slot-obscured={isCoveredByOverlay ? 'true' : undefined}
            aria-hidden={isCoveredByOverlay || undefined}
            className={isCoveredByOverlay ? 'hidden' : undefined}
          >
            {renderIsolatedEntry(entry, registry, context, payload, false)}
          </div>
        )
      })}
    </div>
  )
}

function renderInlineDegradableSlot(
  entries: readonly SlotEntry[],
  registry: SlotCoreRegistry,
  context: SlotContext,
  payload: unknown,
  kind: SlotKind,
  fallback: ReactNode,
  className?: string,
): JSX.Element {
  if (entries.length === 0) {
    return <>{fallback ?? null}</>
  }
  return (
    <div className={className} data-slot-kind={kind}>
      {entries.map((entry) => {
        const abdication: SlotAbdicationRecord | undefined = registry.getAbdication(entry.id)
        if (abdication) {
          return (
            <SlotDegradedCard
              key={entry.id}
              entryId={entry.id}
              pluginId={entry.pluginId}
              reason={abdication.reason}
              onRetry={() => registry.resetAbdication(entry.id)}
            />
          )
        }
        return renderIsolatedEntry(entry, registry, context, payload, true)
      })}
    </div>
  )
}

/**
 * Host container mounting `SlotCore` extensions for a given `targetSlot`, `kind`, and `context`.
 *
 * @param props - Slot resolution coordinates, payload, and optional fallback.
 * @returns Rendered slot subtree with per-entry error boundaries and overlay draft preservation.
 */
export function SlotHost<TPayload = unknown>(props: SlotHostProps<TPayload>): JSX.Element {
  const registry = props.registry ?? defaultSlotRegistry
  useSyncExternalStore(registry.subscribe, registry.getRevision, registry.getRevision)

  if (props.kind === SlotKind.CHAIN) {
    const resolved = registry.resolve(props.targetSlot, props.kind, props.context, props.matchKey)
    return renderChainSlot(
      resolved,
      registry,
      props.context,
      props.payload,
      props.fallback,
      props.className,
    )
  }

  if (props.kind === SlotKind.SINGLE) {
    const resolved = registry.resolve(props.targetSlot, props.kind, props.context, props.matchKey)
    const primary = resolved[0]
    if (!primary) return <>{props.fallback ?? null}</>
    return (
      <div className={props.className} data-slot-kind={SlotKind.SINGLE}>
        {renderIsolatedEntry(primary, registry, props.context, props.payload, false)}
      </div>
    )
  }

  const candidates = registry.listMatchingEntries(
    props.targetSlot,
    props.kind,
    props.context,
    props.matchKey,
  )
  return renderInlineDegradableSlot(
    candidates,
    registry,
    props.context,
    props.payload,
    props.kind,
    props.fallback,
    props.className,
  )
}
