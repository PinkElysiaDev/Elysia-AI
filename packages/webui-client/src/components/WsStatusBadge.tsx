import { AlertCircle, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { JSX } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { pickTransition, SPRING_WING_UNFOLD } from '../lib/motion.ts'
import { useStudioStore } from '../lib/store.ts'
import {
  BuildUpdateBannerView,
  PendingApprovalButtonView,
  WsReconnectBannerView,
  WsStatusPillView,
} from './shell/StatusViews.tsx'
import { StudioButton } from './ui/index.ts'

const NOTICE_BANNER_HEIGHT_PX = 32

/** Optional Zustand store hook override accepted by isolated Studio status leaf components. */
export interface WsStatusStoreProps {
  /** Custom Zustand store hook (defaults to singleton {@link useStudioStore}). */
  readonly store?: typeof useStudioStore
}

/**
 * Isolated leaf badge subscribing solely to `wsStatus` and `lastSeq` so high-frequency WS frames
 * never trigger re-renders in `App`, `StudioShell`, or active workspace pages.
 *
 * @param props - Optional store override for isolated tests.
 * @returns Borderless WS status indicator.
 */
export function WsStatusBadge(props: WsStatusStoreProps = {}): JSX.Element {
  const useStore = props.store ?? useStudioStore
  const { wsStatus, lastSeq } = useStore(
    useShallow((state) => ({
      wsStatus: state.wsStatus,
      lastSeq: state.lastSeq,
    })),
  )
  return <WsStatusPillView wsStatus={wsStatus} lastSeq={lastSeq} />
}

/**
 * Isolated leaf reconnect banner subscribing solely to `wsStatus` and `nextRetryMs` (never `lastSeq`).
 *
 * @param props - Optional store override and reduced-motion preference.
 * @returns Non-blocking reconnect countdown banner.
 */
export function WsReconnectBanner(
  props: WsStatusStoreProps & { readonly isReducedMotion?: boolean } = {},
): JSX.Element {
  const useStore = props.store ?? useStudioStore
  const reducedMotion = Boolean(useReducedMotion())
  const { wsStatus, nextRetryMs } = useStore(
    useShallow((state) => ({
      wsStatus: state.wsStatus,
      nextRetryMs: state.nextRetryMs,
    })),
  )
  return (
    <WsReconnectBannerView
      wsStatus={wsStatus}
      nextRetryMs={nextRetryMs}
      isReducedMotion={props.isReducedMotion ?? reducedMotion}
    />
  )
}

/**
 * Isolated leaf build-update banner subscribing solely to `hasBuildUpdate`.
 *
 * @param props - User-initiated bundle refresh callback and optional store override.
 * @returns Non-blocking client build-hash update banner.
 */
export function BuildUpdateBanner(
  props: WsStatusStoreProps & {
    readonly onApplyBuildUpdate: () => void
    readonly isReducedMotion?: boolean
  },
): JSX.Element {
  const useStore = props.store ?? useStudioStore
  const reducedMotion = Boolean(useReducedMotion())
  const hasBuildUpdate = useStore((state) => state.hasBuildUpdate)
  return (
    <BuildUpdateBannerView
      hasBuildUpdate={hasBuildUpdate}
      onApplyBuildUpdate={props.onApplyBuildUpdate}
      isReducedMotion={props.isReducedMotion ?? reducedMotion}
    />
  )
}

/**
 * Isolated leaf banner displaying high-priority `system.notice` or WS diagnostic alerts.
 *
 * @param props - Optional store override for isolated tests.
 * @returns Animated dismissible notice bar.
 */
export function SystemNoticeBanner(props: WsStatusStoreProps = {}): JSX.Element {
  const useStore = props.store ?? useStudioStore
  const isReducedMotion = Boolean(useReducedMotion())
  const { systemNotice, setSystemNotice } = useStore(
    useShallow((state) => ({
      systemNotice: state.systemNotice,
      setSystemNotice: state.setSystemNotice,
    })),
  )
  const transition = pickTransition(isReducedMotion, SPRING_WING_UNFOLD)
  return (
    <AnimatePresence initial={false}>
      {systemNotice !== null && (
        <motion.div
          key="system-notice-bar"
          role="status"
          data-testid="system-notice-banner"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: NOTICE_BANNER_HEIGHT_PX, opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={transition}
          className="overflow-hidden flex items-center justify-between gap-3 px-4 text-xs bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] studio-hairline-b"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{systemNotice}</span>
          </span>
          <StudioButton
            variant="ghost"
            size="xs"
            isIconOnly
            icon={X}
            aria-label="关闭系统通知"
            onClick={() => setSystemNotice(null)}
          />
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/**
 * Isolated leaf badge displaying pending approval count in the Studio top bar without coupling
 * `StudioWorkbench` to live `approval.update` frames.
 *
 * @param props - Navigation callback opening the approval center and optional store override.
 * @returns Pending approval counter button or `null`.
 */
export function PendingApprovalBadge(
  props: WsStatusStoreProps & { readonly onOpenApprovals: () => void },
): JSX.Element | null {
  const useStore = props.store ?? useStudioStore
  const pendingApprovalCount = useStore((state) => state.pendingApprovals.length)
  return (
    <PendingApprovalButtonView
      pendingApprovalCount={pendingApprovalCount}
      onOpenApprovals={props.onOpenApprovals}
    />
  )
}

/**
 * Composed stack of independent top-bar banners (reconnect, build-update, and system notice).
 * Each banner subscribes only to its own narrow slice so unrelated WS frames never cause churn.
 *
 * @param props - Build-update refresh handler and optional store override.
 * @returns Fragment of isolated status banners.
 */
export function StudioStatusBanners(
  props: WsStatusStoreProps & { readonly onApplyBuildUpdate: () => void },
): JSX.Element {
  return (
    <>
      <WsReconnectBanner store={props.store} />
      <BuildUpdateBanner store={props.store} onApplyBuildUpdate={props.onApplyBuildUpdate} />
      <SystemNoticeBanner store={props.store} />
    </>
  )
}
