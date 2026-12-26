import type { ControlPlaneProjectedConfigSchema } from '@elysia-ai/webui/contracts'
import type { JSX } from 'react'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  StudioButton,
  StudioInput,
  StudioSegmentedControl,
  StudioSelect,
  StudioSlider,
  StudioSwitch,
  StudioTextarea,
} from '../ui/index.ts'
import { joinClassNames } from '../ui/ui-helpers.ts'
import {
  KvTableField,
  type NestedFieldRendererDelegate,
  ObjectListField,
  TagsField,
} from './CollectionFields.tsx'
import { DynamicComboboxField } from './DynamicComboboxField.tsx'
import { SecretVaultField } from './SecretVaultField.tsx'
import {
  isPlainRecord,
  type JsonSchemaNode,
  type ResolvedFieldSpec,
  resolvePrimarySchemaType,
  type SchemaFormNotifyFn,
  unwrapEffectiveSchema,
} from './schema-types.ts'

const MAX_SEGMENTED_RADIO_OPTIONS = 4
const DEFAULT_SLIDER_MIN = 0
const DEFAULT_SLIDER_MAX = 100
const DEFAULT_NUMBER_STEP = 1
const SMALL_MAX_NUMBER_THRESHOLD = 2
const SMALL_NUMBER_STEP = 0.05
const CODE_TEXTAREA_ROWS = 5
const DEFAULT_TEXTAREA_ROWS = 3
const DEFAULT_COLOR_HEX = '#4f46e5'
const COLOR_TEXT_INPUT_ARIA_LABEL = '色值'
const UNSPECIFIED_SELECT_OPTION_LABEL = '（未指定 / 默认）'
const SEGMENTED_LAYOUT_ID_PREFIX = 'schema-seg-'
const RADIO_LAYOUT_ID_PREFIX = 'schema-radio-'
const UNIT_TRAILING_CLASS = 'studio-mono text-xs text-[var(--studio-ink-muted)] select-none'
const SELECTED_OPTION_CLASS =
  'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
const UNSELECTED_RADIO_OPTION_CLASS =
  'border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'
const RADIO_OPTION_BASE_CLASS =
  'relative studio-press inline-flex items-center gap-1.5 h-8 px-3 text-xs rounded-[var(--studio-radius-sm)] border cursor-pointer select-none'
const DISABLED_OPTION_CLASS = 'opacity-50 pointer-events-none'
const DISABLED_SEGMENTED_CLASS = 'opacity-60 pointer-events-none'
const COLOR_PICKER_SWATCH_CLASS =
  'h-9 w-11 shrink-0 p-0.5 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] cursor-pointer disabled:opacity-50'

/** Parameters passed into {@link renderScalarWidget} for non-object schema fields. */
export interface ScalarWidgetRenderParams {
  readonly controlId: string
  readonly field: ResolvedFieldSpec
  readonly value: unknown
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly parentPath: readonly string[]
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly rpcClient: ControlPlaneRpcClient
  readonly entryId?: string
  readonly isDisabled: boolean
  readonly isRequired: boolean
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onNotify?: SchemaFormNotifyFn
  readonly renderObjectListItem: NestedFieldRendererDelegate
}

function formatEnumOptionLabel(option: unknown): string {
  return String(option)
}

function resolveMatchingOptionValue(options: readonly unknown[], serializedKey: string): unknown {
  return options.find((option) => String(option) === serializedKey) ?? serializedKey
}

function resolveSliderValue(value: unknown, schema: JsonSchemaNode): number {
  if (typeof value === 'number') return value
  if (typeof schema.default === 'number') return schema.default
  return schema.minimum ?? DEFAULT_SLIDER_MIN
}

function resolveNumberStep(schema: JsonSchemaNode): number {
  if (schema.multipleOf !== undefined && schema.multipleOf > 0) return schema.multipleOf
  if (
    resolvePrimarySchemaType(schema) !== 'integer' &&
    schema.maximum !== undefined &&
    schema.maximum <= SMALL_MAX_NUMBER_THRESHOLD
  ) {
    return SMALL_NUMBER_STEP
  }
  return DEFAULT_NUMBER_STEP
}

function renderUnitTrailing(unit: string | undefined): JSX.Element | undefined {
  if (!unit) return undefined
  return <span className={UNIT_TRAILING_CLASS}>{unit}</span>
}

function renderSwitchControl(params: {
  readonly id: string
  readonly label: string
  readonly isChecked: boolean
  readonly isDisabled: boolean
  readonly onChange: (nextValue: boolean) => void
}): JSX.Element {
  return (
    <div data-schema-widget="switch" className="inline-flex items-center">
      <StudioSwitch
        id={params.id}
        ariaLabel={params.label}
        isChecked={params.isChecked}
        disabled={params.isDisabled}
        onCheckedChange={params.onChange}
      />
    </div>
  )
}

function renderSegmentedControl(params: {
  readonly layoutGroupId: string
  readonly label: string
  readonly options: readonly unknown[]
  readonly value: unknown
  readonly isDisabled: boolean
  readonly onChange: (nextValue: unknown) => void
}): JSX.Element {
  const segmentOptions = params.options.map((option) => ({
    value: String(option),
    label: formatEnumOptionLabel(option),
  }))
  const activeKey =
    params.value !== undefined ? String(params.value) : (segmentOptions[0]?.value ?? '')
  return (
    <div
      data-schema-widget="segmented"
      className={params.isDisabled ? DISABLED_SEGMENTED_CLASS : undefined}
    >
      <StudioSegmentedControl
        options={segmentOptions}
        value={activeKey}
        onChange={(nextKey) => params.onChange(resolveMatchingOptionValue(params.options, nextKey))}
        layoutGroupId={params.layoutGroupId}
        ariaLabel={params.label}
        size="md"
      />
    </div>
  )
}

function renderRadioControl(params: {
  readonly layoutGroupId: string
  readonly label: string
  readonly options: readonly unknown[]
  readonly value: unknown
  readonly isDisabled: boolean
  readonly onChange: (nextValue: unknown) => void
}): JSX.Element {
  if (params.options.length <= MAX_SEGMENTED_RADIO_OPTIONS) {
    return renderSegmentedControl(params)
  }
  return (
    <div
      role="radiogroup"
      aria-label={params.label}
      data-schema-widget="radio"
      className="flex flex-wrap justify-end gap-1.5"
    >
      {params.options.map((option) => {
        const optionKey = String(option)
        const isActive = params.value === option
        return (
          <label
            key={optionKey}
            className={joinClassNames(
              RADIO_OPTION_BASE_CLASS,
              isActive ? SELECTED_OPTION_CLASS : UNSELECTED_RADIO_OPTION_CLASS,
              params.isDisabled && DISABLED_OPTION_CLASS,
            )}
          >
            <input
              type="radio"
              name={params.layoutGroupId}
              checked={isActive}
              disabled={params.isDisabled}
              onChange={() => params.onChange(option)}
              className="sr-only"
            />
            <span>{formatEnumOptionLabel(option)}</span>
          </label>
        )
      })}
    </div>
  )
}

function renderMultiSelectControl(params: {
  readonly options: readonly unknown[]
  readonly value: readonly unknown[]
  readonly isDisabled: boolean
  readonly onChange: (nextValue: unknown[]) => void
}): JSX.Element {
  return (
    <div data-schema-widget="multi-select" className="flex flex-wrap gap-1.5">
      {params.options.map((option) => {
        const optionKey = String(option)
        const isSelected = params.value.includes(option)
        return (
          <StudioButton
            key={optionKey}
            variant="secondary"
            size="sm"
            aria-pressed={isSelected}
            disabled={params.isDisabled}
            onClick={() => {
              const nextSelection = isSelected
                ? params.value.filter((selectedOption) => selectedOption !== option)
                : [...params.value, option]
              params.onChange(nextSelection)
            }}
            className={isSelected ? SELECTED_OPTION_CLASS : undefined}
          >
            {formatEnumOptionLabel(option)}
          </StudioButton>
        )
      })}
    </div>
  )
}

function renderSliderControl(params: {
  readonly id: string
  readonly label: string
  readonly schema: JsonSchemaNode
  readonly value: number
  readonly isDisabled: boolean
  readonly onChange: (nextValue: number) => void
}): JSX.Element {
  return (
    <div data-schema-widget="slider" className="w-full">
      <StudioSlider
        id={params.id}
        ariaLabel={params.label}
        min={params.schema.minimum ?? DEFAULT_SLIDER_MIN}
        max={params.schema.maximum ?? DEFAULT_SLIDER_MAX}
        step={resolveNumberStep(params.schema)}
        unit={params.schema.unit}
        disabled={params.isDisabled}
        value={params.value}
        onChange={params.onChange}
      />
    </div>
  )
}

function renderNumberControl(params: {
  readonly id: string
  readonly schema: JsonSchemaNode
  readonly value: unknown
  readonly isDisabled: boolean
  readonly onChange: (nextValue: number | undefined) => void
}): JSX.Element {
  const formattedValue =
    typeof params.value === 'number' && Number.isFinite(params.value) ? String(params.value) : ''
  return (
    <div data-schema-widget="number" className="w-full">
      <StudioInput
        id={params.id}
        type="number"
        isMono
        min={params.schema.minimum}
        max={params.schema.maximum}
        step={resolveNumberStep(params.schema)}
        disabled={params.isDisabled}
        placeholder={params.schema.placeholder}
        value={formattedValue}
        trailing={renderUnitTrailing(params.schema.unit)}
        onChange={(event) => {
          const trimmedText = event.target.value.trim()
          if (trimmedText.length === 0) {
            params.onChange(undefined)
            return
          }
          const parsedNumber = Number(trimmedText)
          if (Number.isFinite(parsedNumber)) params.onChange(parsedNumber)
        }}
      />
    </div>
  )
}

function renderChoiceWidget(
  params: ScalarWidgetRenderParams,
  emitChange: (nextValue: unknown) => void,
): JSX.Element | null {
  const { field, value, isDisabled, controlId } = params
  const schema = field.effectiveSchema
  const enumOptions = field.enumValues ?? []
  const resolvedValue = value ?? schema.default
  switch (field.widget) {
    case 'segmented':
      return renderSegmentedControl({
        layoutGroupId: `${SEGMENTED_LAYOUT_ID_PREFIX}${controlId}`,
        label: field.label,
        options: enumOptions,
        value: resolvedValue,
        isDisabled,
        onChange: emitChange,
      })
    case 'radio':
      return renderRadioControl({
        layoutGroupId: `${RADIO_LAYOUT_ID_PREFIX}${controlId}`,
        label: field.label,
        options: enumOptions,
        value: resolvedValue,
        isDisabled,
        onChange: emitChange,
      })
    case 'select': {
      const currentValue = resolvedValue ?? ''
      return (
        <StudioSelect
          id={controlId}
          data-schema-widget="select"
          disabled={isDisabled}
          value={String(currentValue)}
          onChange={(event) =>
            emitChange(resolveMatchingOptionValue(enumOptions, event.target.value))
          }
        >
          {!params.isRequired && <option value="">{UNSPECIFIED_SELECT_OPTION_LABEL}</option>}
          {enumOptions.map((option) => (
            <option key={String(option)} value={String(option)}>
              {formatEnumOptionLabel(option)}
            </option>
          ))}
        </StudioSelect>
      )
    }
    case 'multi-select': {
      const itemSchema = schema.items ? unwrapEffectiveSchema(schema.items) : undefined
      return renderMultiSelectControl({
        options: itemSchema?.enum ?? enumOptions,
        value: Array.isArray(value) ? value : [],
        isDisabled,
        onChange: emitChange,
      })
    }
    default:
      return null
  }
}

function renderColorControl(params: {
  readonly id: string
  readonly value: unknown
  readonly isDisabled: boolean
  readonly onChange: (nextValue: string) => void
}): JSX.Element {
  const stringValue = typeof params.value === 'string' ? params.value : ''
  const hexColor = stringValue.length > 0 ? stringValue : DEFAULT_COLOR_HEX
  return (
    <div data-schema-widget="color" className="flex w-full items-center gap-2">
      <input
        id={params.id}
        type="color"
        disabled={params.isDisabled}
        value={hexColor}
        onChange={(event) => params.onChange(event.target.value)}
        className={COLOR_PICKER_SWATCH_CLASS}
      />
      <StudioInput
        type="text"
        isMono
        aria-label={COLOR_TEXT_INPUT_ARIA_LABEL}
        disabled={params.isDisabled}
        value={stringValue}
        placeholder={DEFAULT_COLOR_HEX}
        onChange={(event) => params.onChange(event.target.value)}
        className="flex-1"
      />
    </div>
  )
}

function renderCollectionOrTextWidget(
  params: ScalarWidgetRenderParams,
  emitChange: (nextValue: unknown) => void,
): JSX.Element {
  const { field, value, isDisabled, controlId } = params
  const schema = field.effectiveSchema
  switch (field.widget) {
    case 'tags':
      return (
        <TagsField
          value={Array.isArray(value) ? value.map(String) : []}
          onChange={emitChange}
          placeholder={schema.placeholder}
          isDisabled={isDisabled}
          optionsSource={schema.optionsSource}
          rpcClient={params.rpcClient}
          rootValues={params.rootValues}
          parentPath={params.parentPath}
        />
      )
    case 'kv-table':
      return (
        <KvTableField
          value={isPlainRecord(value) ? value : {}}
          onChange={emitChange}
          isSecret={field.isSecret}
          isDisabled={isDisabled}
        />
      )
    case 'object-list':
      return (
        <ObjectListField
          items={Array.isArray(value) ? value : []}
          itemSchema={schema.items ?? {}}
          path={field.path}
          projectedSchema={params.projectedSchema}
          rpcClient={params.rpcClient}
          entryId={params.entryId}
          isDisabled={isDisabled}
          onChange={emitChange}
          onNotify={params.onNotify}
          renderItemFields={params.renderObjectListItem}
        />
      )
    case 'textarea':
    case 'code':
      return (
        <StudioTextarea
          id={controlId}
          rows={field.widget === 'code' ? CODE_TEXTAREA_ROWS : DEFAULT_TEXTAREA_ROWS}
          isMono={field.widget === 'code'}
          data-schema-widget={field.widget}
          disabled={isDisabled}
          placeholder={schema.placeholder}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => emitChange(event.target.value)}
        />
      )
    case 'color':
      return renderColorControl({
        id: controlId,
        value,
        isDisabled,
        onChange: emitChange,
      })
    default: {
      const displayValue = value === undefined ? '' : String(value)
      return (
        <div data-schema-widget={field.widget} className="w-full">
          <StudioInput
            id={controlId}
            type="text"
            isMono={field.widget === 'path'}
            disabled={isDisabled}
            placeholder={schema.placeholder}
            value={displayValue}
            trailing={renderUnitTrailing(schema.unit)}
            onChange={(event) => emitChange(event.target.value)}
          />
        </div>
      )
    }
  }
}

/**
 * Render the concrete control widget for a non-object schema field (switch, secret vault,
 * dynamic combobox, slider, number, choice controls, collections, or text/color input).
 */
export function renderScalarWidget(params: ScalarWidgetRenderParams): JSX.Element {
  const { field, value, isDisabled, controlId } = params
  const schema = field.effectiveSchema
  const emitChange = (nextValue: unknown): void => params.onUpdateField(field.path, nextValue)

  if (field.widget === 'switch') {
    return renderSwitchControl({
      id: controlId,
      label: field.label,
      isChecked: Boolean(value ?? schema.default),
      isDisabled,
      onChange: emitChange,
    })
  }
  if (field.widget === 'secret') {
    return (
      <SecretVaultField
        value={value}
        onChange={emitChange}
        rpcClient={params.rpcClient}
        secretKeyHint={schema.secretKeyHint}
        fallbackKeySeed={
          params.entryId ? `${params.entryId}_${field.dottedPath}` : field.dottedPath
        }
        placeholder={schema.placeholder}
        isDisabled={isDisabled}
        isRequired={params.isRequired}
        onNotify={params.onNotify}
      />
    )
  }
  if (field.widget === 'combobox' && schema.optionsSource) {
    return (
      <div className="w-full">
        <DynamicComboboxField
          value={typeof value === 'string' ? value : ''}
          onChange={emitChange}
          optionsSource={schema.optionsSource}
          rootValues={params.rootValues}
          parentPath={params.parentPath}
          rpcClient={params.rpcClient}
          placeholder={schema.placeholder}
          isDisabled={isDisabled}
        />
      </div>
    )
  }
  if (field.widget === 'slider') {
    return renderSliderControl({
      id: controlId,
      label: field.label,
      schema,
      value: resolveSliderValue(value, schema),
      isDisabled,
      onChange: emitChange,
    })
  }
  if (field.widget === 'number') {
    return renderNumberControl({
      id: controlId,
      schema,
      value: value ?? schema.default,
      isDisabled,
      onChange: emitChange,
    })
  }
  return renderChoiceWidget(params, emitChange) ?? renderCollectionOrTextWidget(params, emitChange)
}
