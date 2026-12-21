import type { JSX, ReactNode } from 'react'
import { CelestialFiligreeDivider, CelestialStarIcon } from './ColumbinaMotifs.tsx'
import { joinClassNames } from './ui-helpers.ts'

/** Shared centered container width uniting every workspace page into one calm rhythm. */
export const STUDIO_PAGE_MAX_WIDTH_CLASS = 'max-w-[1240px] w-full mx-auto px-6 sm:px-8'

const SECTION_HEADER_STAR_SIZE_PX = 11
const PAGE_CONTAINER_SPACING_CLASS = 'relative py-6 space-y-6'
const PAGE_SUBTITLE_CLASS = 'text-[13px] leading-relaxed text-[var(--studio-ink-muted)] max-w-2xl'
const ACTIONS_SLOT_CLASS = 'flex flex-wrap items-center gap-2 shrink-0'
const SECTION_HEADER_CLASS =
  'flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-center sm:justify-between studio-hairline-b'
const SECTION_TITLE_CLASS = 'studio-title inline-flex items-center gap-2 text-[14px] leading-snug'
const SECTION_DIVIDER_CLASS = 'divide-y divide-[var(--studio-hairline)]'
const SETTING_LABEL_CLASS = 'text-[13px] font-medium leading-snug text-[var(--studio-ink-primary)]'
const SETTING_DESCRIPTION_CLASS = 'text-xs leading-relaxed text-[var(--studio-ink-muted)]'
const STACKED_ROW_CLASS = 'w-full px-5 py-4 space-y-3'
const INLINE_ROW_CLASS =
  'flex w-full flex-col gap-3 px-5 py-4 md:flex-row md:items-center md:justify-between'
const INLINE_CONTROL_SLOT_CLASS =
  'flex w-full md:w-auto md:min-w-[220px] md:max-w-[480px] shrink-0 items-center justify-start md:justify-end'

/** Props accepted by {@link StudioPageContainer}. */
export interface StudioPageContainerProps {
  readonly children: ReactNode
  /** Reserved for backwards compatibility; background watermarks are intentionally suppressed. */
  readonly hasWatermark?: boolean
  readonly className?: string
  readonly testId?: string
}

/**
 * Standard centered `1240px` workspace container providing generous horizontal breathing room
 * and vertical rhythm across every Studio page.
 */
export function StudioPageContainer(props: StudioPageContainerProps): JSX.Element {
  const { className, testId, children } = props
  return (
    <div
      data-testid={testId}
      className={joinClassNames(
        STUDIO_PAGE_MAX_WIDTH_CLASS,
        PAGE_CONTAINER_SPACING_CLASS,
        className,
      )}
    >
      {children}
    </div>
  )
}

/** Props accepted by {@link StudioPageHeader}. */
export interface StudioPageHeaderProps {
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  /** Optional status or category badge displayed beside the display heading. */
  readonly badge?: ReactNode
  /** Optional right-aligned toolbar actions slot. */
  readonly actions?: ReactNode
  /** Shows the horizontal champagne-gold tapering filigree rule below the header. */
  readonly hasDivider?: boolean
  readonly className?: string
}

/**
 * Dignified editorial page header pairing classical serif display typography with an optional
 * badge, concise subtitle, actions slot, and tapering filigree hairline rule.
 */
export function StudioPageHeader(props: StudioPageHeaderProps): JSX.Element {
  const { title, subtitle, badge, actions, hasDivider = false, className } = props
  return (
    <header className={joinClassNames('space-y-4', className)}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="studio-display-title text-xl sm:text-2xl leading-tight">{title}</h1>
            {badge}
          </div>
          {subtitle !== undefined && <p className={PAGE_SUBTITLE_CLASS}>{subtitle}</p>}
        </div>
        {actions !== undefined && <div className={ACTIONS_SLOT_CLASS}>{actions}</div>}
      </div>
      {hasDivider && <CelestialFiligreeDivider hasStar={false} />}
    </header>
  )
}

/** Props accepted by {@link StudioSectionCard}. */
export interface StudioSectionCardProps {
  readonly title?: ReactNode
  readonly subtitle?: ReactNode
  readonly actions?: ReactNode
  /** Displays a slender four-point lunar star beside the section title. */
  readonly hasStar?: boolean
  /** Applies `divide-y` hairline separators between child rows. */
  readonly isDivided?: boolean
  readonly children: ReactNode
  readonly className?: string
  readonly bodyClassName?: string
  readonly testId?: string
}

/**
 * Unified porcelain/selenite crystal sheet (`.studio-crystal`) for grouping related settings,
 * metrics, or records without nesting cards or introducing left vertical stripes.
 */
export function StudioSectionCard(props: StudioSectionCardProps): JSX.Element {
  const {
    title,
    subtitle,
    actions,
    hasStar = false,
    isDivided = false,
    children,
    className,
    bodyClassName,
    testId,
  } = props
  const hasHeader = title !== undefined || subtitle !== undefined || actions !== undefined
  const bodyClass = joinClassNames(isDivided && SECTION_DIVIDER_CLASS, bodyClassName)

  return (
    <section
      data-testid={testId}
      className={joinClassNames('studio-crystal overflow-hidden', className)}
    >
      {hasHeader && (
        <div className={SECTION_HEADER_CLASS}>
          <div className="min-w-0 space-y-0.5">
            {title !== undefined && (
              <h2 className={SECTION_TITLE_CLASS}>
                {hasStar && <CelestialStarIcon sizePx={SECTION_HEADER_STAR_SIZE_PX} />}
                <span>{title}</span>
              </h2>
            )}
            {subtitle !== undefined && <p className={SETTING_DESCRIPTION_CLASS}>{subtitle}</p>}
          </div>
          {actions !== undefined && <div className={ACTIONS_SLOT_CLASS}>{actions}</div>}
        </div>
      )}
      <div className={bodyClass || undefined}>{children}</div>
    </section>
  )
}

/** Arrangement mode of a {@link StudioSettingRow}. */
export type StudioSettingRowLayout = 'inline' | 'stacked'

/** Props accepted by {@link StudioSettingRow}. */
export interface StudioSettingRowProps {
  readonly label: ReactNode
  readonly description?: ReactNode
  /** Optional `htmlFor` attribute wiring the label directly to its form control. */
  readonly htmlFor?: string
  readonly layout?: StudioSettingRowLayout
  /** Optional right-side or footer action/meta node aligned beside the label. */
  readonly labelTrailing?: ReactNode
  readonly children: ReactNode
  readonly className?: string
  readonly testId?: string
}

function renderSettingLabel(label: ReactNode, htmlFor: string | undefined): JSX.Element {
  if (htmlFor !== undefined) {
    return (
      <label htmlFor={htmlFor} className={SETTING_LABEL_CLASS}>
        {label}
      </label>
    )
  }
  return <span className={SETTING_LABEL_CLASS}>{label}</span>
}

/**
 * Full-width setting row keeping every inline control and stacked collection widget aligned
 * across 100% of its parent {@link StudioSectionCard}.
 */
export function StudioSettingRow(props: StudioSettingRowProps): JSX.Element {
  const {
    label,
    description,
    htmlFor,
    layout = 'inline',
    labelTrailing,
    children,
    className,
    testId,
  } = props
  const labelNode = renderSettingLabel(label, htmlFor)
  const descriptionNode =
    description !== undefined ? <p className={SETTING_DESCRIPTION_CLASS}>{description}</p> : null

  if (layout === 'stacked') {
    return (
      <div data-testid={testId} className={joinClassNames(STACKED_ROW_CLASS, className)}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            {labelNode}
            {descriptionNode}
          </div>
          {labelTrailing}
        </div>
        <div className="w-full min-w-0">{children}</div>
      </div>
    )
  }

  return (
    <div data-testid={testId} className={joinClassNames(INLINE_ROW_CLASS, className)}>
      <div className="min-w-0 flex-1 space-y-0.5 md:pr-6">
        <div className="flex flex-wrap items-center gap-2">
          {labelNode}
          {labelTrailing}
        </div>
        {descriptionNode}
      </div>
      <div className={INLINE_CONTROL_SLOT_CLASS}>{children}</div>
    </div>
  )
}
