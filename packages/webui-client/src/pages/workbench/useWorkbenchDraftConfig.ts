import type {
  ControlPlanePluginEntryView,
  ControlPlaneProjectedConfigSchema,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildSchemaDefaultConfig,
  isPlainRecord,
  type SchemaFormLocateRequest,
  type SchemaFormNotifyFn,
} from '../../components/schema-form/index.ts'
import { extractErrorMessage } from '../../lib/display-labels.ts'
import { type UnsavedDraftChangeItem, useStudioStore } from '../../lib/store.ts'
import {
  computeSchemaDraftChanges,
  type SchemaFieldLocateTarget,
  scrollAndPulseElement,
  useDraftDiscardReset,
  useUnsavedDraftRegistration,
} from '../../lib/unsaved-draft-diff.ts'
import { deriveSuggestedEntryId, JSON_INDENT_SPACES } from './helpers.ts'

const EMPTY_CONFIG_JSON = '{}'
const EMPTY_DRAFT_CHANGES: readonly UnsavedDraftChangeItem[] = []
const CONFIG_ROOT_ERROR_MESSAGE = '配置根节点必须是 JSON 对象'
const JSON_SYNTAX_ERROR_MESSAGE = 'JSON 语法错误'
const JSON_RETURN_TO_FORM_ERROR_PREFIX = '当前 JSON 无法解析，请修正后再返回表单：'
const DRAFT_ENTRY_ID_CHANGE_ID = '__entry_id__'
const DRAFT_ENTRY_ID_LABEL = '新实例 ID'
const DRAFT_ENTRY_ID_SECTION_TITLE = '实例创建'
const DRAFT_SYNC_KEY_PREFIX = '__draft__:'
const DRAFT_SOURCE_ID_PREFIX = 'plugin-config:'
const JSON_SOURCE_TEXTAREA_SELECTOR = 'textarea[aria-label="插件配置 JSON 源码"]'
const ENTRY_ID_INPUT_SELECTOR = `input[aria-label="${DRAFT_ENTRY_ID_LABEL}"]`

interface SyncedConfigBaseline {
  readonly targetKey: string | null
  readonly config: Record<string, unknown>
  readonly serverSerialized: string
  readonly syncedEntryId: string | null
  readonly isPostSaveBannerPreserved: boolean
}

const INITIAL_SYNCED_BASELINE: SyncedConfigBaseline = {
  targetKey: null,
  config: {},
  serverSerialized: EMPTY_CONFIG_JSON,
  syncedEntryId: null,
  isPostSaveBannerPreserved: false,
}

function parseConfigRecord(serialized: string): Record<string, unknown> {
  return JSON.parse(serialized) as Record<string, unknown>
}

function cloneConfigRecord(config: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return parseConfigRecord(JSON.stringify(config))
}

function buildSyncedConfigBaseline(params: {
  readonly targetKey: string
  readonly config: Record<string, unknown>
  readonly serverSerialized: string
  readonly syncedEntryId?: string | null
  readonly isPostSaveBannerPreserved?: boolean
}): SyncedConfigBaseline {
  return {
    targetKey: params.targetKey,
    config: params.config,
    serverSerialized: params.serverSerialized,
    syncedEntryId: params.syncedEntryId ?? null,
    isPostSaveBannerPreserved: params.isPostSaveBannerPreserved ?? false,
  }
}

function parseDraftConfigJson(
  rawJsonText: string,
):
  | { readonly isOk: true; readonly value: Record<string, unknown> }
  | { readonly isOk: false; readonly error: string } {
  try {
    const parsed: unknown = JSON.parse(rawJsonText)
    if (!isPlainRecord(parsed)) {
      return { isOk: false, error: CONFIG_ROOT_ERROR_MESSAGE }
    }
    return { isOk: true, value: parsed }
  } catch (error: unknown) {
    return {
      isOk: false,
      error: extractErrorMessage(error, JSON_SYNTAX_ERROR_MESSAGE),
    }
  }
}

function useWorkbenchLocateController(params: {
  readonly jsonParseError: string | null
  readonly onEnsureConfigTab?: () => void
  readonly setIsJsonSourceOpen: (isOpen: boolean) => void
}) {
  const { jsonParseError, onEnsureConfigTab, setIsJsonSourceOpen } = params
  const [locateRequest, setLocateRequest] = useState<SchemaFormLocateRequest | null>(null)
  const locateNonceRef = useRef(0)

  const requestLocateField = useCallback(
    (target: SchemaFieldLocateTarget): void => {
      onEnsureConfigTab?.()
      if (jsonParseError === null) setIsJsonSourceOpen(false)
      locateNonceRef.current += 1
      setLocateRequest({
        nonce: locateNonceRef.current,
        kind: 'field',
        targetId: target.dottedPath,
        groupId: target.groupId,
        isAdvanced: target.isAdvanced,
      })
    },
    [jsonParseError, onEnsureConfigTab, setIsJsonSourceOpen],
  )

  const requestLocateJson = useCallback((): void => {
    onEnsureConfigTab?.()
    setIsJsonSourceOpen(true)
    scrollAndPulseElement(JSON_SOURCE_TEXTAREA_SELECTOR)
  }, [onEnsureConfigTab, setIsJsonSourceOpen])

  const requestLocateEntryId = useCallback((): void => {
    onEnsureConfigTab?.()
    scrollAndPulseElement(ENTRY_ID_INPUT_SELECTOR)
  }, [onEnsureConfigTab])

  const requestLocateSection = useCallback(
    (section: { readonly id: string; readonly isAdvanced?: boolean }): void => {
      locateNonceRef.current += 1
      setLocateRequest({
        nonce: locateNonceRef.current,
        kind: 'section',
        targetId: section.id,
        isAdvanced: Boolean(section.isAdvanced),
      })
    },
    [],
  )

  return {
    locateRequest,
    requestLocateField,
    requestLocateJson,
    requestLocateEntryId,
    requestLocateSection,
  }
}

function useWorkbenchUnsavedDrafts(params: {
  readonly draftSourceId: string
  readonly draftLabel: string
  readonly isBaselineReady: boolean
  readonly baselineConfig: Record<string, unknown>
  readonly draftConfig: Record<string, unknown>
  readonly projectedSchema: ControlPlaneProjectedConfigSchema | null | undefined
  readonly jsonParseError: string | null
  readonly isEntryIdModified: boolean
  readonly suggestedEntryId: string
  readonly draftEntryId: string
  readonly onLocateField: (target: SchemaFieldLocateTarget) => void
  readonly onLocateJson: () => void
  readonly onLocateEntryId: () => void
}): boolean {
  const {
    draftSourceId,
    draftLabel,
    isBaselineReady,
    baselineConfig,
    draftConfig,
    projectedSchema,
    jsonParseError,
    isEntryIdModified,
    suggestedEntryId,
    draftEntryId,
    onLocateField,
    onLocateJson,
    onLocateEntryId,
  } = params

  // Derive dirty state from the schema-aware semantic diff so A -> B -> A reverts clear the flag.
  const configDiffChanges = useMemo<readonly UnsavedDraftChangeItem[]>(() => {
    if (!isBaselineReady) return EMPTY_DRAFT_CHANGES
    return computeSchemaDraftChanges({
      baseline: baselineConfig,
      draft: draftConfig,
      projectedSchema,
      jsonParseError,
      onLocateField,
      onLocateJson,
    })
  }, [
    baselineConfig,
    draftConfig,
    isBaselineReady,
    jsonParseError,
    onLocateField,
    onLocateJson,
    projectedSchema,
  ])

  const isDirty =
    isBaselineReady &&
    (jsonParseError !== null || isEntryIdModified || configDiffChanges.length > 0)

  const unsavedChanges = useMemo<readonly UnsavedDraftChangeItem[]>(() => {
    if (!isDirty) return EMPTY_DRAFT_CHANGES
    if (!isEntryIdModified) return configDiffChanges
    return [
      {
        id: DRAFT_ENTRY_ID_CHANGE_ID,
        label: DRAFT_ENTRY_ID_LABEL,
        sectionTitle: DRAFT_ENTRY_ID_SECTION_TITLE,
        summary: `${suggestedEntryId} → ${draftEntryId.trim()}`,
        onLocate: onLocateEntryId,
      },
      ...configDiffChanges,
    ]
  }, [
    configDiffChanges,
    draftEntryId,
    isDirty,
    isEntryIdModified,
    onLocateEntryId,
    suggestedEntryId,
  ])

  useUnsavedDraftRegistration({
    sourceId: draftSourceId,
    label: draftLabel,
    isDirty,
    changes: unsavedChanges,
  })

  return isDirty
}

/** Parameters accepted by {@link useWorkbenchDraftConfig}. */
export interface UseWorkbenchDraftConfigParams {
  readonly pluginOrEntryId: string
  readonly detail: PluginsGetDetailOutput | undefined
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  /** Suppresses baseline sync and unsaved-draft registration on workbenches without `TAB_CONFIG`. */
  readonly isEnabled?: boolean
  readonly notify: SchemaFormNotifyFn
  readonly onClearPreview: () => void
  readonly onEnsureConfigTab?: () => void
}

/**
 * Manage plugin configuration draft state, raw JSON source editing, dirty tracking,
 * keyed unsaved-draft diff registration, locate jumps, and refetch clobber protection.
 *
 * @param params - Active plugin detail, entry list, enabled flag, and workbench callbacks.
 * @returns Draft configuration state, locate request controller, and mutation sync handlers.
 */
export function useWorkbenchDraftConfig(params: UseWorkbenchDraftConfigParams) {
  const {
    pluginOrEntryId,
    detail,
    entries,
    activeEntry,
    isEnabled = true,
    notify,
    onClearPreview,
    onEnsureConfigTab,
  } = params

  const [isJsonSourceOpen, setIsJsonSourceOpen] = useState(false)
  const [isSchemaFallback, setIsSchemaFallback] = useState(false)
  const [draftEntryId, setDraftEntryId] = useState('')
  const [draftConfig, setDraftConfig] = useState<Record<string, unknown>>({})
  const [rawJsonText, setRawJsonText] = useState(EMPTY_CONFIG_JSON)
  const [jsonParseError, setJsonParseError] = useState<string | null>(null)
  const [syncedBaseline, setSyncedBaseline] =
    useState<SyncedConfigBaseline>(INITIAL_SYNCED_BASELINE)

  const defaultSchemaConfig = useMemo(
    () => buildSchemaDefaultConfig(detail?.projectedSchema),
    [detail?.projectedSchema],
  )
  const suggestedEntryId = useMemo(
    () =>
      detail !== undefined && entries.length === 0
        ? deriveSuggestedEntryId(detail.packageName, [])
        : '',
    [detail, entries.length],
  )
  const serverConfigSerialized = useMemo(
    () =>
      JSON.stringify(
        activeEntry !== null
          ? isPlainRecord(activeEntry.config)
            ? activeEntry.config
            : {}
          : defaultSchemaConfig,
        null,
        JSON_INDENT_SPACES,
      ),
    [activeEntry, defaultSchemaConfig],
  )
  const activeEntryId = activeEntry?.id ?? null
  const draftSyncKey =
    activeEntryId ?? (detail !== undefined ? `${DRAFT_SYNC_KEY_PREFIX}${detail.packageName}` : null)

  useEffect(() => {
    if (!isEnabled || suggestedEntryId.length === 0) return
    setDraftEntryId(suggestedEntryId)
  }, [isEnabled, suggestedEntryId])

  const isBaselineReady =
    isEnabled && draftSyncKey !== null && syncedBaseline.targetKey === draftSyncKey
  const isEntryIdModified =
    isBaselineReady &&
    entries.length === 0 &&
    suggestedEntryId.length > 0 &&
    draftEntryId.trim().length > 0 &&
    draftEntryId.trim() !== (syncedBaseline.syncedEntryId ?? suggestedEntryId)

  const {
    locateRequest,
    requestLocateField,
    requestLocateJson,
    requestLocateEntryId,
    requestLocateSection,
  } = useWorkbenchLocateController({
    jsonParseError,
    onEnsureConfigTab,
    setIsJsonSourceOpen,
  })

  const draftSourceId = `${DRAFT_SOURCE_ID_PREFIX}${detail?.packageName ?? pluginOrEntryId}`
  const isDirty = useWorkbenchUnsavedDrafts({
    draftSourceId,
    draftLabel: detail?.manifest.displayName ?? pluginOrEntryId,
    isBaselineReady,
    baselineConfig: syncedBaseline.config,
    draftConfig,
    projectedSchema: detail?.projectedSchema,
    jsonParseError,
    isEntryIdModified,
    suggestedEntryId,
    draftEntryId,
    onLocateField: requestLocateField,
    onLocateJson: requestLocateJson,
    onLocateEntryId: requestLocateEntryId,
  })

  const applyServerBaseline = useCallback((targetKey: string, serialized: string): void => {
    const nextServerConfig = parseConfigRecord(serialized)
    setSyncedBaseline(
      buildSyncedConfigBaseline({
        targetKey,
        config: nextServerConfig,
        serverSerialized: serialized,
      }),
    )
    setDraftConfig(nextServerConfig)
    setRawJsonText(serialized)
    setJsonParseError(null)
  }, [])

  useDraftDiscardReset(() => {
    if (!isEnabled || draftSyncKey === null) return
    applyServerBaseline(draftSyncKey, serverConfigSerialized)
    onClearPreview()
    if (suggestedEntryId.length > 0) setDraftEntryId(suggestedEntryId)
  })

  // Protect genuine user drafts across WS reconnects and refetches while syncing clean baselines.
  useEffect(() => {
    if (!isEnabled || draftSyncKey === null) return
    const isSameTarget = syncedBaseline.targetKey === draftSyncKey
    if (isSameTarget && (isDirty || syncedBaseline.serverSerialized === serverConfigSerialized)) {
      return
    }
    // Keep the applied-impact banner when adopting the refreshed canonical snapshot after save.
    const shouldKeepPreview = isSameTarget && syncedBaseline.isPostSaveBannerPreserved
    applyServerBaseline(draftSyncKey, serverConfigSerialized)
    if (!shouldKeepPreview) onClearPreview()
    if (!isSameTarget) {
      setIsJsonSourceOpen(false)
      setIsSchemaFallback(false)
    }
  }, [
    applyServerBaseline,
    draftSyncKey,
    isDirty,
    isEnabled,
    onClearPreview,
    serverConfigSerialized,
    syncedBaseline.isPostSaveBannerPreserved,
    syncedBaseline.serverSerialized,
    syncedBaseline.targetKey,
  ])

  const latestSaveContextRef = useRef({
    draftSyncKey,
    draftConfig,
    draftEntryId,
    serverConfigSerialized,
  })
  latestSaveContextRef.current = {
    draftSyncKey,
    draftConfig,
    draftEntryId,
    serverConfigSerialized,
  }

  const clearPostSaveBannerFlag = useCallback((): void => {
    setSyncedBaseline((prevBaseline) =>
      prevBaseline.isPostSaveBannerPreserved
        ? { ...prevBaseline, isPostSaveBannerPreserved: false }
        : prevBaseline,
    )
  }, [])

  const resetForPluginChange = (): void => {
    setDraftEntryId('')
    setIsJsonSourceOpen(false)
    setIsSchemaFallback(false)
    setSyncedBaseline(INITIAL_SYNCED_BASELINE)
    setJsonParseError(null)
  }

  // Commit the saved draft as baseline immediately while keeping pre-refetch serverSerialized
  // so stale snapshots or L1 rollbacks cannot clobber the editor before refetch settles.
  const markPostSaveSync = useCallback((): void => {
    useStudioStore.getState().removeUnsavedDraft(draftSourceId)
    const saveContext = latestSaveContextRef.current
    if (saveContext.draftSyncKey === null) return
    setSyncedBaseline(
      buildSyncedConfigBaseline({
        targetKey: saveContext.draftSyncKey,
        config: cloneConfigRecord(saveContext.draftConfig),
        serverSerialized: saveContext.serverConfigSerialized,
        syncedEntryId: saveContext.draftEntryId.trim() || null,
        isPostSaveBannerPreserved: true,
      }),
    )
    setJsonParseError(null)
  }, [draftSourceId])

  const handleDraftConfigChange = useCallback(
    (nextConfig: Record<string, unknown>): void => {
      clearPostSaveBannerFlag()
      setDraftConfig(nextConfig)
      setRawJsonText(JSON.stringify(nextConfig, null, JSON_INDENT_SPACES))
      setJsonParseError(null)
      onClearPreview()
    },
    [clearPostSaveBannerFlag, onClearPreview],
  )

  const handleRawJsonChange = (nextJsonText: string): void => {
    clearPostSaveBannerFlag()
    setRawJsonText(nextJsonText)
    const parsedResult = parseDraftConfigJson(nextJsonText)
    if (!parsedResult.isOk) {
      setJsonParseError(parsedResult.error)
      return
    }
    setDraftConfig(parsedResult.value)
    setJsonParseError(null)
  }

  const handleReturnToForm = (): void => {
    if (jsonParseError !== null) {
      notify(`${JSON_RETURN_TO_FORM_ERROR_PREFIX}${jsonParseError}`, 'warn')
      return
    }
    setIsJsonSourceOpen(false)
  }

  return {
    defaultSchemaConfig,
    isJsonSourceOpen,
    isSchemaFallback,
    draftEntryId,
    draftConfig,
    rawJsonText,
    jsonParseError,
    isDirty,
    locateRequest,
    requestLocateSection,
    setDraftEntryId,
    openJsonSource: () => setIsJsonSourceOpen(true),
    fallbackToSchema: () => setIsSchemaFallback(true),
    resetForPluginChange,
    markPostSaveSync,
    handleDraftConfigChange,
    handleRawJsonChange,
    handleReturnToForm,
  }
}
