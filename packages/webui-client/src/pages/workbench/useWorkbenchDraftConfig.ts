import type {
  ControlPlanePluginEntryView,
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
  useUnsavedDraftRegistration,
} from '../../lib/unsaved-draft-diff.ts'
import { deriveSuggestedEntryId, JSON_INDENT_SPACES } from './helpers.ts'

const EMPTY_CONFIG_JSON = '{}'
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

function parseDraftConfigJson(
  text: string,
):
  | { readonly isOk: true; readonly value: Record<string, unknown> }
  | { readonly isOk: false; readonly error: string } {
  try {
    const parsed: unknown = JSON.parse(text)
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

/** Parameters accepted by {@link useWorkbenchDraftConfig}. */
export interface UseWorkbenchDraftConfigParams {
  readonly pluginOrEntryId: string
  readonly detail: PluginsGetDetailOutput | undefined
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly notify: SchemaFormNotifyFn
  readonly onClearPreview: () => void
  readonly onEnsureConfigTab?: () => void
}

/**
 * Manage plugin configuration draft state, raw JSON source editing, dirty tracking,
 * keyed unsaved-draft diff registration, locate jumps, and refetch clobber protection.
 */
export function useWorkbenchDraftConfig(params: UseWorkbenchDraftConfigParams) {
  const {
    pluginOrEntryId,
    detail,
    entries,
    activeEntry,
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
        activeEntry !== null ? (activeEntry.config ?? {}) : defaultSchemaConfig,
        null,
        JSON_INDENT_SPACES,
      ),
    [activeEntry, defaultSchemaConfig],
  )
  const baselineConfig = useMemo(
    () => JSON.parse(serverConfigSerialized) as Record<string, unknown>,
    [serverConfigSerialized],
  )
  const activeEntryId = activeEntry?.id ?? null
  const draftSyncKey =
    activeEntryId ?? (detail !== undefined ? `${DRAFT_SYNC_KEY_PREFIX}${detail.packageName}` : null)

  useEffect(() => {
    if (suggestedEntryId.length === 0) return
    setDraftEntryId(suggestedEntryId)
  }, [suggestedEntryId])

  const isEntryIdModified =
    entries.length === 0 &&
    suggestedEntryId.length > 0 &&
    draftEntryId.trim().length > 0 &&
    draftEntryId.trim() !== suggestedEntryId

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

  // Derive dirty state from the schema-aware semantic diff so A -> B -> A reverts clear the flag.
  const configDiffChanges = useMemo<readonly UnsavedDraftChangeItem[]>(
    () =>
      computeSchemaDraftChanges({
        baseline: baselineConfig,
        draft: draftConfig,
        projectedSchema: detail?.projectedSchema,
        jsonParseError,
        onLocateField: requestLocateField,
        onLocateJson: requestLocateJson,
      }),
    [
      baselineConfig,
      detail?.projectedSchema,
      draftConfig,
      jsonParseError,
      requestLocateField,
      requestLocateJson,
    ],
  )

  const isDirty = jsonParseError !== null || isEntryIdModified || configDiffChanges.length > 0

  // Protect in-progress edits from being clobbered by background query refetches on the same entry.
  const prevSyncedKeyRef = useRef<string | null>(null)
  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty
  const postSaveSyncNonceRef = useRef(0)
  const handledPostSaveSyncNonceRef = useRef(0)
  const [postSaveSyncNonce, setPostSaveSyncNonce] = useState(0)

  useEffect(() => {
    if (draftSyncKey === null) return
    const isSameTarget = prevSyncedKeyRef.current === draftSyncKey
    const isPostSaveSync = postSaveSyncNonce > handledPostSaveSyncNonceRef.current
    if (isSameTarget && !isPostSaveSync && isDirtyRef.current) return
    prevSyncedKeyRef.current = draftSyncKey
    handledPostSaveSyncNonceRef.current = postSaveSyncNonce
    setDraftConfig(JSON.parse(serverConfigSerialized) as Record<string, unknown>)
    setRawJsonText(serverConfigSerialized)
    setJsonParseError(null)
    // Keep the applied-impact banner when syncing immediately after a save mutation.
    if (!isPostSaveSync) onClearPreview()
    if (!isSameTarget) {
      setIsJsonSourceOpen(false)
      setIsSchemaFallback(false)
    }
  }, [draftSyncKey, onClearPreview, postSaveSyncNonce, serverConfigSerialized])

  const unsavedChanges = useMemo<readonly UnsavedDraftChangeItem[]>(() => {
    if (!isDirty) return []
    if (!isEntryIdModified) return configDiffChanges
    return [
      {
        id: DRAFT_ENTRY_ID_CHANGE_ID,
        label: DRAFT_ENTRY_ID_LABEL,
        sectionTitle: DRAFT_ENTRY_ID_SECTION_TITLE,
        summary: `${suggestedEntryId} → ${draftEntryId.trim()}`,
        onLocate: requestLocateEntryId,
      },
      ...configDiffChanges,
    ]
  }, [
    configDiffChanges,
    draftEntryId,
    isDirty,
    isEntryIdModified,
    requestLocateEntryId,
    suggestedEntryId,
  ])

  const draftSourceId = `${DRAFT_SOURCE_ID_PREFIX}${detail?.packageName ?? pluginOrEntryId}`
  useUnsavedDraftRegistration({
    sourceId: draftSourceId,
    label: detail?.manifest.displayName ?? pluginOrEntryId,
    isDirty,
    changes: unsavedChanges,
  })

  const resetForPluginChange = (): void => {
    setDraftEntryId('')
    setIsJsonSourceOpen(false)
    setIsSchemaFallback(false)
  }

  const markPostSaveSync = useCallback((): void => {
    postSaveSyncNonceRef.current += 1
    useStudioStore.getState().removeUnsavedDraft(draftSourceId)
    setPostSaveSyncNonce(postSaveSyncNonceRef.current)
  }, [draftSourceId])

  const handleDraftConfigChange = useCallback(
    (next: Record<string, unknown>): void => {
      handledPostSaveSyncNonceRef.current = postSaveSyncNonceRef.current
      setDraftConfig(next)
      setRawJsonText(JSON.stringify(next, null, JSON_INDENT_SPACES))
      setJsonParseError(null)
      onClearPreview()
    },
    [onClearPreview],
  )

  const handleRawJsonChange = (text: string): void => {
    handledPostSaveSyncNonceRef.current = postSaveSyncNonceRef.current
    setRawJsonText(text)
    const parsedResult = parseDraftConfigJson(text)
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
