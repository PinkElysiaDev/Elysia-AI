import type {
  ControlPlanePluginDryRunResult,
  ControlPlanePluginEntryView,
  FilterAst,
  FilterEvalInput,
  FilterExplainNode,
  FilterField,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ExternalLink, Play, Save } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  executeWithNonConflictingRevRetry,
  isPluginEntryFilterUnchanged,
  resolveConfigMutationError,
} from '../lib/config-conflict-retry.ts'
import {
  extractErrorMessage,
  requireRpcClient,
  STUDIO_TONE_CLASSES,
} from '../lib/display-labels.ts'
import { explainFilterAstLocal } from '../lib/filter-explain-local.ts'
import {
  collectReferencedFilterFields,
  collectReferencedPlatformValues,
  type FilterEditorGroupNode,
  hydrateRootEditorTree,
  serializeEditorCanonicalSignature,
  serializeRootEditorTreeToAst,
} from '../lib/filter-model.ts'
import { coerceEntryFilterAst } from '../lib/filter-preset-codec.ts'
import { useSimulatorDraftController } from '../lib/filter-simulator-adapters.ts'
import { PLUGIN_PACKAGE_RUNTIME, TAB_FILTERS } from '../lib/plugin-workbench-tabs.ts'
import { navigateStudioRoute, StudioRouteKind } from '../lib/router.ts'
import {
  type ControlPlaneRpcClient,
  invalidateStudioQueryKeys,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { type UnsavedDraftChangeItem, useStudioStore } from '../lib/store.ts'
import {
  scrollAndPulseElement,
  useDraftDiscardReset,
  useUnsavedDraftRegistration,
} from '../lib/unsaved-draft-diff.ts'
import { AdapterSimulatorFields, SimulatorSectionHeader } from './filter/AdapterSimulatorFields.tsx'
import { FilterScopeVennDiagram } from './filter/FilterScopeVennDiagram.tsx'
import { RuleExecutionSummary } from './filter/RuleExecutionSummary.tsx'
import { RuleBuilder } from './RuleBuilder.tsx'
import {
  type FloatingDockSectionItem,
  LunarDiamondDot,
  StudioButton,
  StudioFloatingDock,
  useStudioToast,
} from './ui/index.ts'

const SCOPE_SECTION_ID_POLICY = 'policy'
const SCOPE_SECTION_ID_SIMULATOR = 'simulator'
const SCOPE_SECTION_ID_VENN = 'venn'
const SCOPE_SECTION_TITLE = '生效范围与过滤'
const SAVE_SCOPE_LABEL = '保存生效范围'
const SCOPE_DRAFT_SOURCE_PREFIX = 'plugin-scope:'
const SCOPE_DRAFT_LABEL_PREFIX = '生效范围 · '
const SCOPE_TREE_CHANGE_ID = 'scope-editor-tree'
const SCOPE_TREE_CHANGE_LABEL = '条件组合表达式'
const SCOPE_TREE_CHANGE_SUMMARY = '过滤条件已变更'
const RUN_FULL_CHAIN_TEST_LABEL = '运行完整链路校验'
const SCOPE_SIMULATOR_DESCRIPTION =
  '默认关闭；开启后将基于当前已装载适配器构造样本并实时标注规则命中路径'

const SCOPE_OUTLINE_SECTIONS: readonly FloatingDockSectionItem[] = [
  { id: SCOPE_SECTION_ID_POLICY, title: '策略与条件组合' },
  { id: SCOPE_SECTION_ID_SIMULATOR, title: '模拟命中测试' },
  { id: SCOPE_SECTION_ID_VENN, title: '放行/拒绝维恩图' },
]

const INCOMPLETE_RULE_ERROR = '过滤条件存在未填写完整的项，请补全后再保存。'
const SAVE_SCOPE_ERROR_FALLBACK = '保存生效范围失败'
const HIT_TEST_ERROR_FALLBACK = '规则命中测试失败'
const SCOPE_SAVE_INVALIDATE_KEYS: readonly (readonly unknown[])[] = [
  STUDIO_QUERY_KEYS.pluginsCatalog,
  STUDIO_QUERY_KEYS.pluginDetailsAll,
]

interface SyncedScopeBaseline {
  readonly signature: string
  readonly serverSignature: string
}

function buildSyncedScopeBaseline(
  signature: string,
  serverSignature: string = signature,
): SyncedScopeBaseline {
  return { signature, serverSignature }
}

/** Props accepted by {@link PluginScopeFilterPanel}. */
export interface PluginScopeFilterPanelProps {
  /** Target plugin entry whose static `filter` AST is edited. */
  readonly entry: ControlPlanePluginEntryView
  /** Current config revision passed to `plugins/updateEntry`. */
  readonly expectedRev: number
  /** Optional control plane RPC client powering save, legacy rule probe, and hit testing. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write controls when the active principal has `observer` role. */
  readonly isReadOnly?: boolean
  /** Callback invoked after `plugins/updateEntry` successfully saves the static filter. */
  readonly onFilterSaved?: () => void
}

function useLegacyChannelRulesCountQuery(
  entryId: string,
  rpcClient: ControlPlaneRpcClient | undefined,
): number {
  const query = useQuery({
    queryKey: STUDIO_QUERY_KEYS.filterChannelRules(entryId),
    enabled: Boolean(rpcClient),
    queryFn: async ({ signal }) => {
      try {
        return await requireRpcClient(rpcClient).call(
          'filters/listChannelRules',
          { pluginId: entryId },
          signal,
        )
      } catch {
        return null
      }
    },
    retry: false,
  })
  return query.data?.items.length ?? 0
}

function useSaveScopeMutation(params: {
  readonly entry: ControlPlanePluginEntryView
  readonly expectedRev: number
  readonly rpcClient?: ControlPlaneRpcClient
  readonly onError: (message: string | null) => void
  readonly onScopeCommitted: (committedSignature: string) => void
  readonly onFilterSaved?: () => void
}) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()

  return useMutation({
    mutationFn: (variables: {
      readonly filterToSave: FilterAst | null
      readonly committedSignature: string
    }) => {
      const rpcClient = requireRpcClient(params.rpcClient)
      return executeWithNonConflictingRevRetry({
        rpcClient,
        queryClient,
        pluginOrEntryId: params.entry.plugin,
        initialRev: params.expectedRev,
        execute: (expectedRev) =>
          rpcClient.call('plugins/updateEntry', {
            expectedRev,
            entryId: params.entry.id,
            summary: `Update plugin scope filter for ${params.entry.id}`,
            patch: { filter: variables.filterToSave },
          }),
        canRetryWithFreshDetail: (freshDetail) =>
          isPluginEntryFilterUnchanged(freshDetail, params.entry),
      })
    },
    onSuccess: (_result, variables) => {
      params.onError(null)
      params.onScopeCommitted(variables.committedSignature)
      toast({ tone: 'success', message: `已保存「${params.entry.id}」的生效范围` })
      invalidateStudioQueryKeys(queryClient, SCOPE_SAVE_INVALIDATE_KEYS)
      params.onFilterSaved?.()
    },
    onError: (error) => {
      params.onError(resolveConfigMutationError(error, SAVE_SCOPE_ERROR_FALLBACK).message)
    },
  })
}

function LegacyRulesNoticeBanner(props: { readonly count: number }): JSX.Element | null {
  if (props.count <= 0) return null
  const handleNavigate = (): void => {
    navigateStudioRoute({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: TAB_FILTERS,
    })
  }
  return (
    <div
      role="note"
      data-testid="plugin-scope-legacy-rules-notice"
      className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.info}`}
    >
      <span>
        该实例在「核心运行时 → 过滤器规则」中还存有 <strong>{props.count}</strong>{' '}
        条动态作用域规则，运行时将与下方过滤条件叠加生效
      </span>
      <StudioButton variant="secondary" size="xs" icon={ExternalLink} onClick={handleNavigate}>
        查看动态规则
      </StudioButton>
    </div>
  )
}

function ScopeErrorAlert(props: { readonly message: string | null }): JSX.Element | null {
  if (!props.message) return null
  return (
    <div
      role="alert"
      className={`flex items-center gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
    >
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      <span>{props.message}</span>
    </div>
  )
}

function HitTestVerdictBanner(props: {
  readonly verdict: ControlPlanePluginDryRunResult | null
}): JSX.Element | null {
  const { verdict } = props
  if (!verdict) return null
  return (
    <div
      data-testid="plugin-scope-dry-run-verdict"
      className={`px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border flex flex-wrap items-center gap-2 ${
        verdict.matched ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
      }`}
    >
      <LunarDiamondDot tone={verdict.matched ? 'ok' : 'danger'} />
      <span className="font-semibold">{verdict.matched ? '放行' : '拦截'}</span>
      <span className="studio-mono text-[11px]">{verdict.reason}</span>
    </div>
  )
}

function InlineSimulatorBody(props: {
  readonly pluginId: string
  readonly currentAst: FilterAst | null
  readonly referencedFields: ReadonlySet<FilterField>
  readonly preferredPlatforms: readonly string[]
  readonly onSampleInputChange: (nextInput: FilterEvalInput | null) => void
  readonly rpcClient?: ControlPlaneRpcClient
}): JSX.Element {
  const { referencedFields, preferredPlatforms, onSampleInputChange, rpcClient } = props
  const { draft, setDraft, evalInput, context } = useSimulatorDraftController({
    rpcClient,
    preferredPlatforms,
    referencedFields,
    onSampleInputChange,
  })
  const [verdict, setVerdict] = useState<ControlPlanePluginDryRunResult | null>(null)
  const [testError, setTestError] = useState<string | null>(null)

  const hitTestMutation = useMutation({
    mutationFn: () =>
      requireRpcClient(rpcClient).call('filters/dryRunPlugin', {
        pluginId: props.pluginId,
        staticAst: props.currentAst,
        input: evalInput,
      }),
    onSuccess: (dryRunResult) => {
      setTestError(null)
      setVerdict(dryRunResult)
    },
    onError: (error) => {
      setVerdict(null)
      setTestError(extractErrorMessage(error, HIT_TEST_ERROR_FALLBACK))
    },
  })

  return (
    <div className="space-y-3 pt-2 studio-hairline-t">
      <AdapterSimulatorFields
        draft={draft}
        onChangeDraft={setDraft}
        profiles={context.platforms}
        bots={context.bots}
        recentChannels={context.recentChannels}
        referencedFields={referencedFields}
      />
      <div className="flex flex-wrap items-center gap-2">
        <StudioButton
          variant="secondary"
          size="sm"
          icon={Play}
          isLoading={hitTestMutation.isPending}
          disabled={!rpcClient}
          onClick={() => hitTestMutation.mutate()}
        >
          {RUN_FULL_CHAIN_TEST_LABEL}
        </StudioButton>
      </div>
      {testError && (
        <div role="alert" className="text-xs text-[var(--studio-danger)]">
          {testError}
        </div>
      )}
      <HitTestVerdictBanner verdict={verdict} />
    </div>
  )
}

function ScopeSimulatorAndVennCard(props: {
  readonly pluginId: string
  readonly editorTree: FilterEditorGroupNode
  readonly currentAst: FilterAst | null
  readonly referencedFields: ReadonlySet<FilterField>
  readonly preferredPlatforms: readonly string[]
  readonly isSimulatorOpen: boolean
  readonly activeSampleInput: FilterEvalInput | null
  readonly onToggleSimulator: () => void
  readonly onSampleInputChange: (nextInput: FilterEvalInput | null) => void
  readonly rpcClient?: ControlPlaneRpcClient
}): JSX.Element {
  return (
    <section className="studio-crystal p-4 space-y-4">
      <SimulatorSectionHeader
        headingLevel="h3"
        scopeSectionId={SCOPE_SECTION_ID_SIMULATOR}
        description={SCOPE_SIMULATOR_DESCRIPTION}
        isOpen={props.isSimulatorOpen}
        onToggle={props.onToggleSimulator}
      />

      {props.isSimulatorOpen && (
        <InlineSimulatorBody
          pluginId={props.pluginId}
          currentAst={props.currentAst}
          referencedFields={props.referencedFields}
          preferredPlatforms={props.preferredPlatforms}
          onSampleInputChange={props.onSampleInputChange}
          rpcClient={props.rpcClient}
        />
      )}

      <div data-scope-section={SCOPE_SECTION_ID_VENN} className="pt-4 studio-hairline-t">
        <FilterScopeVennDiagram
          tree={props.editorTree}
          isUnrestricted={props.editorTree.children.length === 0}
          sampleInput={props.isSimulatorOpen ? props.activeSampleInput : null}
        />
      </div>
    </section>
  )
}

function locateScopeSection(sectionId: string): void {
  scrollAndPulseElement(`[data-scope-section="${sectionId}"]`, { shouldFocus: false })
}

function computeScopeDraftChanges(params: {
  readonly baselineTreeSignature: string
  readonly currentTreeSignature: string
  readonly onLocatePolicy: () => void
}): readonly UnsavedDraftChangeItem[] {
  if (params.currentTreeSignature === params.baselineTreeSignature) return []
  return [
    {
      id: SCOPE_TREE_CHANGE_ID,
      label: SCOPE_TREE_CHANGE_LABEL,
      sectionTitle: SCOPE_SECTION_TITLE,
      summary: SCOPE_TREE_CHANGE_SUMMARY,
      onLocate: params.onLocatePolicy,
    },
  ]
}

/**
 * First-class per-plugin scope & filter configuration panel using zero-toggle authoring
 * (`0` conditions = unrestricted `filter: null`), direct `<RuleBuilder />`, structured execution
 * summary, default-OFF dynamic adapter simulator, and interactive Venn diagram.
 *
 * @param props - Target plugin entry, config revision, optional RPC client, and callbacks.
 * @returns Scope & filter authoring and visualization panel.
 */
export function PluginScopeFilterPanel(props: PluginScopeFilterPanelProps): JSX.Element {
  const { entry, expectedRev, rpcClient, isReadOnly = false, onFilterSaved } = props

  const initialAst = useMemo(() => coerceEntryFilterAst(entry.filter), [entry.filter])
  const initialTree = useMemo(() => hydrateRootEditorTree(initialAst), [initialAst])
  const initialTreeSignature = useMemo(
    () => serializeEditorCanonicalSignature(initialTree),
    [initialTree],
  )

  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(initialTree)
  const [syncedBaseline, setSyncedBaseline] = useState<SyncedScopeBaseline>(() =>
    buildSyncedScopeBaseline(initialTreeSignature),
  )
  const [scopeError, setScopeError] = useState<string | null>(null)
  const [isSimulatorOpen, setIsSimulatorOpen] = useState(false)
  const [activeSampleInput, setActiveSampleInput] = useState<FilterEvalInput | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)

  const currentTreeSignature = useMemo(
    () => serializeEditorCanonicalSignature(editorTree),
    [editorTree],
  )
  const serializedRoot = useMemo(() => serializeRootEditorTreeToAst(editorTree), [editorTree])
  const currentAst = serializedRoot.ast
  const isSaveDisabled = isReadOnly || !rpcClient
  const referencedFields = useMemo(() => collectReferencedFilterFields(editorTree), [editorTree])
  const preferredPlatforms = useMemo(
    () => collectReferencedPlatformValues(editorTree),
    [editorTree],
  )

  const localExplainTree = useMemo<FilterExplainNode | null>(() => {
    if (!isSimulatorOpen || activeSampleInput === null || currentAst === null) return null
    return explainFilterAstLocal(currentAst, activeSampleInput)
  }, [activeSampleInput, currentAst, isSimulatorOpen])

  const locatePolicySection = useCallback((): void => {
    locateScopeSection(SCOPE_SECTION_ID_POLICY)
  }, [])

  const scopeChanges = useMemo(
    () =>
      computeScopeDraftChanges({
        baselineTreeSignature: syncedBaseline.signature,
        currentTreeSignature,
        onLocatePolicy: locatePolicySection,
      }),
    [currentTreeSignature, locatePolicySection, syncedBaseline.signature],
  )
  const isDirty = scopeChanges.length > 0
  const scopeDraftSourceId = `${SCOPE_DRAFT_SOURCE_PREFIX}${entry.id}`

  const syncEditorToServerTree = useCallback((): void => {
    setEditorTree(initialTree)
    setSyncedBaseline(buildSyncedScopeBaseline(initialTreeSignature))
  }, [initialTree, initialTreeSignature])

  useDraftDiscardReset(() => {
    syncEditorToServerTree()
    setScopeError(null)
  })

  // Preserve local scope edits across remote config.patch updates; sync cleanly when untouched.
  useEffect(() => {
    if (isDirty || syncedBaseline.serverSignature === initialTreeSignature) return
    syncEditorToServerTree()
  }, [initialTreeSignature, isDirty, syncEditorToServerTree, syncedBaseline.serverSignature])

  useUnsavedDraftRegistration({
    sourceId: scopeDraftSourceId,
    label: `${SCOPE_DRAFT_LABEL_PREFIX}${entry.id}`,
    isDirty,
    changes: scopeChanges,
  })

  const handleScopeCommitted = useCallback(
    (committedSignature: string): void => {
      setSyncedBaseline(buildSyncedScopeBaseline(committedSignature, initialTreeSignature))
      useStudioStore.getState().removeUnsavedDraft(scopeDraftSourceId)
    },
    [initialTreeSignature, scopeDraftSourceId],
  )

  const legacyDbRuleCount = useLegacyChannelRulesCountQuery(entry.id, rpcClient)
  const saveScopeMutation = useSaveScopeMutation({
    entry,
    expectedRev,
    rpcClient,
    onError: setScopeError,
    onScopeCommitted: handleScopeCommitted,
    onFilterSaved,
  })

  const handleSaveScope = (): void => {
    if (!serializedRoot.isValid) {
      setScopeError(INCOMPLETE_RULE_ERROR)
      return
    }
    setScopeError(null)
    saveScopeMutation.mutate({
      filterToSave: serializedRoot.ast,
      committedSignature: currentTreeSignature,
    })
  }

  const handleToggleSimulator = (): void => {
    setIsSimulatorOpen((prevOpen) => {
      if (prevOpen) setActiveSampleInput(null)
      return !prevOpen
    })
  }

  return (
    <div className="space-y-4">
      <section
        data-scope-section={SCOPE_SECTION_ID_POLICY}
        className="studio-crystal p-4 space-y-4"
      >
        <div ref={toolbarRef} className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="studio-title text-sm">{SCOPE_SECTION_TITLE}</h3>
          </div>
          {!isReadOnly && (
            <StudioButton
              variant="primary"
              size="sm"
              icon={Save}
              data-testid="plugin-scope-save-btn"
              isLoading={saveScopeMutation.isPending}
              disabled={!rpcClient}
              onClick={handleSaveScope}
            >
              {SAVE_SCOPE_LABEL}
            </StudioButton>
          )}
        </div>

        <LegacyRulesNoticeBanner count={legacyDbRuleCount} />

        <RuleExecutionSummary
          tree={editorTree}
          isDirty={isDirty}
          legacyOverrideCount={legacyDbRuleCount}
        />

        <RuleBuilder
          tree={editorTree}
          canAllowEmptyRoot
          isDirty={isDirty}
          isSummaryHidden
          explainTree={localExplainTree}
          isReadOnly={isReadOnly}
          onChange={(nextTree) => {
            setEditorTree(nextTree)
            if (scopeError) setScopeError(null)
          }}
        />

        <ScopeErrorAlert message={scopeError} />
      </section>

      <ScopeSimulatorAndVennCard
        pluginId={entry.id}
        editorTree={editorTree}
        currentAst={currentAst}
        referencedFields={referencedFields}
        preferredPlatforms={preferredPlatforms}
        isSimulatorOpen={isSimulatorOpen}
        activeSampleInput={activeSampleInput}
        onToggleSimulator={handleToggleSimulator}
        onSampleInputChange={setActiveSampleInput}
        rpcClient={rpcClient}
      />

      <StudioFloatingDock
        toolbarAnchorRef={toolbarRef}
        isDirty={isDirty}
        isSaving={saveScopeMutation.isPending}
        isSaveDisabled={isSaveDisabled}
        saveLabel={SAVE_SCOPE_LABEL}
        onSave={isSaveDisabled ? undefined : handleSaveScope}
        sections={SCOPE_OUTLINE_SECTIONS}
        onSelectSection={(section) => locateScopeSection(section.id)}
      />
    </div>
  )
}
