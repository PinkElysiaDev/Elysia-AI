import { RefreshCw, WifiOff } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import type { JSX, ReactNode } from 'react'
import { pickTransition, SPRING_WING_UNFOLD } from '../../lib/motion.ts'
import { LunarDiamondDot, type LunarTone, StudioButton } from '../ui/index.ts'
import { joinClassNames } from '../ui/ui-helpers.ts'
import { StudioTooltip } from './StudioTooltip.tsx'

const MS_PER_SECOND = 1000
const MIN_RETRY_DISPLAY_SECONDS = 1
const RECONNECT_BANNER_HEIGHT_PX = 32
const UPDATE_BANNER_HEIGHT_PX = 34
const BANNER_COLLAPSED_STATE = { height: 0, opacity: 0 } as const
const STATUS_BANNER_BASE_CLASS =
  'overflow-hidden flex items-center justify-center px-4 text-xs studio-hairline-b'
const RECONNECT_BANNER_TONE_CLASS = 'gap-2 bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
const UPDATE_BANNER_TONE_CLASS = 'gap-3 bg-[var(--studio-info-soft)] text-[var(--studio-info)]'
const APPROVAL_BADGE_BUTTON_CLASS =
  'studio-press inline-flex items-center gap-1.5 h-8 px-2.5 text-xs font-medium rounded-[var(--studio-radius-sm)] border border-[var(--studio-pulse-border)] bg-[var(--studio-pulse-soft)] text-[var(--studio-pulse)] cursor-pointer'

/** Connection lifecycle state displayed by the non-blocking WS status indicator. */
export type StudioWsStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'catching_up'
  | 'disconnected'

const WS_STATUS_META: Readonly<
  Record<StudioWsStatus, { readonly label: string; readonly tone: LunarTone }>
> = {
  connected: { label: '在线', tone: 'ok' },
  connecting: { label: '同步中', tone: 'warn' },
  catching_up: { label: '同步中', tone: 'warn' },
  reconnecting: { label: '重连中', tone: 'warn' },
  idle: { label: '离线', tone: 'idle' },
  disconnected: { label: '离线', tone: 'idle' },
}

function formatReconnectLabel(wsStatus: StudioWsStatus, nextRetryMs: number): string {
  if (wsStatus === 'catching_up') return '已重新连接，正在同步最新状态…'
  const seconds = Math.max(MIN_RETRY_DISPLAY_SECONDS, Math.round(nextRetryMs / MS_PER_SECOND))
  return `连接已断开，${seconds} 秒后重试`
}

function AnimatedStatusBanner(props: {
  readonly isVisible: boolean
  readonly bannerKey: string
  readonly testId: string
  readonly heightPx: number
  readonly isReducedMotion: boolean
  readonly toneClassName: string
  readonly children: ReactNode
}): JSX.Element {
  const transition = pickTransition(props.isReducedMotion, SPRING_WING_UNFOLD)
  return (
    <AnimatePresence initial={false}>
      {props.isVisible && (
        <motion.div
          key={props.bannerKey}
          role="status"
          data-testid={props.testId}
          initial={BANNER_COLLAPSED_STATE}
          animate={{ height: props.heightPx, opacity: 1 }}
          exit={BANNER_COLLAPSED_STATE}
          transition={transition}
          className={joinClassNames(STATUS_BANNER_BASE_CLASS, props.toneClassName)}
        >
          {props.children}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/**
 * Presentational non-blocking WS reconnect banner shared by prop-driven tests and isolated leaves.
 *
 * @param props - Connection status, next backoff interval, and reduced-motion preference.
 * @returns Animated reconnect status banner.
 */
export function WsReconnectBannerView(props: {
  readonly wsStatus: StudioWsStatus
  readonly nextRetryMs: number
  readonly isReducedMotion: boolean
}): JSX.Element {
  const isVisible =
    props.wsStatus === 'reconnecting' ||
    props.wsStatus === 'disconnected' ||
    props.wsStatus === 'catching_up'
  return (
    <AnimatedStatusBanner
      isVisible={isVisible}
      bannerKey="ws-reconnect-bar"
      testId="ws-reconnect-banner"
      heightPx={RECONNECT_BANNER_HEIGHT_PX}
      isReducedMotion={props.isReducedMotion}
      toneClassName={RECONNECT_BANNER_TONE_CLASS}
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>{formatReconnectLabel(props.wsStatus, props.nextRetryMs)}</span>
    </AnimatedStatusBanner>
  )
}

/**
 * Presentational gentle build-update notification bar prompting an explicit user-triggered refresh.
 *
 * @param props - Build-update visibility flag, refresh handler, and reduced-motion preference.
 * @returns Animated update notification banner.
 */
export function BuildUpdateBannerView(props: {
  readonly hasBuildUpdate: boolean
  readonly onApplyBuildUpdate: () => void
  readonly isReducedMotion: boolean
}): JSX.Element {
  return (
    <AnimatedStatusBanner
      isVisible={props.hasBuildUpdate}
      bannerKey="build-update-bar"
      testId="build-update-banner"
      heightPx={UPDATE_BANNER_HEIGHT_PX}
      isReducedMotion={props.isReducedMotion}
      toneClassName={UPDATE_BANNER_TONE_CLASS}
    >
      <span>控制台有新版本</span>
      <StudioButton
        variant="secondary"
        size="xs"
        icon={RefreshCw}
        onClick={props.onApplyBuildUpdate}
      >
        点击刷新
      </StudioButton>
    </AnimatedStatusBanner>
  )
}

/**
 * Presentational WebSocket connection status indicator rendered inside the Studio top bar.
 *
 * @param props - Current connection state and last acknowledged replay sequence number.
 * @returns Borderless status indicator with sequence tooltip.
 */
export function WsStatusPillView(props: {
  readonly wsStatus: StudioWsStatus
  readonly lastSeq: number | null
}): JSX.Element {
  const statusMeta = WS_STATUS_META[props.wsStatus]
  const tooltipText =
    props.lastSeq !== null ? `${statusMeta.label} · #${String(props.lastSeq)}` : statusMeta.label
  return (
    <StudioTooltip label={tooltipText} side="bottom">
      <span
        data-testid="ws-status-indicator"
        data-status={props.wsStatus}
        data-seq={props.lastSeq !== null ? String(props.lastSeq) : undefined}
        className="inline-flex h-8 items-center gap-1.5 px-2 text-xs text-[var(--studio-ink-secondary)] cursor-default"
      >
        <LunarDiamondDot tone={statusMeta.tone} />
        <span>{statusMeta.label}</span>
      </span>
    </StudioTooltip>
  )
}

/**
 * Presentational pending-approval counter button rendered in the Studio top bar.
 *
 * @param props - Pending count and click handler navigating to the approval center.
 * @returns Highlighted approval badge button or `null` when count is zero.
 */
export function PendingApprovalButtonView(props: {
  readonly pendingApprovalCount: number
  readonly onOpenApprovals: () => void
}): JSX.Element | null {
  if (props.pendingApprovalCount <= 0) return null
  return (
    <button type="button" onClick={props.onOpenApprovals} className={APPROVAL_BADGE_BUTTON_CLASS}>
      <LunarDiamondDot tone="pulse" isBreathing />
      <span>{props.pendingApprovalCount} 待审批</span>
    </button>
  )
}
