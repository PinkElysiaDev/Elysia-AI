import type { ControlPlaneProjectedConfigSchema } from '@elysia-ai/webui/contracts'
import { ExternalLink } from 'lucide-react'
import { type JSX, useId } from 'react'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  evaluateUiCondition,
  getNestedPathValue,
  setNestedPathValue,
} from '../../lib/ui-condition.ts'
import { StudioBadge, type StudioBadgeTone, StudioSettingRow } from '../ui/index.ts'
import { renderScalarWidget } from './ScalarWidgets.tsx'
import {
  type JsonSchemaNode,
  type ResolvedFieldSpec,
  resolveObjectFields,
  type SchemaFormNotifyFn,
  type SchemaWidgetKind,
} from './schema-types.ts'

const BADGE_META: Readonly<
  Record<
    'experimental' | 'deprecated' | 'recommended',
    { readonly label: string; readonly tone: StudioBadgeTone }
  >
> = {
  recommended: { label: '推荐', tone: 'ok' },
  experimental: { label: '实验性', tone: 'warn' },
  deprecated: { label: '已弃用', tone: 'danger' },
}

const STACKED_WIDGETS: ReadonlySet<SchemaWidgetKind> = new Set([
  'tags',
  'kv-table',
  'object-list',
  'textarea',
  'code',
  'multi-select',
])

/** Props accepted by {@link FieldRenderer}. */
export interface FieldRendererProps {
  readonly field: ResolvedFieldSpec
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly rpcClient: ControlPlaneRpcClient
  readonly entryId?: string
  readonly isReadOnly?: boolean
  readonly isParentDisabled?: boolean
  readonly shouldShowAdvanced?: boolean
  readonly fieldErrors?: Readonly<Record<string, string>>
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onNotify?: SchemaFormNotifyFn
}

function renderRequiredMark(isRequired: boolean): JSX.Element | null {
  if (!isRequired) return null
  return <span className="ml-0.5 text-[var(--studio-danger)]">*</span>
}

function renderFieldMetaTrailing(params: {
  readonly field: ResolvedFieldSpec
  readonly isRestartRequired: boolean
}): JSX.Element | undefined {
  const badgeMeta = params.field.effectiveSchema.badge
    ? BADGE_META[params.field.effectiveSchema.badge]
    : null
  const helpUrl = params.field.effectiveSchema.helpUrl
  if (badgeMeta === null && !params.isRestartRequired && !helpUrl) {
    return undefined
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {badgeMeta !== null && <StudioBadge tone={badgeMeta.tone}>{badgeMeta.label}</StudioBadge>}
      {params.isRestartRequired && <StudioBadge tone="warn">需重启</StudioBadge>}
      {helpUrl && (
        <a
          href={helpUrl}
          target="_blank"
          rel="noreferrer"
          className="text-[var(--studio-ink-muted)] hover:text-[var(--studio-accent)]"
          title="查看配置文档"
        >
          <ExternalLink className="w-3 h-3" />
        </a>
      )}
    </span>
  )
}

/** Full-width divided renderer for nested object properties without vertical left bars. */
export function NestedObjectFields(props: {
  readonly objectSchema: JsonSchemaNode
  readonly parentPath: readonly string[]
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly rpcClient: ControlPlaneRpcClient
  readonly entryId?: string
  readonly isReadOnly?: boolean
  readonly isParentDisabled?: boolean
  readonly shouldShowAdvanced?: boolean
  readonly fieldErrors?: Readonly<Record<string, string>>
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onNotify?: SchemaFormNotifyFn
}): JSX.Element {
  const fields = resolveObjectFields(props.objectSchema, props.parentPath, props.projectedSchema)
  return (
    <div className="w-full divide-y divide-[var(--studio-hairline)]">
      {fields.map((child) => (
        <FieldRenderer
          key={child.key}
          field={child}
          rootValues={props.rootValues}
          projectedSchema={props.projectedSchema}
          rpcClient={props.rpcClient}
          entryId={props.entryId}
          isReadOnly={props.isReadOnly}
          isParentDisabled={props.isParentDisabled}
          shouldShowAdvanced={props.shouldShowAdvanced}
          fieldErrors={props.fieldErrors}
          onUpdateField={props.onUpdateField}
          onNotify={props.onNotify}
        />
      ))}
    </div>
  )
}

function ObjectFieldSection(props: {
  readonly fieldProps: FieldRendererProps
  readonly isRequired: boolean
  readonly isDisabled: boolean
  readonly fieldError: string | undefined
  readonly metaTrailing: JSX.Element | undefined
}): JSX.Element {
  const { fieldProps, isRequired, isDisabled, fieldError, metaTrailing } = props
  const { field, rootValues } = fieldProps
  return (
    <div data-field-path={field.dottedPath} data-schema-widget="object" className="w-full">
      <div className="w-full px-5 py-3 bg-[var(--studio-surface-subtle)]/65 studio-hairline-b space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-[var(--studio-ink-primary)]">
            {field.label}
            {renderRequiredMark(isRequired)}
          </span>
          {metaTrailing}
        </div>
        {field.description ? (
          <p className="text-xs leading-relaxed text-[var(--studio-ink-muted)]">
            {field.description}
          </p>
        ) : null}
        {fieldError ? (
          <p role="alert" className="mt-1 text-xs text-[var(--studio-danger)]">
            {fieldError}
          </p>
        ) : null}
      </div>
      <NestedObjectFields
        objectSchema={field.effectiveSchema}
        parentPath={field.path}
        rootValues={rootValues}
        projectedSchema={fieldProps.projectedSchema}
        rpcClient={fieldProps.rpcClient}
        entryId={fieldProps.entryId}
        isReadOnly={fieldProps.isReadOnly}
        isParentDisabled={isDisabled}
        shouldShowAdvanced={fieldProps.shouldShowAdvanced}
        fieldErrors={fieldProps.fieldErrors}
        onUpdateField={fieldProps.onUpdateField}
        onNotify={fieldProps.onNotify}
      />
    </div>
  )
}

/**
 * Render a single schema field as a 100%-width {@link StudioSettingRow} or a full-width
 * nested object sub-section banner, eliminating jagged columns and vertical left stripes.
 */
export function FieldRenderer(props: FieldRendererProps): JSX.Element | null {
  const controlId = useId()
  const { field, rootValues } = props
  const parentPath = field.path.slice(0, -1)

  const isFieldHidden =
    (field.isAdvanced && !props.shouldShowAdvanced) ||
    (field.effectiveSchema.visibleWhen !== undefined &&
      !evaluateUiCondition(field.effectiveSchema.visibleWhen, rootValues, parentPath))
  if (isFieldHidden) return null

  const isConditionallyDisabled =
    field.effectiveSchema.disabledWhen !== undefined &&
    evaluateUiCondition(field.effectiveSchema.disabledWhen, rootValues, parentPath)
  const isDisabled =
    Boolean(props.isReadOnly) || Boolean(props.isParentDisabled) || isConditionallyDisabled

  const isConditionallyRequired =
    field.effectiveSchema.requiredWhen !== undefined &&
    evaluateUiCondition(field.effectiveSchema.requiredWhen, rootValues, parentPath)
  const isRequired = field.isRequiredBase || isConditionallyRequired

  const currentValue = getNestedPathValue(rootValues, field.path)
  const fieldError = props.fieldErrors?.[field.dottedPath]
  const isRestartRequired = field.reloadTier === 'L2'
  const metaTrailing = renderFieldMetaTrailing({ field, isRestartRequired })

  if (field.widget === 'object') {
    return (
      <ObjectFieldSection
        fieldProps={props}
        isRequired={isRequired}
        isDisabled={isDisabled}
        fieldError={fieldError}
        metaTrailing={metaTrailing}
      />
    )
  }

  const labelNode = (
    <>
      {field.label}
      {renderRequiredMark(isRequired)}
    </>
  )
  const layout = STACKED_WIDGETS.has(field.widget) ? 'stacked' : 'inline'

  return (
    <div data-field-path={field.dottedPath} className="w-full">
      <StudioSettingRow
        label={labelNode}
        description={field.description}
        htmlFor={controlId}
        layout={layout}
        labelTrailing={metaTrailing}
      >
        <div
          className={
            layout === 'stacked'
              ? 'w-full space-y-1.5'
              : 'flex w-full flex-col items-stretch md:items-end space-y-1.5'
          }
        >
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
            onUpdateField: props.onUpdateField,
            onNotify: props.onNotify,
            renderObjectListItem: (itemParams) => (
              <NestedObjectFields
                objectSchema={itemParams.itemSchema}
                parentPath={itemParams.itemPath}
                rootValues={rootValues}
                projectedSchema={itemParams.projectedSchema}
                rpcClient={itemParams.rpcClient}
                entryId={itemParams.entryId}
                isReadOnly={itemParams.isDisabled}
                shouldShowAdvanced={props.shouldShowAdvanced}
                onUpdateField={(relativePath, nextValue) => {
                  const localPath = relativePath.slice(itemParams.itemPath.length)
                  itemParams.onItemChange(
                    setNestedPathValue(itemParams.itemValue, localPath, nextValue),
                  )
                }}
                onNotify={itemParams.onNotify}
              />
            ),
          })}
          {fieldError ? (
            <p role="alert" className="text-xs text-[var(--studio-danger)]">
              {fieldError}
            </p>
          ) : null}
        </div>
      </StudioSettingRow>
    </div>
  )
}
