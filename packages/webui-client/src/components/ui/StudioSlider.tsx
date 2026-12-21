import { type CSSProperties, type JSX, useId } from 'react'
import { StudioInput } from './StudioInput.tsx'
import { joinClassNames } from './ui-helpers.ts'

const DEFAULT_SLIDER_STEP = 1
const PERCENT_SCALE = 100
const RANGE_PERCENT_PRECISION = 2
const RANGE_PERCENT_CSS_VAR = '--studio-range-pct'
const NUMERIC_INPUT_LABEL_SUFFIX = '数值'
const NUMERIC_INPUT_CLASS = 'w-20 px-2.5 text-center'
const UNIT_LABEL_CLASS = 'studio-mono text-xs text-[var(--studio-ink-muted)] select-none'

/** Props accepted by {@link StudioSlider}. */
export interface StudioSliderProps {
  readonly value: number
  readonly min: number
  readonly max: number
  readonly step?: number
  readonly disabled?: boolean
  readonly ariaLabel?: string
  readonly id?: string
  /** Optional unit label displayed beside the numeric readout (e.g. `px`, `ms`, `%`). */
  readonly unit?: string
  readonly testId?: string
  readonly className?: string
  readonly onChange: (next: number) => void
}

function clampToBounds(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

function computeRangePercent(value: number, min: number, max: number): number {
  if (max <= min) return 0
  return ((clampToBounds(value, min, max) - min) / (max - min)) * PERCENT_SCALE
}

function formatNumberInputLabel(ariaLabel: string | undefined): string {
  return ariaLabel ? `${ariaLabel} ${NUMERIC_INPUT_LABEL_SUFFIX}` : NUMERIC_INPUT_LABEL_SUFFIX
}

/**
 * Custom-styled range slider paired with a synchronized tabular-mono numeric input.
 * Replaces raw OS-default blue range sliders across configuration views.
 */
export function StudioSlider(props: StudioSliderProps): JSX.Element {
  const generatedId = useId()
  const sliderId = props.id ?? generatedId
  const step = props.step ?? DEFAULT_SLIDER_STEP
  const percent = computeRangePercent(props.value, props.min, props.max)
  const rangeStyle = {
    [RANGE_PERCENT_CSS_VAR]: `${percent.toFixed(RANGE_PERCENT_PRECISION)}%`,
  } as CSSProperties

  const handleNumberChange = (rawValue: string): void => {
    const parsedValue = Number(rawValue)
    if (!Number.isFinite(parsedValue)) return
    props.onChange(clampToBounds(parsedValue, props.min, props.max))
  }

  return (
    <div
      data-testid={props.testId}
      className={joinClassNames('flex w-full items-center gap-3', props.className)}
    >
      <input
        id={sliderId}
        type="range"
        min={props.min}
        max={props.max}
        step={step}
        value={props.value}
        disabled={props.disabled}
        aria-label={props.ariaLabel}
        style={rangeStyle}
        onChange={(event) => props.onChange(Number(event.target.value))}
        className="studio-range flex-1 min-w-0"
      />
      <div className="flex shrink-0 items-center gap-1.5">
        <StudioInput
          type="number"
          size="md"
          isMono
          min={props.min}
          max={props.max}
          step={step}
          value={props.value}
          disabled={props.disabled}
          aria-label={formatNumberInputLabel(props.ariaLabel)}
          onChange={(event) => handleNumberChange(event.target.value)}
          className={NUMERIC_INPUT_CLASS}
        />
        {props.unit !== undefined && <span className={UNIT_LABEL_CLASS}>{props.unit}</span>}
      </div>
    </div>
  )
}
