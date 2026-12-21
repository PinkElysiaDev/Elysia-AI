import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildSchemaDefaultConfig,
  isPlainRecord,
  type SchemaFormNotifyFn,
} from '../../components/schema-form/index.ts'
import { extractErrorMessage } from '../../lib/display-labels.ts'
import { useStudioStore } from '../../lib/store.ts'
import { deriveSuggestedEntryId, JSON_INDENT_SPACES } from './helpers.ts'

const EMPTY_CONFIG_JSON = '{}'
const CONFIG_ROOT_ERROR_MESSAGE = '配置根节点必须是 JSON 对象'
const JSON_SYNTAX_ERROR_MESSAGE = 'JSON 语法错误'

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

/** Parameters accepted by {@link useWorkbenchDraftConfig}. */
export interface UseWorkbenchDraftConfigParams {
  readonly pluginOrEntryId: string
  readonly detail: PluginsGetDetailOutput | undefined
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly notify: SchemaFormNotifyFn
  readonly onClearPreview: () => void
}

/**
 * Manage plugin configuration draft state, raw JSON source editing, dirty tracking,
 * unsaved-draft store synchronization, and refetch clobber protection for the workbench.
 */
export function useWorkbenchDraftConfig(params: UseWorkbenchDraftConfigParams) {
  const { pluginOrEntryId, detail, entries, activeEntry, notify, onClearPreview } = params
  const setUnsavedDraft = useStudioStore((state) => state.setUnsavedDraft)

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
  const serverConfigSerialized = useMemo(
    () =>
      JSON.stringify(
        activeEntry !== null ? (activeEntry.config ?? {}) : defaultSchemaConfig,
        null,
        JSON_INDENT_SPACES,
      ),
    [activeEntry, defaultSchemaConfig],
  )
  const activeEntryId = activeEntry?.id ?? null
  const draftSyncKey =
    activeEntryId ?? (detail !== undefined ? `__draft__:${detail.packageName}` : null)

  useEffect(() => {
    if (detail === undefined || entries.length > 0) return
    setDraftEntryId(deriveSuggestedEntryId(detail.packageName, []))
  }, [detail, entries.length])

  const isDirty = useMemo(
    () =>
      jsonParseError !== null ||
      JSON.stringify(draftConfig, null, JSON_INDENT_SPACES) !== serverConfigSerialized,
    [draftConfig, jsonParseError, serverConfigSerialized],
  )

  // Protect in-progress edits from being clobbered by background query refetches on the same entry.
  const prevSyncedKeyRef = useRef<string | null>(null)
  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty
  const shouldSyncAfterSaveRef = useRef(false)

  useEffect(() => {
    if (draftSyncKey === null) return
    const isSameTarget = prevSyncedKeyRef.current === draftSyncKey
    const isPostSaveSync = shouldSyncAfterSaveRef.current
    if (isSameTarget && !isPostSaveSync && isDirtyRef.current) return
    prevSyncedKeyRef.current = draftSyncKey
    shouldSyncAfterSaveRef.current = false
    setDraftConfig(JSON.parse(serverConfigSerialized) as Record<string, unknown>)
    setRawJsonText(serverConfigSerialized)
    setJsonParseError(null)
    // Keep the applied-impact banner when syncing immediately after a save mutation.
    if (!isPostSaveSync) onClearPreview()
    if (!isSameTarget) {
      setIsJsonSourceOpen(false)
      setIsSchemaFallback(false)
    }
  }, [draftSyncKey, onClearPreview, serverConfigSerialized])

  useEffect(() => {
    setUnsavedDraft(isDirty, detail?.manifest.displayName ?? pluginOrEntryId)
    return () => setUnsavedDraft(false)
  }, [detail?.manifest.displayName, isDirty, pluginOrEntryId, setUnsavedDraft])

  const resetForPluginChange = (): void => {
    setDraftEntryId('')
    setIsJsonSourceOpen(false)
    setIsSchemaFallback(false)
  }

  const markPostSaveSync = useCallback((): void => {
    shouldSyncAfterSaveRef.current = true
  }, [])

  const handleDraftConfigChange = useCallback(
    (next: Record<string, unknown>): void => {
      shouldSyncAfterSaveRef.current = false
      setDraftConfig(next)
      setRawJsonText(JSON.stringify(next, null, JSON_INDENT_SPACES))
      setJsonParseError(null)
      onClearPreview()
    },
    [onClearPreview],
  )

  const handleRawJsonChange = (text: string): void => {
    shouldSyncAfterSaveRef.current = false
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
      notify(`当前 JSON 无法解析，请修正后再返回表单：${jsonParseError}`, 'warn')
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
