import type { ControlPlaneUiFormAction, ControlPlaneUiPresetSpec } from '@elysia-ai/webui/contracts'
import { ChevronDown, ChevronRight, Loader2, Play, SlidersHorizontal, Sparkles } from 'lucide-react'
import { type JSX, useCallback, useMemo, useState } from 'react'
import { invokeClientRawRpc } from '../../lib/rpc-client.ts'
import {
  applyPresetValues,
  evaluateUiCondition,
  readUiFieldValue,
  setNestedPathValue,
} from '../../lib/ui-condition.ts'
import { FieldRenderer } from './FieldRenderer.tsx'
import {
  buildResolvedGroupSections,
  getSchemaPresets,
  getTopLevelFormActions,
  hasAdvancedSchemaItems,
  type ResolvedGroupSection,
  type SchemaFormProps,
} from './schema-types.ts'

function buildActionParams(
  action: ControlPlaneUiFormAction,
  rootValues: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const params: Record<string, unknown> = {}
  for (const fieldPath of action.paramsFromFields ?? []) {
    const val = readUiFieldValue(rootValues, fieldPath)
    if (val !== undefined) {
      const leafKey = fieldPath.split(/[./]/).pop() ?? fieldPath
      params[leafKey] = val
    }
  }
  return params
}

function extractActionApplyValue(result: unknown): unknown {
  if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    const record = result as Readonly<Record<string, unknown>>
    if (Array.isArray(record.items)) return record.items
    if (record.value !== undefined) return record.value
  }
  return result
}

function ActionButtonRow(props: {
  readonly actions: readonly ControlPlaneUiFormAction[]
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly isReadOnly: boolean
  readonly runningActionId: string | null
  readonly onRunAction: (action: ControlPlaneUiFormAction) => void
}): JSX.Element | null {
  const visibleActions = props.actions.filter(
    (action) =>
      action.visibleWhen === undefined || evaluateUiCondition(action.visibleWhen, props.rootValues),
  )
  if (visibleActions.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-2">
      {visibleActions.map((action) => {
        const isRunning = props.runningActionId === action.id
        const variantClass =
          action.variant === 'primary'
            ? 'bg-[var(--studio-accent)] text-white border-[var(--studio-accent)] hover:opacity-90'
            : action.variant === 'ghost'
              ? 'bg-transparent text-[var(--studio-ink-secondary)] border-transparent hover:bg-[var(--studio-surface-hover)]'
              : 'bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] border-[var(--studio-hairline-strong)] hover:bg-[var(--studio-surface-hover)]'
        return (
          <button
            key={action.id}
            type="button"
            disabled={props.isReadOnly || isRunning}
            onClick={() => props.onRunAction(action)}
            className={`inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded border cursor-pointer disabled:opacity-50 ${variantClass}`}
          >
            {isRunning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3 h-3" />
            )}
            <span>{action.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function PresetsBar(props: {
  readonly presets: readonly ControlPlaneUiPresetSpec[]
  readonly isReadOnly: boolean
  readonly onApplyPreset: (preset: ControlPlaneUiPresetSpec) => void
}): JSX.Element | null {
  if (props.presets.length === 0) return null
  return (
    <div
      data-schema-presets
      className="p-3 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] space-y-2"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--studio-ink-secondary)]">
        <Sparkles className="w-3.5 h-3.5 text-[var(--studio-accent)]" />
        <span>快速预设模板</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {props.presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={props.isReadOnly}
            title={preset.description}
            onClick={() => props.onApplyPreset(preset)}
            className="inline-flex flex-col items-start px-3 py-1.5 rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] hover:border-[var(--studio-accent)] hover:bg-[var(--studio-accent-soft)] text-left cursor-pointer disabled:opacity-50 transition-colors"
          >
            <span className="text-xs font-medium text-[var(--studio-ink-primary)]">
              {preset.label}
            </span>
            {preset.description ? (
              <span className="text-[11px] text-[var(--studio-ink-muted)]">
                {preset.description}
              </span>
            ) : null}
          </button>
        ))}
      </div>
    </div>
  )
}

function GroupSectionCard(props: {
  readonly section: ResolvedGroupSection
  readonly isCollapsed: boolean
  readonly onToggleCollapse: () => void
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly formProps: SchemaFormProps
  readonly showAdvanced: boolean
  readonly runningActionId: string | null
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onRunAction: (action: ControlPlaneUiFormAction) => void
}): JSX.Element | null {
  const { section, rootValues } = props
  if (section.spec.advanced && !props.showAdvanced) return null
  if (
    section.spec.visibleWhen !== undefined &&
    !evaluateUiCondition(section.spec.visibleWhen, rootValues)
  ) {
    return null
  }

  const visibleFields = section.fields.filter((field) => {
    if (field.isAdvanced && !props.showAdvanced) return false
    if (
      field.effectiveSchema.visibleWhen !== undefined &&
      !evaluateUiCondition(field.effectiveSchema.visibleWhen, rootValues)
    ) {
      return false
    }
    return true
  })

  if (visibleFields.length === 0 && section.actions.length === 0) return null

  const isCollapsible = Boolean(section.spec.collapsible)

  return (
    <section
      data-schema-group={section.spec.id}
      className="rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] overflow-hidden"
    >
      <div
        className={`flex items-center justify-between gap-3 px-4 py-3 bg-[var(--studio-surface-subtle)] ${
          !props.isCollapsed ? 'studio-hairline-b' : ''
        }`}
      >
        <div className="min-w-0">
          {isCollapsible ? (
            <button
              type="button"
              onClick={props.onToggleCollapse}
              className="flex items-center gap-1.5 text-left text-sm font-semibold text-[var(--studio-ink-primary)] cursor-pointer"
            >
              {props.isCollapsed ? (
                <ChevronRight className="w-4 h-4 text-[var(--studio-ink-muted)]" />
              ) : (
                <ChevronDown className="w-4 h-4 text-[var(--studio-ink-muted)]" />
              )}
              <span>{section.spec.title}</span>
            </button>
          ) : (
            <h3 className="text-sm font-semibold text-[var(--studio-ink-primary)]">
              {section.spec.title}
            </h3>
          )}
          {section.spec.description ? (
            <p className="mt-0.5 text-xs text-[var(--studio-ink-secondary)]">
              {section.spec.description}
            </p>
          ) : null}
        </div>
        {section.actions.length > 0 ? (
          <ActionButtonRow
            actions={section.actions}
            rootValues={rootValues}
            isReadOnly={Boolean(props.formProps.readOnly)}
            runningActionId={props.runningActionId}
            onRunAction={props.onRunAction}
          />
        ) : null}
      </div>

      {!props.isCollapsed ? (
        <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
          {visibleFields.map((field) => (
            <FieldRenderer
              key={field.dottedPath}
              field={field}
              rootValues={rootValues}
              projectedSchema={props.formProps.projectedSchema}
              rpcClient={props.formProps.rpcClient}
              entryId={props.formProps.entryId}
              isReadOnly={props.formProps.readOnly}
              showAdvanced={props.showAdvanced}
              fieldErrors={props.formProps.fieldErrors}
              onUpdateField={props.onUpdateField}
              onNotify={props.formProps.onNotify}
            />
          ))}
        </div>
      ) : null}
    </section>
  )
}

/**
 * Declarative Zod v4 Draft 2020-12 configuration form engine.
 *
 * Renders grouped cards (`uiGroups`), one-click templates (`uiPresets`), in-form RPC action
 * buttons (`uiActions`), live conditional visibility/disabled/required rules (`visibleWhen`,
 * `disabledWhen`, `requiredWhen`), Vault secret bindings (`SecretVaultField`), live RPC
 * comboboxes (`DynamicComboboxField`), and L0/L1/L2 hot-reload tier indicators with zero
 * custom frontend code required from plugin authors.
 */
export function SchemaForm(props: SchemaFormProps): JSX.Element {
  const sections = useMemo(
    () => buildResolvedGroupSections(props.projectedSchema),
    [props.projectedSchema],
  )
  const presets = useMemo(() => getSchemaPresets(props.projectedSchema), [props.projectedSchema])
  const topActions = useMemo(
    () => getTopLevelFormActions(props.projectedSchema),
    [props.projectedSchema],
  )
  const hasAdvanced = useMemo(() => hasAdvancedSchemaItems(sections), [sections])

  const [showAdvanced, setShowAdvanced] = useState(false)
  const [runningActionId, setRunningActionId] = useState<string | null>(null)
  const [actionStatus, setActionStatus] = useState<{
    readonly tone: 'success' | 'error'
    readonly message: string
  } | null>(null)
  const [collapsedByGroup, setCollapsedByGroup] = useState<Readonly<Record<string, boolean>>>(
    () => {
      const initial: Record<string, boolean> = {}
      for (const section of sections) {
        if (section.spec.collapsible && section.spec.defaultCollapsed) {
          initial[section.spec.id] = true
        }
      }
      return initial
    },
  )

  const handleUpdateField = useCallback(
    (path: readonly string[], nextValue: unknown): void => {
      props.onChange(setNestedPathValue(props.value, path, nextValue))
    },
    [props.onChange, props.value],
  )

  const handleApplyPreset = useCallback(
    (preset: ControlPlaneUiPresetSpec): void => {
      props.onChange(applyPresetValues(props.value, preset.values))
      props.onNotify?.(`已应用预设「${preset.label}」`, 'success')
    },
    [props.onChange, props.onNotify, props.value],
  )

  const handleRunAction = useCallback(
    async (action: ControlPlaneUiFormAction): Promise<void> => {
      setRunningActionId(action.id)
      setActionStatus(null)
      try {
        const params = buildActionParams(action, props.value)
        const result = await invokeClientRawRpc(props.rpcClient, action.rpc, params)
        if (action.applyResultToField) {
          const segments = action.applyResultToField.split('.').filter((seg) => seg.length > 0)
          props.onChange(setNestedPathValue(props.value, segments, extractActionApplyValue(result)))
        }
        const okMessage = `「${action.label}」执行成功`
        setActionStatus({ tone: 'success', message: okMessage })
        props.onNotify?.(okMessage, 'success')
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : '操作执行失败'
        setActionStatus({ tone: 'error', message: `「${action.label}」失败：${errMsg}` })
        props.onNotify?.(errMsg, 'error')
      } finally {
        setRunningActionId(null)
      }
    },
    [props.onChange, props.onNotify, props.rpcClient, props.value],
  )

  const toggleGroupCollapse = useCallback((groupId: string): void => {
    setCollapsedByGroup((prev) => ({ ...prev, [groupId]: !prev[groupId] }))
  }, [])

  if (sections.length === 0) {
    return (
      <div
        data-schema-form-empty
        className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)] rounded-lg border border-dashed border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)]"
      >
        该插件无需额外可视化配置项，启用后即可运行。
      </div>
    )
  }

  return (
    <div data-schema-form className={`space-y-4 ${props.className ?? ''}`}>
      <PresetsBar
        presets={presets}
        isReadOnly={Boolean(props.readOnly)}
        onApplyPreset={handleApplyPreset}
      />

      {topActions.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ActionButtonRow
            actions={topActions}
            rootValues={props.value}
            isReadOnly={Boolean(props.readOnly)}
            runningActionId={runningActionId}
            onRunAction={(action) => void handleRunAction(action)}
          />
        </div>
      ) : null}

      {actionStatus !== null ? (
        <div
          role="status"
          className={`px-3 py-2 text-xs rounded border ${
            actionStatus.tone === 'success'
              ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
              : 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
          }`}
        >
          {actionStatus.message}
        </div>
      ) : null}

      {sections.map((section) => (
        <GroupSectionCard
          key={section.spec.id}
          section={section}
          isCollapsed={Boolean(collapsedByGroup[section.spec.id])}
          onToggleCollapse={() => toggleGroupCollapse(section.spec.id)}
          rootValues={props.value}
          formProps={props}
          showAdvanced={showAdvanced}
          runningActionId={runningActionId}
          onUpdateField={handleUpdateField}
          onRunAction={(action) => void handleRunAction(action)}
        />
      ))}

      {hasAdvanced ? (
        <div className="flex items-center justify-start pt-1">
          <button
            type="button"
            onClick={() => setShowAdvanced((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>{showAdvanced ? '隐藏高级配置' : '显示高级配置'}</span>
          </button>
        </div>
      ) : null}
    </div>
  )
}
