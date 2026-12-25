import type {
  ControlPlaneUiConditionExpr,
  ControlPlaneUiFormAction,
  ControlPlaneUiPresetSpec,
} from '@elysia-ai/webui/contracts'
import { ChevronDown, ChevronRight, Play, SlidersHorizontal, Sparkles } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../../lib/display-labels.ts'
import { invokeClientRawRpc } from '../../lib/rpc-client.ts'
import {
  applyPresetValues,
  evaluateUiCondition,
  setNestedPathValue,
} from '../../lib/ui-condition.ts'
import { highlightAndScrollElement } from '../../lib/unsaved-draft-diff.ts'
import {
  LunarDiamondDot,
  StudioButton,
  type StudioButtonVariant,
  StudioCollapse,
  StudioSectionCard,
} from '../ui/index.ts'
import { FieldRenderer } from './FieldRenderer.tsx'
import {
  ADVANCED_SECTION_SUFFIX,
  buildResolvedGroupSections,
  buildSchemaDefaultConfig,
  extractRpcFieldParams,
  getFlattenedSoleObjectField,
  getSchemaPresets,
  getTopLevelFormActions,
  hasAdvancedSchemaItems,
  isPlainRecord,
  mergeSchemaDefaultsWithValues,
  type ResolvedFieldSpec,
  type ResolvedGroupSection,
  resolveObjectFields,
  type SchemaFormLocateRequest,
  type SchemaFormProps,
} from './schema-types.ts'

const STATUS_DOT_SIZE_PX = 5
// Must exceed `--studio-duration-unfold` (300ms) so nested StudioCollapse heights settle before measuring.
const LOCATE_POST_UNFOLD_DELAY_MS = 320
const LOCATE_IMMEDIATE_DELAY_MS = 24
const EMPTY_SECTION_FIELDS = { fields: [], isParentDisabled: false } as const
const ACTION_VARIANT_MAP: Readonly<Record<string, StudioButtonVariant>> = {
  primary: 'primary',
  ghost: 'ghost',
}

function isConditionSatisfied(
  condition: ControlPlaneUiConditionExpr | undefined,
  rootValues: Readonly<Record<string, unknown>>,
  parentPath?: readonly string[],
): boolean {
  return condition === undefined || evaluateUiCondition(condition, rootValues, parentPath)
}

function extractActionApplyValue(result: unknown): unknown {
  if (isPlainRecord(result)) {
    if (Array.isArray(result.items)) return result.items
    if (result.value !== undefined) return result.value
  }
  return result
}

function buildInitialCollapsedGroups(
  sections: readonly ResolvedGroupSection[],
): Readonly<Record<string, boolean>> {
  const initial: Record<string, boolean> = {}
  for (const section of sections) {
    if (section.spec.collapsible && section.spec.defaultCollapsed) {
      initial[section.spec.id] = true
    }
  }
  return initial
}

function isFieldVisibleInMode(params: {
  readonly field: ResolvedFieldSpec
  readonly filterMode: 'basic' | 'advanced'
  readonly shouldIncludeAllAdvanced: boolean
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly parentPath?: readonly string[]
}): boolean {
  const { field, filterMode, shouldIncludeAllAdvanced, rootValues, parentPath } = params
  const isExcludedByMode =
    (filterMode === 'basic' && field.isAdvanced) ||
    (filterMode === 'advanced' && !shouldIncludeAllAdvanced && !field.isAdvanced)
  if (isExcludedByMode) return false
  return isConditionSatisfied(field.effectiveSchema.visibleWhen, rootValues, parentPath)
}

function resolveVisibleSectionFields(params: {
  readonly section: ResolvedGroupSection
  readonly formProps: SchemaFormProps
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly filterMode: 'basic' | 'advanced'
}): {
  readonly fields: readonly ResolvedFieldSpec[]
  readonly isParentDisabled: boolean
} {
  const { section, formProps, rootValues, filterMode } = params
  const isSectionAdvanced = Boolean(section.spec.advanced)
  const flattenedObject = getFlattenedSoleObjectField(section)

  if (flattenedObject !== null) {
    const isFlattenedHidden =
      (filterMode === 'basic' && flattenedObject.isAdvanced) ||
      !isConditionSatisfied(flattenedObject.effectiveSchema.visibleWhen, rootValues)
    if (isFlattenedHidden) return EMPTY_SECTION_FIELDS
    const isParentDisabled =
      flattenedObject.effectiveSchema.disabledWhen !== undefined &&
      evaluateUiCondition(flattenedObject.effectiveSchema.disabledWhen, rootValues)
    const childFields = resolveObjectFields(
      flattenedObject.effectiveSchema,
      flattenedObject.path,
      formProps.projectedSchema,
    )
    const shouldIncludeAllAdvanced = isSectionAdvanced || flattenedObject.isAdvanced
    const visibleChildren = childFields.filter((child) =>
      isFieldVisibleInMode({
        field: child,
        filterMode,
        shouldIncludeAllAdvanced,
        rootValues,
        parentPath: flattenedObject.path,
      }),
    )
    return { fields: visibleChildren, isParentDisabled }
  }

  const visibleFields = section.fields.filter((field) =>
    isFieldVisibleInMode({
      field,
      filterMode,
      shouldIncludeAllAdvanced: isSectionAdvanced,
      rootValues,
    }),
  )
  return { fields: visibleFields, isParentDisabled: false }
}

function ActionButtonRow(props: {
  readonly actions: readonly ControlPlaneUiFormAction[]
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly isReadOnly: boolean
  readonly runningActionId: string | null
  readonly onRunAction: (action: ControlPlaneUiFormAction) => void
}): JSX.Element | null {
  const visibleActions = props.actions.filter((action) =>
    isConditionSatisfied(action.visibleWhen, props.rootValues),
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
    <div data-schema-presets className="studio-crystal p-4 space-y-2.5">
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

function escapeCssIdentifier(rawId: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(rawId)
  }
  return rawId.replace(/["\\]/g, '\\$&')
}

function findLocateTargetElement(request: SchemaFormLocateRequest): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const escaped = escapeCssIdentifier(request.targetId)
  if (request.kind === 'field') {
    return document.querySelector<HTMLElement>(`[data-field-path="${escaped}"]`)
  }
  return (
    document.querySelector<HTMLElement>(`[data-schema-section="${escaped}"]`) ??
    document.querySelector<HTMLElement>(`[data-schema-group="${escaped}"]`)
  )
}

function stripAdvancedSectionSuffix(sectionId: string): string {
  return sectionId.endsWith(ADVANCED_SECTION_SUFFIX)
    ? sectionId.slice(0, -ADVANCED_SECTION_SUFFIX.length)
    : sectionId
}

function isSectionEffectivelyCollapsed(
  section: ResolvedGroupSection | undefined,
  collapsedByGroup: Readonly<Record<string, boolean>>,
): boolean {
  if (!section?.spec.collapsible) return false
  return collapsedByGroup[section.spec.id] ?? Boolean(section.spec.defaultCollapsed)
}

function resolveLocateGroupId(request: SchemaFormLocateRequest): string | undefined {
  if (request.groupId !== undefined) return request.groupId
  return request.kind === 'section' ? stripAdvancedSectionSuffix(request.targetId) : undefined
}

function expandLocateAncestors(params: {
  readonly locateRequest: SchemaFormLocateRequest
  readonly sections: readonly ResolvedGroupSection[]
  readonly isShowingAdvanced: boolean
  readonly collapsedByGroup: Readonly<Record<string, boolean>>
  readonly setIsShowingAdvanced: (isShowing: boolean) => void
  readonly setCollapsedByGroup: (
    updater: (prev: Readonly<Record<string, boolean>>) => Readonly<Record<string, boolean>>,
  ) => void
}): boolean {
  const {
    locateRequest,
    sections,
    isShowingAdvanced,
    collapsedByGroup,
    setIsShowingAdvanced,
    setCollapsedByGroup,
  } = params
  const isAdvancedTarget =
    Boolean(locateRequest.isAdvanced) ||
    (locateRequest.kind === 'section' && locateRequest.targetId.endsWith(ADVANCED_SECTION_SUFFIX))
  const shouldUnfoldAdvanced = isAdvancedTarget && !isShowingAdvanced
  if (shouldUnfoldAdvanced) {
    setIsShowingAdvanced(true)
  }

  const groupIdToExpand = resolveLocateGroupId(locateRequest)
  if (groupIdToExpand === undefined || groupIdToExpand.length === 0) {
    return shouldUnfoldAdvanced
  }

  const targetSection = sections.find((section) => section.spec.id === groupIdToExpand)
  const shouldUnfoldGroup = isSectionEffectivelyCollapsed(targetSection, collapsedByGroup)
  setCollapsedByGroup((prev) =>
    prev[groupIdToExpand] === false ? prev : { ...prev, [groupIdToExpand]: false },
  )
  return shouldUnfoldAdvanced || shouldUnfoldGroup
}

function useSchemaLocateEffect(params: {
  readonly locateRequest?: SchemaFormLocateRequest | null
  readonly sections: readonly ResolvedGroupSection[]
  readonly isShowingAdvanced: boolean
  readonly collapsedByGroup: Readonly<Record<string, boolean>>
  readonly setIsShowingAdvanced: (isShowing: boolean) => void
  readonly setCollapsedByGroup: (
    updater: (prev: Readonly<Record<string, boolean>>) => Readonly<Record<string, boolean>>,
  ) => void
}): void {
  const {
    locateRequest,
    sections,
    isShowingAdvanced,
    collapsedByGroup,
    setIsShowingAdvanced,
    setCollapsedByGroup,
  } = params
  const lastHandledNonceRef = useRef<number | null>(null)
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const locateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Read live collapse flags via ref so unfolding state updates do not re-trigger/cancel this effect.
  const liveStateRef = useRef({ sections, isShowingAdvanced, collapsedByGroup })
  liveStateRef.current = { sections, isShowingAdvanced, collapsedByGroup }

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
      if (locateTimerRef.current !== null) clearTimeout(locateTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!locateRequest || lastHandledNonceRef.current === locateRequest.nonce) return
    lastHandledNonceRef.current = locateRequest.nonce

    const shouldWaitForUnfold = expandLocateAncestors({
      locateRequest,
      sections: liveStateRef.current.sections,
      isShowingAdvanced: liveStateRef.current.isShowingAdvanced,
      collapsedByGroup: liveStateRef.current.collapsedByGroup,
      setIsShowingAdvanced,
      setCollapsedByGroup,
    })
    const delayMs = shouldWaitForUnfold ? LOCATE_POST_UNFOLD_DELAY_MS : LOCATE_IMMEDIATE_DELAY_MS
    const align = locateRequest.kind === 'section' ? 'start' : 'center'
    const shouldFocus = locateRequest.kind === 'field'

    let rafId: number | null = null
    const scheduleLookup = (): void => {
      if (locateTimerRef.current !== null) clearTimeout(locateTimerRef.current)
      locateTimerRef.current = setTimeout(() => {
        const element = findLocateTargetElement(locateRequest)
        if (!element) return
        if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
        pulseTimerRef.current = highlightAndScrollElement(element, { shouldFocus, align })
      }, delayMs)
    }

    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(scheduleLookup)
    } else {
      scheduleLookup()
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      if (locateTimerRef.current !== null) clearTimeout(locateTimerRef.current)
    }
  }, [locateRequest, setCollapsedByGroup, setIsShowingAdvanced])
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
  const isSectionHidden =
    (filterMode === 'basic' && isSectionAdvanced) ||
    !isConditionSatisfied(section.spec.visibleWhen, rootValues)
  if (isSectionHidden) return null

  const { fields: visibleFields, isParentDisabled } = resolveVisibleSectionFields({
    section,
    formProps: props.formProps,
    rootValues,
    filterMode,
  })
  const visibleActions = filterMode === 'advanced' && !isSectionAdvanced ? [] : section.actions
  if (visibleFields.length === 0 && visibleActions.length === 0) return null

  const isCollapsible = Boolean(section.spec.collapsible)
  const fieldRows = visibleFields.map((field) => (
    <FieldRenderer
      key={field.dottedPath}
      field={field}
      rootValues={rootValues}
      projectedSchema={props.formProps.projectedSchema}
      rpcClient={props.formProps.rpcClient}
      entryId={props.formProps.entryId}
      isReadOnly={props.formProps.readOnly}
      isParentDisabled={isParentDisabled}
      shouldShowAdvanced={filterMode === 'advanced'}
      fieldErrors={props.formProps.fieldErrors}
      onUpdateField={props.onUpdateField}
      onNotify={props.formProps.onNotify}
    />
  ))

  const titleNode = isCollapsible ? (
    <button
      type="button"
      aria-expanded={!props.isCollapsed}
      onClick={props.onToggleCollapse}
      className="inline-flex items-center gap-1.5 text-left hover:text-[var(--studio-accent)] cursor-pointer"
    >
      {props.isCollapsed ? (
        <ChevronRight className="w-3.5 h-3.5" />
      ) : (
        <ChevronDown className="w-3.5 h-3.5" />
      )}
      <span>{section.spec.title}</span>
    </button>
  ) : (
    section.spec.title
  )

  const actionsNode =
    visibleActions.length > 0 ? (
      <ActionButtonRow
        actions={visibleActions}
        rootValues={rootValues}
        isReadOnly={Boolean(props.formProps.readOnly)}
        runningActionId={props.runningActionId}
        onRunAction={props.onRunAction}
      />
    ) : undefined

  const sectionDomId =
    filterMode === 'advanced' ? `${section.spec.id}${ADVANCED_SECTION_SUFFIX}` : section.spec.id

  return (
    <div data-schema-group={section.spec.id} data-schema-section={sectionDomId}>
      <StudioSectionCard
        title={titleNode}
        subtitle={section.spec.description}
        actions={actionsNode}
        isDivided={!isCollapsible}
      >
        {isCollapsible ? (
          <StudioCollapse isOpen={!props.isCollapsed}>
            <div className="divide-y divide-[var(--studio-hairline)]">{fieldRows}</div>
          </StudioCollapse>
        ) : (
          fieldRows
        )}
      </StudioSectionCard>
    </div>
  )
}

function AdvancedSchemaSection(props: {
  readonly sections: readonly ResolvedGroupSection[]
  readonly isShowingAdvanced: boolean
  readonly onToggleAdvanced: () => void
  readonly collapsedByGroup: Readonly<Record<string, boolean>>
  readonly onToggleCollapse: (groupId: string) => void
  readonly rootValues: Readonly<Record<string, unknown>>
  readonly formProps: SchemaFormProps
  readonly runningActionId: string | null
  readonly onUpdateField: (path: readonly string[], nextValue: unknown) => void
  readonly onRunAction: (action: ControlPlaneUiFormAction) => void
}): JSX.Element {
  return (
    <div className="space-y-4 pt-1">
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
        <div className="space-y-5 pt-1">
          {props.sections.map((section) => (
            <GroupSection
              key={`${section.spec.id}-adv`}
              section={section}
              isCollapsed={isSectionEffectivelyCollapsed(section, props.collapsedByGroup)}
              onToggleCollapse={() => props.onToggleCollapse(section.spec.id)}
              rootValues={props.rootValues}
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

function ActionStatusBanner(props: {
  readonly status: { readonly tone: 'success' | 'error'; readonly message: string } | null
}): JSX.Element | null {
  if (props.status === null) return null
  const isSuccess = props.status.tone === 'success'
  return (
    <div
      role={isSuccess ? 'status' : 'alert'}
      className={`flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${
        isSuccess ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
      }`}
    >
      <LunarDiamondDot tone={isSuccess ? 'ok' : 'danger'} sizePx={STATUS_DOT_SIZE_PX} />
      <span>{props.status.message}</span>
    </div>
  )
}

/**
 * Declarative configuration form engine rendering unified full-width crystal section cards,
 * flattened single-object groups, collapsible advanced settings, conditional fields,
 * encrypted secret selectors, and live option comboboxes.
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
  const hasAdvanced = useMemo(
    () => hasAdvancedSchemaItems(sections, props.projectedSchema),
    [props.projectedSchema, sections],
  )
  const defaultRootValues = useMemo(
    () => buildSchemaDefaultConfig(props.projectedSchema),
    [props.projectedSchema],
  )
  const effectiveRootValues = useMemo(
    () => mergeSchemaDefaultsWithValues(defaultRootValues, props.value),
    [defaultRootValues, props.value],
  )

  const [isShowingAdvanced, setIsShowingAdvanced] = useState(false)
  const [runningActionId, setRunningActionId] = useState<string | null>(null)
  const [actionStatus, setActionStatus] = useState<{
    readonly tone: 'success' | 'error'
    readonly message: string
  } | null>(null)
  const [collapsedByGroup, setCollapsedByGroup] = useState<Readonly<Record<string, boolean>>>(() =>
    buildInitialCollapsedGroups(sections),
  )

  useSchemaLocateEffect({
    locateRequest: props.locateRequest,
    sections,
    isShowingAdvanced,
    collapsedByGroup,
    setIsShowingAdvanced,
    setCollapsedByGroup,
  })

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

  const executeFormAction = useCallback(
    async (action: ControlPlaneUiFormAction): Promise<void> => {
      setRunningActionId(action.id)
      setActionStatus(null)
      try {
        const params = extractRpcFieldParams(action.paramsFromFields, effectiveRootValues)
        const result = await invokeClientRawRpc(props.rpcClient, action.rpc, params)
        if (action.applyResultToField) {
          const segments = action.applyResultToField
            .split('.')
            .filter((segment) => segment.length > 0)
          props.onChange(setNestedPathValue(props.value, segments, extractActionApplyValue(result)))
        }
        const successMessage = `「${action.label}」执行成功`
        setActionStatus({ tone: 'success', message: successMessage })
        props.onNotify?.(successMessage, 'success')
      } catch (error: unknown) {
        const errorMessage = extractErrorMessage(error, '操作执行失败')
        setActionStatus({ tone: 'error', message: `「${action.label}」失败：${errorMessage}` })
        props.onNotify?.(errorMessage, 'error')
      } finally {
        setRunningActionId(null)
      }
    },
    [effectiveRootValues, props.onChange, props.onNotify, props.rpcClient, props.value],
  )

  const handleRunAction = useCallback(
    (action: ControlPlaneUiFormAction): void => {
      void executeFormAction(action)
    },
    [executeFormAction],
  )

  const toggleGroupCollapse = useCallback(
    (groupId: string): void => {
      const targetSection = sections.find((section) => section.spec.id === groupId)
      setCollapsedByGroup((prev) => ({
        ...prev,
        [groupId]: !isSectionEffectivelyCollapsed(targetSection, prev),
      }))
    },
    [sections],
  )

  if (sections.length === 0) {
    return (
      <div
        data-schema-form-empty
        className="studio-crystal px-4 py-8 text-center text-xs text-[var(--studio-ink-muted)]"
      >
        无额外配置项
      </div>
    )
  }

  const isReadOnly = Boolean(props.readOnly)

  return (
    <div data-schema-form className={`space-y-5 ${props.className ?? ''}`}>
      <PresetsBar presets={presets} isReadOnly={isReadOnly} onApplyPreset={handleApplyPreset} />

      {topActions.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ActionButtonRow
            actions={topActions}
            rootValues={effectiveRootValues}
            isReadOnly={isReadOnly}
            runningActionId={runningActionId}
            onRunAction={handleRunAction}
          />
        </div>
      ) : null}

      <ActionStatusBanner status={actionStatus} />

      <div className="space-y-5">
        {sections.map((section) => (
          <GroupSection
            key={section.spec.id}
            section={section}
            isCollapsed={isSectionEffectivelyCollapsed(section, collapsedByGroup)}
            onToggleCollapse={() => toggleGroupCollapse(section.spec.id)}
            rootValues={effectiveRootValues}
            formProps={props}
            filterMode="basic"
            runningActionId={runningActionId}
            onUpdateField={handleUpdateField}
            onRunAction={handleRunAction}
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
          rootValues={effectiveRootValues}
          formProps={props}
          runningActionId={runningActionId}
          onUpdateField={handleUpdateField}
          onRunAction={handleRunAction}
        />
      ) : null}
    </div>
  )
}
