import type { ControlPlaneUiFormAction, ControlPlaneUiPresetSpec } from '@elysia-ai/webui/contracts'
import { ChevronDown, ChevronRight, Play, SlidersHorizontal, Sparkles } from 'lucide-react'
import { type JSX, useCallback, useMemo, useState } from 'react'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../../lib/display-labels.ts'
import { invokeClientRawRpc } from '../../lib/rpc-client.ts'
import {
  applyPresetValues,
  evaluateUiCondition,
  readUiFieldValue,
  setNestedPathValue,
} from '../../lib/ui-condition.ts'
import {
  LunarDiamondDot,
  StudioButton,
  type StudioButtonVariant,
  StudioCollapse,
} from '../ui/index.ts'
import { FieldRenderer } from './FieldRenderer.tsx'
import {
  buildResolvedGroupSections,
  getSchemaPresets,
  getTopLevelFormActions,
  hasAdvancedSchemaItems,
  type ResolvedGroupSection,
  type SchemaFormProps,
} from './schema-types.ts'

const ACTION_VARIANT_MAP: Readonly<Record<string, StudioButtonVariant>> = {
  primary: 'primary',
  ghost: 'ghost',
}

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
        const variant: StudioButtonVariant =
          (action.variant ? ACTION_VARIANT_MAP[action.variant] : undefined) ?? 'secondary'
        return (
          <StudioButton
            key={action.id}
            variant={variant}
            size="sm"
            icon={Play}
            isLoading={isRunning}
            disabled={props.isReadOnly}
            onClick={() => props.onRunAction(action)}
          >
            {action.label}
          </StudioButton>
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
    <div data-schema-presets className="pb-4 studio-hairline-b space-y-2">
      <div className="flex items-center gap-1.5 studio-overline">
        <Sparkles className="w-3.5 h-3.5 text-[var(--studio-accent)]" />
        <span>快速模板</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {props.presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={props.isReadOnly}
            title={preset.description}
            onClick={() => props.onApplyPreset(preset)}
            className="studio-press inline-flex flex-col items-start px-3 py-1.5 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] hover:border-[var(--studio-accent-border)] hover:bg-[var(--studio-accent-soft)] text-left cursor-pointer disabled:opacity-50"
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

function GroupSection(props: {
  readonly section: ResolvedGroupSection
  readonly isCollapsed: boolean
  readonly onToggleCollapse: () => void
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly formProps: SchemaFormProps
  readonly filterMode: 'basic' | 'advanced'
  readonly runningActionId: string | null
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onRunAction: (action: ControlPlaneUiFormAction) => void
}): JSX.Element | null {
  const { section, rootValues, filterMode } = props
  const isSectionAdvanced = Boolean(section.spec.advanced)
  if (filterMode === 'basic' && isSectionAdvanced) return null
  if (
    section.spec.visibleWhen !== undefined &&
    !evaluateUiCondition(section.spec.visibleWhen, rootValues)
  ) {
    return null
  }

  const visibleFields = section.fields.filter((field) => {
    if (filterMode === 'basic' && field.isAdvanced) return false
    if (filterMode === 'advanced' && !isSectionAdvanced && !field.isAdvanced) return false
    if (
      field.effectiveSchema.visibleWhen !== undefined &&
      !evaluateUiCondition(field.effectiveSchema.visibleWhen, rootValues)
    ) {
      return false
    }
    return true
  })

  const visibleActions = filterMode === 'advanced' && !isSectionAdvanced ? [] : section.actions
  if (visibleFields.length === 0 && visibleActions.length === 0) return null

  const isCollapsible = Boolean(section.spec.collapsible)
  const fieldsGrid = (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
      {visibleFields.map((field) => (
        <FieldRenderer
          key={field.dottedPath}
          field={field}
          rootValues={rootValues}
          projectedSchema={props.formProps.projectedSchema}
          rpcClient={props.formProps.rpcClient}
          entryId={props.formProps.entryId}
          isReadOnly={props.formProps.readOnly}
          showAdvanced={filterMode === 'advanced'}
          fieldErrors={props.formProps.fieldErrors}
          onUpdateField={props.onUpdateField}
          onNotify={props.formProps.onNotify}
        />
      ))}
    </div>
  )

  return (
    <section
      data-schema-group={section.spec.id}
      className="pt-5 studio-hairline-t first:border-t-0 first:pt-0 space-y-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          {isCollapsible ? (
            <button
              type="button"
              aria-expanded={!props.isCollapsed}
              onClick={props.onToggleCollapse}
              className="flex items-center gap-1.5 text-left studio-overline text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
            >
              {props.isCollapsed ? (
                <ChevronRight className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
              <span>{section.spec.title}</span>
            </button>
          ) : (
            <h3 className="studio-overline text-[var(--studio-ink-secondary)]">
              {section.spec.title}
            </h3>
          )}
          {section.spec.description ? (
            <p className="text-xs text-[var(--studio-ink-muted)] truncate">
              {section.spec.description}
            </p>
          ) : null}
        </div>
        {visibleActions.length > 0 ? (
          <ActionButtonRow
            actions={visibleActions}
            rootValues={rootValues}
            isReadOnly={Boolean(props.formProps.readOnly)}
            runningActionId={props.runningActionId}
            onRunAction={props.onRunAction}
          />
        ) : null}
      </div>

      {isCollapsible ? (
        <StudioCollapse isOpen={!props.isCollapsed}>{fieldsGrid}</StudioCollapse>
      ) : (
        fieldsGrid
      )}
    </section>
  )
}

function AdvancedSchemaSection(props: {
  readonly sections: readonly ResolvedGroupSection[]
  readonly isShowingAdvanced: boolean
  readonly onToggleAdvanced: () => void
  readonly collapsedByGroup: Readonly<Record<string, boolean>>
  readonly onToggleCollapse: (groupId: string) => void
  readonly formProps: SchemaFormProps
  readonly runningActionId: string | null
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onRunAction: (action: ControlPlaneUiFormAction) => void
}): JSX.Element {
  return (
    <div className="space-y-3 pt-2">
      <div className="flex items-center gap-3">
        <span className="studio-overline shrink-0">高级</span>
        <div className="flex-1 h-px bg-[var(--studio-hairline)]" />
        <StudioButton
          variant="ghost"
          size="xs"
          icon={SlidersHorizontal}
          aria-expanded={props.isShowingAdvanced}
          onClick={props.onToggleAdvanced}
        >
          {props.isShowingAdvanced ? '隐藏高级配置' : '显示高级配置'}
        </StudioButton>
      </div>
      <StudioCollapse testId="schema-advanced-collapse" isOpen={props.isShowingAdvanced}>
        <div className="space-y-5 pt-2">
          {props.sections.map((section) => (
            <GroupSection
              key={`${section.spec.id}-adv`}
              section={section}
              isCollapsed={Boolean(props.collapsedByGroup[section.spec.id])}
              onToggleCollapse={() => props.onToggleCollapse(section.spec.id)}
              rootValues={props.formProps.value}
              formProps={props.formProps}
              filterMode="advanced"
              runningActionId={props.runningActionId}
              onUpdateField={props.onUpdateField}
              onRunAction={props.onRunAction}
            />
          ))}
        </div>
      </StudioCollapse>
    </div>
  )
}

/**
 * Declarative configuration form engine rendering hairline-separated sections,
 * collapsible advanced settings, conditional fields, encrypted secret selectors,
 * and live option comboboxes.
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

  const [isShowingAdvanced, setIsShowingAdvanced] = useState(false)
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
      props.onNotify?.(`已应用模板「${preset.label}」`, 'success')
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
        const errMsg = extractErrorMessage(error, '操作执行失败')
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
        className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)] rounded-[var(--studio-radius-md)] border border-dashed border-[var(--studio-hairline-strong)]"
      >
        该插件无需额外配置项，启用后即可运行。
      </div>
    )
  }

  return (
    <div data-schema-form className={`space-y-5 ${props.className ?? ''}`}>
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
          role={actionStatus.tone === 'error' ? 'alert' : 'status'}
          className={`flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${
            actionStatus.tone === 'success' ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
          }`}
        >
          <LunarDiamondDot tone={actionStatus.tone === 'success' ? 'ok' : 'danger'} sizePx={5} />
          <span>{actionStatus.message}</span>
        </div>
      ) : null}

      <div className="space-y-5">
        {sections.map((section) => (
          <GroupSection
            key={section.spec.id}
            section={section}
            isCollapsed={Boolean(collapsedByGroup[section.spec.id])}
            onToggleCollapse={() => toggleGroupCollapse(section.spec.id)}
            rootValues={props.value}
            formProps={props}
            filterMode="basic"
            runningActionId={runningActionId}
            onUpdateField={handleUpdateField}
            onRunAction={(action) => void handleRunAction(action)}
          />
        ))}
      </div>

      {hasAdvanced ? (
        <AdvancedSchemaSection
          sections={sections}
          isShowingAdvanced={isShowingAdvanced}
          onToggleAdvanced={() => setIsShowingAdvanced((prev) => !prev)}
          collapsedByGroup={collapsedByGroup}
          onToggleCollapse={toggleGroupCollapse}
          formProps={props}
          runningActionId={runningActionId}
          onUpdateField={handleUpdateField}
          onRunAction={(action) => void handleRunAction(action)}
        />
      ) : null}
    </div>
  )
}
