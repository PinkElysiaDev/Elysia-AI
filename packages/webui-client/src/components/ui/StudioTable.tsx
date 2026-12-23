import type {
  HTMLAttributes,
  JSX,
  TableHTMLAttributes,
  TdHTMLAttributes,
  ThHTMLAttributes,
} from 'react'
import { joinClassNames } from './ui-helpers.ts'

/** Props accepted by {@link StudioTable}. */
export interface StudioTableProps extends TableHTMLAttributes<HTMLTableElement> {
  readonly wrapperClassName?: string
}

/**
 * Scroll-safe horizontal table wrapper styled with calm hairline borders and generous spacing.
 */
export function StudioTable(props: StudioTableProps): JSX.Element {
  const { wrapperClassName, className, children, ...tableProps } = props
  return (
    <div className={joinClassNames('w-full overflow-x-auto overflow-y-hidden', wrapperClassName)}>
      <table
        {...tableProps}
        className={joinClassNames(
          'w-full border-collapse text-left text-[13px] text-[var(--studio-ink-primary)]',
          className,
        )}
      >
        {children}
      </table>
    </div>
  )
}

/** Props accepted by {@link StudioTableHead}. */
export type StudioTableHeadProps = HTMLAttributes<HTMLTableSectionElement>

/** Subtle recessed header row container for {@link StudioTable}. */
export function StudioTableHead(props: StudioTableHeadProps): JSX.Element {
  const { className, ...sectionProps } = props
  return (
    <thead
      {...sectionProps}
      className={joinClassNames('bg-[var(--studio-surface-subtle)] studio-hairline-b', className)}
    />
  )
}

/** Props accepted by {@link StudioTableHeaderCell}. */
export type StudioTableHeaderCellProps = ThHTMLAttributes<HTMLTableCellElement>

/** Classical overline column header cell for {@link StudioTable}. */
export function StudioTableHeaderCell(props: StudioTableHeaderCellProps): JSX.Element {
  const { className, scope = 'col', ...cellProps } = props
  return (
    <th
      {...cellProps}
      scope={scope}
      className={joinClassNames(
        'studio-overline px-4 py-3 text-left font-semibold whitespace-nowrap',
        className,
      )}
    />
  )
}

/** Props accepted by {@link StudioTableBody}. */
export type StudioTableBodyProps = HTMLAttributes<HTMLTableSectionElement>

/** Hairline-divided body container for {@link StudioTable}. */
export function StudioTableBody(props: StudioTableBodyProps): JSX.Element {
  const { className, ...sectionProps } = props
  return (
    <tbody
      {...sectionProps}
      className={joinClassNames('divide-y divide-[var(--studio-hairline)]', className)}
    />
  )
}

/** Props accepted by {@link StudioTableRow}. */
export interface StudioTableRowProps extends HTMLAttributes<HTMLTableRowElement> {
  /** Applies a soft moon-silk hover wash when the row represents an interactive record. */
  readonly isInteractive?: boolean
}

/** Calm horizontal data row for {@link StudioTable}. */
export function StudioTableRow(props: StudioTableRowProps): JSX.Element {
  const { isInteractive = false, className, ...rowProps } = props
  return (
    <tr
      {...rowProps}
      className={joinClassNames(
        'transition-colors',
        isInteractive && 'hover:bg-[var(--studio-surface-hover)] cursor-pointer',
        className,
      )}
    />
  )
}

/** Props accepted by {@link StudioTableCell}. */
export type StudioTableCellProps = TdHTMLAttributes<HTMLTableCellElement>

/** Spacious data cell for {@link StudioTable}. */
export function StudioTableCell(props: StudioTableCellProps): JSX.Element {
  const { className, ...cellProps } = props
  return (
    <td
      {...cellProps}
      className={joinClassNames('px-4 py-3 align-middle text-[13px] leading-relaxed', className)}
    />
  )
}
