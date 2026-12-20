import type { ControlPlaneProjectedConfigSchema } from '@elysia-ai/webui/contracts'
import { ExternalLink } from 'lucide-react'
import { type JSX, useId } from 'react'
import { STUDIO_TONE_CLASSES } from '../../lib/display-labels.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  evaluateUiCondition,
  getNestedPathValue,
  setNestedPathValue,
} from '../../lib/ui-condition.ts'
import { StudioButton, StudioSegmentedControl } from '../ui/index.ts'
import { KvTableField, ObjectListField, TagsField } from './CollectionFields.tsx'
import { DynamicComboboxField } from './DynamicComboboxField.tsx'
import { SecretVaultField } from './SecretVaultField.tsx'
import {
  type JsonSchemaNode,
  type ResolvedFieldSpec,
  resolveObjectFields,
  resolvePrimarySchemaType,
  type SchemaFormNotifyFn,
  unwrapEffectiveSchema,
} from './schema-types.ts'

const BADGE_META: Readonly<
  Record<
    'experimental' | 'deprecated' | 'recommended',
    { readonly label: string; readonly cls: string }
  >
> = {
  recommended: { label: '推荐', cls: STUDIO_TONE_CLASSES.ok },
  experimental: { label: '实验性', cls: STUDIO_TONE_CLASSES.warn },
  deprecated: { label: '已弃用', cls: STUDIO_TONE_CLASSES.danger },
}

const DEFAULT_SLIDER_MIN = 0
const DEFAULT_SLIDER_MAX = 100
const SMALL_MAX_NUMBER_THRESHOLD = 2
const SMALL_NUMBER_STEP = 0.05
const CODE_TEXTAREA_ROWS = 5
const DEFAULT_TEXTAREA_ROWS = 3
const DEFAULT_COLOR_HEX = '#4f46e5'

/** Props accepted by {@link FieldRenderer}. */
export interface FieldRendererProps {
  readonly field: ResolvedFieldSpec
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly rpcClient: ControlPlaneRpcClient
  readonly entryId?: string
  readonly isReadOnly?: boolean
  readonly showAdvanced?: boolean
  readonly fieldErrors?: Readonly<Record<string, string>>
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onNotify?: SchemaFormNotifyFn
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function formatEnumOptionLabel(option: unknown): string {
  return typeof option === 'string' ? option : String(option)
}

function resolveNumberStep(schema: JsonSchemaNode): number {
  if (schema.multipleOf !== undefined && schema.multipleOf > 0) return schema.multipleOf
  const primary = resolvePrimarySchemaType(schema)
  if (primary === 'integer') return 1
  if (schema.maximum !== undefined && schema.maximum <= SMALL_MAX_NUMBER_THRESHOLD) {
    return SMALL_NUMBER_STEP
  }
  return 1
}

function renderSwitchControl(params: {
  readonly id: string
  readonly checked: boolean
  readonly isDisabled: boolean
  readonly onChange: (val: boolean) => void
}): JSX.Element {
  return (
    <button
      id={params.id}
      type="button"
      role="switch"
      aria-checked={params.checked}
      disabled={params.isDisabled}
      data-schema-widget="switch"
      onClick={() => params.onChange(!params.checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
        params.checked
          ? 'bg-[var(--studio-accent-solid)] border-[var(--studio-accent-border)]'
          : 'bg-[var(--studio-surface-active)] border-[var(--studio-hairline-strong)]'
      }`}
    >
      <span
        className={`inline-block h-4 w-4 rounded-full bg-[var(--studio-accent-on-solid)] shadow transition-transform ${
          params.checked ? 'translate-x-5' : 'translate-x-1'
        }`}
      />
    </button>
  )
}

function renderSegmentedControl(params: {
  readonly layoutGroupId: string
  readonly label: string
  readonly options: readonly unknown[]
  readonly value: unknown
  readonly isDisabled: boolean
  readonly onChange: (val: unknown) => void
}): JSX.Element {
  const segmentOptions = params.options.map((opt) => ({
    value: String(opt),
    label: formatEnumOptionLabel(opt),
  }))
  const activeKey =
    params.value !== undefined ? String(params.value) : (segmentOptions[0]?.value ?? '')
  return (
    <div
      data-schema-widget="segmented"
      className={params.isDisabled ? 'opacity-60 pointer-events-none' : ''}
    >
      <StudioSegmentedControl
        options={segmentOptions}
        value={activeKey}
        onChange={(nextKey) => {
          const matched = params.options.find((opt) => String(opt) === nextKey)
          params.onChange(matched !== undefined ? matched : nextKey)
        }}
        layoutGroupId={params.layoutGroupId}
        ariaLabel={params.label}
        size="sm"
      />
    </div>
  )
}

function renderRadioControl(params: {
  readonly options: readonly unknown[]
  readonly value: unknown
  readonly isDisabled: boolean
  readonly onChange: (val: unknown) => void
}): JSX.Element {
  return (
    <div role="radiogroup" data-schema-widget="radio" className="flex flex-wrap gap-2">
      {params.options.map((opt) => {
        const key = String(opt)
        const isActive = params.value === opt
        return (
          <label
            key={key}
            className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs rounded-[var(--studio-radius-sm)] border cursor-pointer ${
              isActive
                ? 'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                : 'border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]'
            }`}
          >
            <input
              type="radio"
              checked={isActive}
              disabled={params.isDisabled}
              onChange={() => params.onChange(opt)}
              className="accent-[var(--studio-accent)]"
            />
            <span>{formatEnumOptionLabel(opt)}</span>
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
  readonly onChange: (val: unknown[]) => void
}): JSX.Element {
  return (
    <div data-schema-widget="multi-select" className="flex flex-wrap gap-1.5">
      {params.options.map((opt) => {
        const key = String(opt)
        const isSelected = params.value.includes(opt)
        return (
          <StudioButton
            key={key}
            variant="secondary"
            size="xs"
            aria-pressed={isSelected}
            disabled={params.isDisabled}
            onClick={() => {
              const next = isSelected
                ? params.value.filter((item) => item !== opt)
                : [...params.value, opt]
              params.onChange(next)
            }}
            className={
              isSelected
                ? 'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
                : undefined
            }
          >
            {formatEnumOptionLabel(opt)}
          </StudioButton>
        )
      })}
    </div>
  )
}

function renderSliderControl(params: {
  readonly id: string
  readonly schema: JsonSchemaNode
  readonly value: number
  readonly isDisabled: boolean
  readonly onChange: (val: number) => void
}): JSX.Element {
  const min = params.schema.minimum ?? DEFAULT_SLIDER_MIN
  const max = params.schema.maximum ?? DEFAULT_SLIDER_MAX
  const step = resolveNumberStep(params.schema)
  return (
    <div data-schema-widget="slider" className="flex items-center gap-3">
      <input
        id={params.id}
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={params.isDisabled}
        value={params.value}
        onChange={(event) => params.onChange(Number(event.target.value))}
        className="flex-1 accent-[var(--studio-accent)] cursor-pointer disabled:opacity-50"
      />
      <div className="flex items-center gap-1 shrink-0">
        <input
          type="number"
          aria-label="滑块数值"
          min={min}
          max={max}
          step={step}
          disabled={params.isDisabled}
          value={params.value}
          onChange={(event) => {
            const parsed = Number(event.target.value)
            if (!Number.isNaN(parsed)) params.onChange(parsed)
          }}
          className="studio-input studio-mono w-20 text-right"
        />
        {params.schema.unit ? (
          <span className="text-xs text-[var(--studio-ink-muted)]">{params.schema.unit}</span>
        ) : null}
      </div>
    </div>
  )
}

function renderNumberControl(params: {
  readonly id: string
  readonly schema: JsonSchemaNode
  readonly value: unknown
  readonly isDisabled: boolean
  readonly onChange: (val: number | undefined) => void
}): JSX.Element {
  const stringVal =
    typeof params.value === 'number' && !Number.isNaN(params.value) ? String(params.value) : ''
  return (
    <div data-schema-widget="number" className="flex items-center gap-2">
      <input
        id={params.id}
        type="number"
        min={params.schema.minimum}
        max={params.schema.maximum}
        step={resolveNumberStep(params.schema)}
        disabled={params.isDisabled}
        placeholder={params.schema.placeholder}
        value={stringVal}
        onChange={(event) => {
          const raw = event.target.value.trim()
          if (raw.length === 0) {
            params.onChange(undefined)
            return
          }
          const parsed = Number(raw)
          if (!Number.isNaN(parsed)) params.onChange(parsed)
        }}
        className="studio-input studio-mono"
      />
      {params.schema.unit ? (
        <span className="text-xs text-[var(--studio-ink-muted)] shrink-0">
          {params.schema.unit}
        </span>
      ) : null}
    </div>
  )
}

interface ScalarWidgetRenderParams {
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
  readonly showAdvanced: boolean
  readonly fieldErrors?: Readonly<Record<string, string>>
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onNotify?: SchemaFormNotifyFn
}

function renderChoiceWidget(
  params: ScalarWidgetRenderParams,
  emit: (nextVal: unknown) => void,
): JSX.Element | null {
  const { field, value, isDisabled, controlId } = params
  const schema = field.effectiveSchema
  switch (field.widget) {
    case 'segmented':
      return renderSegmentedControl({
        layoutGroupId: `schema-seg-${controlId}`,
        label: field.label,
        options: field.enumValues ?? [],
        value: value ?? schema.default,
        isDisabled,
        onChange: emit,
      })
    case 'radio':
      return renderRadioControl({
        options: field.enumValues ?? [],
        value: value ?? schema.default,
        isDisabled,
        onChange: emit,
      })
    case 'select': {
      const options = field.enumValues ?? []
      const currentValue = value ?? schema.default ?? ''
      return (
        <select
          id={controlId}
          data-schema-widget="select"
          disabled={isDisabled}
          value={String(currentValue)}
          onChange={(event) => {
            const matched = options.find((opt) => String(opt) === event.target.value)
            emit(matched !== undefined ? matched : event.target.value)
          }}
          className="studio-input"
        >
          {!params.isRequired ? <option value="">（未指定 / 默认）</option> : null}
          {options.map((opt) => (
            <option key={String(opt)} value={String(opt)}>
              {formatEnumOptionLabel(opt)}
            </option>
          ))}
        </select>
      )
    }
    case 'multi-select': {
      const itemSchema = schema.items ? unwrapEffectiveSchema(schema.items) : undefined
      return renderMultiSelectControl({
        options: itemSchema?.enum ?? field.enumValues ?? [],
        value: Array.isArray(value) ? value : [],
        isDisabled,
        onChange: emit,
      })
    }
    default:
      return null
  }
}

function renderCollectionOrTextWidget(
  params: ScalarWidgetRenderParams,
  emit: (nextVal: unknown) => void,
): JSX.Element {
  const { field, value, isDisabled, controlId } = params
  const schema = field.effectiveSchema
  switch (field.widget) {
    case 'tags':
      return (
        <TagsField
          value={Array.isArray(value) ? value.map((item) => String(item)) : []}
          onChange={emit}
          placeholder={schema.placeholder}
          isDisabled={isDisabled}
        />
      )
    case 'kv-table':
      return (
        <KvTableField
          value={isPlainRecord(value) ? value : {}}
          onChange={emit}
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
          onChange={emit}
          onNotify={params.onNotify}
          renderItemFields={(itemParams) => (
            <NestedObjectFields
              objectSchema={itemParams.itemSchema}
              parentPath={itemParams.itemPath}
              rootValues={params.rootValues}
              projectedSchema={itemParams.projectedSchema}
              rpcClient={itemParams.rpcClient}
              entryId={itemParams.entryId}
              isReadOnly={itemParams.isDisabled}
              showAdvanced={params.showAdvanced}
              onUpdateField={(relPath, nextVal) => {
                const localKey = relPath.slice(itemParams.itemPath.length)
                itemParams.onItemChange(setNestedPathValue(itemParams.itemValue, localKey, nextVal))
              }}
              onNotify={itemParams.onNotify}
            />
          )}
        />
      )
    case 'object':
      return (
        <div
          data-schema-widget="object"
          className="pl-3.5 py-1 border-l-2 border-[var(--studio-hairline-strong)]"
        >
          <NestedObjectFields
            objectSchema={schema}
            parentPath={field.path}
            rootValues={params.rootValues}
            projectedSchema={params.projectedSchema}
            rpcClient={params.rpcClient}
            entryId={params.entryId}
            isReadOnly={isDisabled}
            showAdvanced={params.showAdvanced}
            fieldErrors={params.fieldErrors}
            onUpdateField={params.onUpdateField}
            onNotify={params.onNotify}
          />
        </div>
      )
    case 'textarea':
    case 'code':
      return (
        <textarea
          id={controlId}
          rows={field.widget === 'code' ? CODE_TEXTAREA_ROWS : DEFAULT_TEXTAREA_ROWS}
          data-schema-widget={field.widget}
          disabled={isDisabled}
          placeholder={schema.placeholder}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => emit(event.target.value)}
          className={`studio-input h-auto py-2 ${field.widget === 'code' ? 'studio-mono' : ''}`}
        />
      )
    case 'color': {
      const hex = typeof value === 'string' && value.length > 0 ? value : DEFAULT_COLOR_HEX
      return (
        <div data-schema-widget="color" className="flex items-center gap-2">
          <input
            id={controlId}
            type="color"
            disabled={isDisabled}
            value={hex}
            onChange={(event) => emit(event.target.value)}
            className="h-8 w-10 p-0.5 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] cursor-pointer disabled:opacity-50"
          />
          <input
            type="text"
            aria-label="色值"
            disabled={isDisabled}
            value={typeof value === 'string' ? value : ''}
            placeholder={DEFAULT_COLOR_HEX}
            onChange={(event) => emit(event.target.value)}
            className="studio-input studio-mono flex-1"
          />
        </div>
      )
    }
    default: {
      const displayValue = value === undefined ? '' : String(value)
      return (
        <div data-schema-widget={field.widget} className="flex items-center gap-2">
          <input
            id={controlId}
            type="text"
            disabled={isDisabled}
            placeholder={schema.placeholder}
            value={displayValue}
            onChange={(event) => emit(event.target.value)}
            className={`studio-input ${field.widget === 'path' ? 'studio-mono' : ''}`}
          />
          {schema.unit ? (
            <span className="text-xs text-[var(--studio-ink-muted)] shrink-0">{schema.unit}</span>
          ) : null}
        </div>
      )
    }
  }
}

function renderScalarWidget(params: ScalarWidgetRenderParams): JSX.Element {
  const { field, value, isDisabled, controlId } = params
  const schema = field.effectiveSchema
  const emit = (nextVal: unknown): void => params.onUpdateField(field.path, nextVal)

  if (field.widget === 'switch') {
    return renderSwitchControl({
      id: controlId,
      checked: Boolean(value ?? schema.default ?? false),
      isDisabled,
      onChange: emit,
    })
  }
  if (field.widget === 'secret') {
    return (
      <SecretVaultField
        value={value}
        onChange={emit}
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
      <DynamicComboboxField
        value={typeof value === 'string' ? value : ''}
        onChange={emit}
        optionsSource={schema.optionsSource}
        rootValues={params.rootValues}
        parentPath={params.parentPath}
        rpcClient={params.rpcClient}
        placeholder={schema.placeholder}
        isDisabled={isDisabled}
      />
    )
  }
  if (field.widget === 'slider') {
    const sliderValue =
      typeof value === 'number'
        ? value
        : typeof schema.default === 'number'
          ? schema.default
          : (schema.minimum ?? DEFAULT_SLIDER_MIN)
    return renderSliderControl({
      id: controlId,
      schema,
      value: sliderValue,
      isDisabled,
      onChange: emit,
    })
  }
  if (field.widget === 'number') {
    return renderNumberControl({
      id: controlId,
      schema,
      value: value ?? schema.default,
      isDisabled,
      onChange: emit,
    })
  }
  return renderChoiceWidget(params, emit) ?? renderCollectionOrTextWidget(params, emit)
}

/** Recursive grid renderer for nested object properties. */
export function NestedObjectFields(props: {
  readonly objectSchema: JsonSchemaNode
  readonly parentPath: readonly string[]
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly rpcClient: ControlPlaneRpcClient
  readonly entryId?: string
  readonly isReadOnly?: boolean
  readonly showAdvanced?: boolean
  readonly fieldErrors?: Readonly<Record<string, string>>
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onNotify?: SchemaFormNotifyFn
}): JSX.Element {
  const fields = resolveObjectFields(props.objectSchema, props.parentPath, props.projectedSchema)
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {fields.map((child) => (
        <FieldRenderer
          key={child.key}
          field={child}
          rootValues={props.rootValues}
          projectedSchema={props.projectedSchema}
          rpcClient={props.rpcClient}
          entryId={props.entryId}
          isReadOnly={props.isReadOnly}
          showAdvanced={props.showAdvanced}
          fieldErrors={props.fieldErrors}
          onUpdateField={props.onUpdateField}
          onNotify={props.onNotify}
        />
      ))}
    </div>
  )
}

/**
 * Render a single schema field with conditional visibility, L2 restart indicator,
 * concise description, and validation feedback.
 */
export function FieldRenderer(props: FieldRendererProps): JSX.Element | null {
  const controlId = useId()
  const { field, rootValues } = props
  const parentPath = field.path.slice(0, -1)

  if (field.isAdvanced && !props.showAdvanced) return null
  if (
    field.effectiveSchema.visibleWhen !== undefined &&
    !evaluateUiCondition(field.effectiveSchema.visibleWhen, rootValues, parentPath)
  ) {
    return null
  }

  const isConditionallyDisabled =
    field.effectiveSchema.disabledWhen !== undefined &&
    evaluateUiCondition(field.effectiveSchema.disabledWhen, rootValues, parentPath)
  const isDisabled = Boolean(props.isReadOnly) || isConditionallyDisabled

  const isConditionallyRequired =
    field.effectiveSchema.requiredWhen !== undefined &&
    evaluateUiCondition(field.effectiveSchema.requiredWhen, rootValues, parentPath)
  const isRequired = field.isRequiredBase || isConditionallyRequired

  const currentValue = getNestedPathValue(rootValues, field.path)
  const fieldError = props.fieldErrors?.[field.dottedPath]
  const badgeMeta = field.effectiveSchema.badge ? BADGE_META[field.effectiveSchema.badge] : null
  const isRestartRequired = field.reloadTier === 'L2'
  const spanClass = field.span === 'full' ? 'md:col-span-2' : 'md:col-span-1'

  const isSwitchRow = field.widget === 'switch'

  return (
    <div
      data-field-path={field.dottedPath}
      className={`${spanClass} ${
        isSwitchRow ? 'flex items-start justify-between gap-4 py-1' : 'flex flex-col gap-1.5'
      }`}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <label
            htmlFor={controlId}
            className="text-xs font-medium text-[var(--studio-ink-primary)]"
          >
            {field.label}
            {isRequired ? <span className="ml-0.5 text-[var(--studio-danger)]">*</span> : null}
          </label>
          {badgeMeta !== null ? (
            <span
              className={`px-1.5 py-0.25 text-[10px] font-medium rounded-[var(--studio-radius-xs)] border ${badgeMeta.cls}`}
            >
              {badgeMeta.label}
            </span>
          ) : null}
          {isRestartRequired ? (
            <span
              className={`px-1.5 py-0.25 text-[10px] rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.warn}`}
            >
              需重启
            </span>
          ) : null}
          {field.effectiveSchema.helpUrl ? (
            <a
              href={field.effectiveSchema.helpUrl}
              target="_blank"
              rel="noreferrer"
              className="text-[var(--studio-ink-muted)] hover:text-[var(--studio-accent)]"
              title="查看配置文档"
            >
              <ExternalLink className="w-3 h-3" />
            </a>
          ) : null}
        </div>
        {field.description ? (
          <p className="text-[11px] leading-relaxed text-[var(--studio-ink-secondary)]">
            {field.description}
          </p>
        ) : null}
      </div>

      <div className={isSwitchRow ? 'shrink-0 pt-0.5' : 'w-full'}>
        {renderScalarWidget({
          controlId,
          field,
          value: currentValue,
          rootValues,
          parentPath,
          projectedSchema: props.projectedSchema,
          rpcClient: props.rpcClient,
          entryId: props.entryId,
          isDisabled,
          isRequired,
          showAdvanced: Boolean(props.showAdvanced),
          fieldErrors: props.fieldErrors,
          onUpdateField: props.onUpdateField,
          onNotify: props.onNotify,
        })}
        {fieldError ? (
          <p role="alert" className="mt-1 text-[11px] text-[var(--studio-danger)]">
            {fieldError}
          </p>
        ) : null}
      </div>
    </div>
  )
}
