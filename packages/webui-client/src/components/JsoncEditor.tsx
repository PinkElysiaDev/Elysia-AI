import type {
  ControlPlaneConfigPatchResult,
  ControlPlaneConfigValidationIssue,
  ControlPlaneHotReloadLevel,
  ControlPlaneJsoncPatchOp,
  ControlPlaneMaskedConfigSnapshot,
} from '@elysia-ai/webui/contracts'
import {
  AlertTriangle,
  Code2,
  Eye,
  KeyRound,
  RotateCcw,
  Save,
  SlidersHorizontal,
} from 'lucide-react'
import {
  type JSX,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { LOG_LEVEL_OPTIONS, STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import type { UnsavedDraftChangeItem } from '../lib/store.ts'
import { scrollAndPulseElement, useUnsavedDraftRegistration } from '../lib/unsaved-draft-diff.ts'
import {
  type FloatingDockImpactPreview,
  LunarDiamondDot,
  type LunarTone,
  StudioButton,
  StudioFloatingDock,
  StudioInput,
  StudioSegmentedControl,
  type StudioSegmentOption,
  StudioSelect,
} from './ui/index.ts'

const DEFAULT_JSONC_PLACEHOLDER = '{\n  // elysia.config.json\n}'
const DEFAULT_SUMMARY_TEXT = 'WebUI Studio 配置更新'
const DEFAULT_DATABASE_URL = 'file:./data/elysia.db'
const DEFAULT_WEBUI_HOST = '127.0.0.1'
const DEFAULT_WEBUI_PORT = '5140'
const DEFAULT_LOG_LEVEL = 'info'
const JSONC_EDITOR_ROWS = 16
const RELOAD_TIER_DOT_SIZE_PX = 6
const DIRTY_INDICATOR_DOT_SIZE_PX = 5
const MIN_WEBUI_PORT = 1
const MAX_WEBUI_PORT = 65_535
const PORT_RANGE_LABEL = `${String(MIN_WEBUI_PORT)}–${String(MAX_WEBUI_PORT)}`
const INTEGER_DIGITS_PATTERN = /^\d+$/
const CUSTOM_SECRET_KEY_VALUE = '__custom__'
const INITIAL_REVISION = 0
const EDITOR_VIEW_MODE_LAYOUT_GROUP_ID = 'jsonc-editor-view-mode'
const UNSAVED_DRAFT_LABEL = '配置编辑器'
const JSONC_DRAFT_SOURCE_ID = 'jsonc-editor'
const JSONC_FORM_SECTION_TITLE = '全局配置'
const JSONC_SOURCE_LABEL = 'JSONC 源码内容'
const JSONC_TEXTAREA_ARIA_LABEL = 'JSONC 配置源码'
const JSONC_RAW_MODIFIED_SUMMARY = '源码已修改'
const SAVE_CONFIG_LABEL = '保存配置'
const FORM_FIELD_DIFF_META: readonly {
  readonly key: keyof Omit<ConfigFormDraft, 'summary'>
  readonly label: string
  readonly ariaLabel: string
}[] = [
  { key: 'databaseUrl', label: '数据库连接地址', ariaLabel: 'database.url' },
  { key: 'webuiHost', label: 'WebUI 监听地址', ariaLabel: 'webui.host' },
  { key: 'webuiPort', label: 'WebUI 监听端口', ariaLabel: 'webui.port' },
  { key: 'logLevel', label: '全局日志级别', ariaLabel: 'runtime.log.level' },
]
const EDITOR_BANNER_BASE_CLASS =
  'flex items-center justify-between gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border'
const PORT_INPUT_ERROR_CLASS = 'border-[var(--studio-danger)] text-[var(--studio-danger)]'
const JSONC_TEXTAREA_CLASS =
  'w-full p-3 text-xs studio-mono border border-[var(--studio-hairline-strong)] rounded-[var(--studio-radius-sm)] bg-[var(--studio-surface)] outline-none focus:outline-none focus:shadow-none focus:border-[var(--studio-ink-muted)]'

const CONFIG_FIELD_PATHS = {
  databaseUrl: ['database', 'url'],
  webuiHost: ['webui', 'host'],
  webuiPort: ['webui', 'port'],
  logLevel: ['runtime', 'log', 'level'],
} as const

const TEXT_CONFIG_FIELDS: readonly {
  readonly key: Exclude<keyof ConfigFormDraft, 'logLevel'>
  readonly label: string
  readonly ariaLabel: string
  readonly inputMode?: 'numeric'
  readonly isWide?: boolean
}[] = [
  {
    key: 'databaseUrl',
    label: '数据库地址',
    ariaLabel: 'database.url',
  },
  {
    key: 'webuiHost',
    label: '监听地址',
    ariaLabel: 'webui.host',
  },
  {
    key: 'webuiPort',
    label: '监听端口',
    ariaLabel: 'webui.port',
    inputMode: 'numeric',
  },
  { key: 'summary', label: '本次修改说明', ariaLabel: '修订摘要', isWide: true },
]

type ConfigEditorTab = 'form' | 'jsonc'

const EDITOR_TAB_OPTIONS: readonly StudioSegmentOption<ConfigEditorTab>[] = [
  { value: 'form', label: '表单视图', icon: SlidersHorizontal },
  { value: 'jsonc', label: 'JSONC 源码视图', icon: Code2 },
]

type WebuiPortValidationResult =
  | {
      readonly isValid: true
      readonly parsedPort: number | null
      readonly errorMessage: null
    }
  | {
      readonly isValid: false
      readonly parsedPort: null
      readonly errorMessage: string
    }

const VALID_UNCHANGED_PORT: WebuiPortValidationResult = {
  isValid: true,
  parsedPort: null,
  errorMessage: null,
}

const HOT_RELOAD_TIER_META: Readonly<
  Record<
    ControlPlaneHotReloadLevel,
    { readonly label: string; readonly tone: LunarTone; readonly toneClass: string }
  >
> = {
  L0: { label: '立即生效', tone: 'ok', toneClass: STUDIO_TONE_CLASSES.ok },
  L1: { label: '将重新加载插件', tone: 'accent', toneClass: STUDIO_TONE_CLASSES.info },
  L2: { label: '需要重启', tone: 'warn', toneClass: STUDIO_TONE_CLASSES.warn },
}

/** Form fields exposed in the structured view of `JsoncEditor`. */
export interface ConfigFormDraft {
  readonly databaseUrl: string
  readonly webuiHost: string
  readonly webuiPort: string
  readonly logLevel: string
  readonly summary: string
}

/** Discriminated patch payload submitted by `JsoncEditor` in Form (`edits`) or JSONC (`rawJsonc`) mode. */
export type JsoncEditorPatchRequest =
  | {
      readonly expectedRev: number
      readonly summary: string
      readonly edits: readonly ControlPlaneJsoncPatchOp[]
      readonly isDryRun: boolean
    }
  | {
      readonly expectedRev: number
      readonly summary: string
      readonly rawJsonc: string
      readonly isDryRun: boolean
    }

/** Props accepted by `JsoncEditor`. */
export interface JsoncEditorProps {
  /** Latest masked server snapshot (never overwrites dirty local draft automatically). */
  readonly snapshot: ControlPlaneMaskedConfigSnapshot | null
  /** Disables write controls for `observer` principals. */
  readonly isReadOnly?: boolean
  /** Latest dry-run impact preview returned by `config/previewPatch`. */
  readonly previewResult?: ControlPlaneConfigPatchResult | null
  /** Inline validation diagnostics returned by `config/validate`. */
  readonly validationIssues?: readonly ControlPlaneConfigValidationIssue[]
  /** Optimistic lock conflict message (`409 CONFIG_CONFLICT`) when remote rev moved ahead. */
  readonly conflictMessage?: string | null
  /** Latest non-dryRun revision committed by this editor so baseline syncs cleanly after save. */
  readonly lastCommittedRev?: number | null
  /** Invoked to validate raw JSONC text. */
  readonly onValidateJsonc?: (rawJsonc: string) => void
  /** Invoked to preview or apply structured `edits` or `rawJsonc` source. */
  readonly onSubmitPatch?: (request: JsoncEditorPatchRequest) => void
  /** Invoked when setting a masked secret key one-way (`secrets/setKey`). */
  readonly onReplaceSecret?: (key: string, value: string) => void
  /** Invoked when the operator explicitly adopts the latest remote snapshot to dismiss a conflict banner. */
  readonly onDismissConflict?: () => void
}

function readPathString(
  configRoot: Readonly<Record<string, unknown>> | undefined,
  segments: readonly string[],
  fallback: string,
): string {
  let cursor: unknown = configRoot
  for (const segment of segments) {
    if (!cursor || typeof cursor !== 'object') return fallback
    cursor = (cursor as Readonly<Record<string, unknown>>)[segment]
  }
  return cursor !== undefined && cursor !== null ? String(cursor) : fallback
}

function buildInitialFormDraft(snapshot: ControlPlaneMaskedConfigSnapshot | null): ConfigFormDraft {
  const configRoot = snapshot?.data
  return {
    databaseUrl: readPathString(configRoot, CONFIG_FIELD_PATHS.databaseUrl, DEFAULT_DATABASE_URL),
    webuiHost: readPathString(configRoot, CONFIG_FIELD_PATHS.webuiHost, DEFAULT_WEBUI_HOST),
    webuiPort: readPathString(configRoot, CONFIG_FIELD_PATHS.webuiPort, DEFAULT_WEBUI_PORT),
    logLevel: readPathString(configRoot, CONFIG_FIELD_PATHS.logLevel, DEFAULT_LOG_LEVEL),
    summary: DEFAULT_SUMMARY_TEXT,
  }
}

function buildInvalidPortResult(errorMessage: string): WebuiPortValidationResult {
  return { isValid: false, parsedPort: null, errorMessage }
}

function validateWebuiPortInput(rawPort: string): WebuiPortValidationResult {
  const trimmedPort = rawPort.trim()
  if (trimmedPort.length === 0) {
    return buildInvalidPortResult(`控制面端口不能为空，请输入 ${PORT_RANGE_LABEL} 之间的整数。`)
  }
  if (!INTEGER_DIGITS_PATTERN.test(trimmedPort)) {
    return buildInvalidPortResult(
      `控制面端口必须为 ${PORT_RANGE_LABEL} 之间的整数，禁止小数或非法字符。`,
    )
  }
  const parsedPort = Number(trimmedPort)
  if (
    !Number.isSafeInteger(parsedPort) ||
    parsedPort < MIN_WEBUI_PORT ||
    parsedPort > MAX_WEBUI_PORT
  ) {
    return buildInvalidPortResult(`控制面端口超出合法范围，请输入 ${PORT_RANGE_LABEL} 之间的整数。`)
  }
  return { isValid: true, parsedPort, errorMessage: null }
}

function buildEditsFromFormDraft(
  baseline: ConfigFormDraft,
  current: ConfigFormDraft,
  portValidation: WebuiPortValidationResult,
): readonly ControlPlaneJsoncPatchOp[] {
  const edits: ControlPlaneJsoncPatchOp[] = []
  if (current.databaseUrl !== baseline.databaseUrl) {
    edits.push({ path: CONFIG_FIELD_PATHS.databaseUrl, value: current.databaseUrl })
  }
  if (current.webuiHost !== baseline.webuiHost) {
    edits.push({ path: CONFIG_FIELD_PATHS.webuiHost, value: current.webuiHost })
  }
  if (current.webuiPort !== baseline.webuiPort && portValidation.parsedPort !== null) {
    edits.push({ path: CONFIG_FIELD_PATHS.webuiPort, value: portValidation.parsedPort })
  }
  if (current.logLevel !== baseline.logLevel) {
    edits.push({ path: CONFIG_FIELD_PATHS.logLevel, value: current.logLevel })
  }
  return edits
}

function SecretMaskStrip(props: {
  readonly secretKeys: readonly string[]
  readonly isReadOnly: boolean
  readonly onReplaceSecret?: (key: string, value: string) => void
}): JSX.Element | null {
  const [selectedOption, setSelectedOption] = useState('')
  const [customKey, setCustomKey] = useState('')
  const [secretValue, setSecretValue] = useState('')
  if (props.secretKeys.length === 0 && !props.onReplaceSecret) return null

  const hasExistingKeys = props.secretKeys.length > 0
  const effectiveSecretKey = selectedOption || props.secretKeys[0] || CUSTOM_SECRET_KEY_VALUE
  const isCustomMode = !hasExistingKeys || effectiveSecretKey === CUSTOM_SECRET_KEY_VALUE
  const targetSecretKey = isCustomMode ? customKey.trim() : effectiveSecretKey.trim()

  const handleReplaceSecret = (): void => {
    props.onReplaceSecret?.(targetSecretKey, secretValue)
    setSecretValue('')
    if (isCustomMode) setCustomKey('')
  }

  return (
    <div className="pt-3 studio-hairline-t space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-medium">
        <KeyRound className="w-3.5 h-3.5 text-[var(--studio-ink-muted)]" />
        <span>更新加密密钥（已保存密钥不会显示原文）</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {hasExistingKeys && (
          <StudioSelect
            aria-label="密钥名称"
            size="sm"
            isMono
            disabled={props.isReadOnly}
            value={effectiveSecretKey}
            onChange={(event) => setSelectedOption(event.target.value)}
            wrapperClassName="w-52"
          >
            {props.secretKeys.map((key) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
            <option value={CUSTOM_SECRET_KEY_VALUE}>新建密钥…</option>
          </StudioSelect>
        )}
        {isCustomMode && (
          <StudioInput
            type="text"
            size="sm"
            isMono
            aria-label={hasExistingKeys ? '新密钥名称' : '密钥名称'}
            disabled={props.isReadOnly}
            value={customKey}
            onChange={(event) => setCustomKey(event.target.value)}
            placeholder="例如 llm.openai_api_key"
            className="w-48"
          />
        )}
        <StudioInput
          type="password"
          size="sm"
          isMono
          aria-label="新密钥值"
          disabled={props.isReadOnly}
          value={secretValue}
          onChange={(event) => setSecretValue(event.target.value)}
          placeholder="输入新的密钥值…"
          className="flex-1 min-w-[180px]"
        />
        <StudioButton
          variant="secondary"
          size="sm"
          disabled={props.isReadOnly || !targetSecretKey || !secretValue.trim()}
          onClick={handleReplaceSecret}
        >
          写入密钥
        </StudioButton>
      </div>
    </div>
  )
}

function ConflictOrDriftBanner(props: {
  readonly conflictMessage: string | null | undefined
  readonly hasRemoteDrift: boolean
  readonly remoteRev: number | null
  readonly onAdoptRemote: () => void
}): JSX.Element | null {
  if (props.conflictMessage) {
    return (
      <div
        role="alert"
        data-testid="config-conflict-banner"
        className={`${EDITOR_BANNER_BASE_CLASS} ${STUDIO_TONE_CLASSES.danger}`}
      >
        <span className="flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{props.conflictMessage}</span>
        </span>
        <StudioButton variant="secondary" size="xs" onClick={props.onAdoptRemote}>
          同步最新版本
        </StudioButton>
      </div>
    )
  }
  if (!props.hasRemoteDrift || props.remoteRev === null) return null
  return (
    <div role="status" className={`${EDITOR_BANNER_BASE_CLASS} ${STUDIO_TONE_CLASSES.warn}`}>
      <span>远端配置已更新至修订版 #{props.remoteRev}，您的本地草稿已保留未清空。</span>
      <StudioButton variant="secondary" size="xs" onClick={props.onAdoptRemote}>
        加载最新版本
      </StudioButton>
    </div>
  )
}

function ReloadTierPreviewBanner(props: {
  readonly preview: ControlPlaneConfigPatchResult | null | undefined
}): JSX.Element | null {
  if (!props.preview) return null
  const tierMeta = HOT_RELOAD_TIER_META[props.preview.level]
  return (
    <div
      data-testid="reload-tier-preview"
      className={`flex-wrap ${EDITOR_BANNER_BASE_CLASS} ${tierMeta.toneClass}`}
    >
      <span className="flex items-center gap-1.5 font-medium">
        <LunarDiamondDot tone={tierMeta.tone} sizePx={RELOAD_TIER_DOT_SIZE_PX} />
        <span>{tierMeta.label}</span>
      </span>
      <span className="studio-mono text-[11px]">
        变更项：{props.preview.changedPointers.join(', ') || '无'}
      </span>
    </div>
  )
}

function ConfigFormFields(props: {
  readonly formDraft: ConfigFormDraft
  readonly portErrorMessage: string | null
  readonly isReadOnly: boolean
  readonly onUpdateField: <K extends keyof ConfigFormDraft>(
    key: K,
    value: ConfigFormDraft[K],
  ) => void
}): JSX.Element {
  const { formDraft, portErrorMessage, isReadOnly, onUpdateField } = props
  const logLevelSelectId = useId()
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {TEXT_CONFIG_FIELDS.map((fieldSpec) => {
        const isPortError = fieldSpec.key === 'webuiPort' && portErrorMessage !== null
        const fieldInputId = `jsonc-form-field-${fieldSpec.key}`
        return (
          <div
            key={fieldSpec.key}
            className={`space-y-1 text-xs ${fieldSpec.isWide ? 'md:col-span-2' : ''}`}
          >
            <label htmlFor={fieldInputId} className="block text-[var(--studio-ink-secondary)]">
              {fieldSpec.label}
            </label>
            <StudioInput
              id={fieldInputId}
              type="text"
              size="sm"
              isMono
              inputMode={fieldSpec.inputMode}
              aria-label={fieldSpec.ariaLabel}
              aria-invalid={isPortError || undefined}
              disabled={isReadOnly}
              value={formDraft[fieldSpec.key]}
              onChange={(event) => onUpdateField(fieldSpec.key, event.target.value)}
              className={isPortError ? PORT_INPUT_ERROR_CLASS : undefined}
            />
            {isPortError && (
              <div
                role="alert"
                data-testid="webui-port-error"
                className="text-[11px] text-[var(--studio-danger)] flex items-center gap-1"
              >
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>{portErrorMessage}</span>
              </div>
            )}
          </div>
        )
      })}
      <div className="space-y-1 text-xs">
        <label htmlFor={logLevelSelectId} className="block text-[var(--studio-ink-secondary)]">
          日志级别
        </label>
        <StudioSelect
          id={logLevelSelectId}
          size="sm"
          aria-label="runtime.log.level"
          disabled={isReadOnly}
          value={formDraft.logLevel}
          onChange={(event) => onUpdateField('logLevel', event.target.value)}
        >
          {LOG_LEVEL_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </StudioSelect>
      </div>
    </div>
  )
}

function EditorToolbar(props: {
  readonly toolbarRef: RefObject<HTMLDivElement | null>
  readonly baselineRev: number
  readonly isDirty: boolean
  readonly hasPendingEdits: boolean
  readonly isReadOnly: boolean
  readonly onReset: () => void
  readonly onPreview: () => void
  readonly onSave: () => void
}): JSX.Element {
  return (
    <div
      ref={props.toolbarRef}
      className="flex flex-wrap items-center justify-between gap-2 pb-2.5 studio-hairline-b"
    >
      <div className="flex items-center gap-2 text-xs">
        <span className="studio-mono px-2 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)]">
          修订版 #{props.baselineRev}
        </span>
        {props.isDirty && (
          <span className="inline-flex items-center gap-1.5 text-[var(--studio-warn)] font-medium">
            <LunarDiamondDot tone="warn" sizePx={DIRTY_INDICATOR_DOT_SIZE_PX} />
            未保存草稿
          </span>
        )}
      </div>
      {!props.isReadOnly && (
        <div className="flex items-center gap-2">
          <StudioButton variant="ghost" size="xs" icon={RotateCcw} onClick={props.onReset}>
            放弃草稿
          </StudioButton>
          <StudioButton
            variant="secondary"
            size="xs"
            icon={Eye}
            disabled={!props.hasPendingEdits}
            onClick={props.onPreview}
          >
            预览影响
          </StudioButton>
          <StudioButton
            variant="primary"
            size="xs"
            icon={Save}
            disabled={!props.hasPendingEdits}
            onClick={props.onSave}
          >
            {SAVE_CONFIG_LABEL}
          </StudioButton>
        </div>
      )}
    </div>
  )
}

function JsoncSourcePane(props: {
  readonly rawJsoncDraft: string
  readonly isReadOnly: boolean
  readonly validationIssues: readonly ControlPlaneConfigValidationIssue[]
  readonly onChangeRaw: (nextRaw: string) => void
  readonly onValidate?: () => void
}): JSX.Element {
  return (
    <div className="space-y-2">
      <textarea
        aria-label={JSONC_TEXTAREA_ARIA_LABEL}
        readOnly={props.isReadOnly}
        value={props.rawJsoncDraft}
        onChange={(event) => props.onChangeRaw(event.target.value)}
        rows={JSONC_EDITOR_ROWS}
        className={JSONC_TEXTAREA_CLASS}
      />
      <div className="flex items-center justify-end gap-2">
        <StudioButton variant="secondary" size="xs" onClick={props.onValidate}>
          校验语法
        </StudioButton>
      </div>
      {props.validationIssues.length > 0 && (
        <div
          role="alert"
          className={`space-y-1 p-2.5 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
        >
          {props.validationIssues.map((issue) => (
            <div key={`${issue.jsonPointer}-${issue.line}-${issue.column}`} className="studio-mono">
              L{issue.line}:C{issue.column} [{issue.code}] {issue.message}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function hasFormFieldChanges(baseline: ConfigFormDraft, current: ConfigFormDraft): boolean {
  // Exclude the commit summary note so typing a note alone never dirties the editor.
  return (
    current.databaseUrl !== baseline.databaseUrl ||
    current.webuiHost !== baseline.webuiHost ||
    current.webuiPort !== baseline.webuiPort ||
    current.logLevel !== baseline.logLevel
  )
}

function useDraftPreservingConfig(
  snapshot: ControlPlaneMaskedConfigSnapshot | null,
  lastCommittedRev: number | null | undefined,
) {
  const [baselineRev, setBaselineRev] = useState<number>(snapshot?.rev ?? INITIAL_REVISION)
  const [baselineForm, setBaselineForm] = useState<ConfigFormDraft>(() =>
    buildInitialFormDraft(snapshot),
  )
  const [baselineRawJsonc, setBaselineRawJsonc] = useState<string>(
    snapshot?.rawJsonc ?? DEFAULT_JSONC_PLACEHOLDER,
  )
  const [formDraft, setFormDraft] = useState<ConfigFormDraft>(() => buildInitialFormDraft(snapshot))
  const [rawJsoncDraft, setRawJsoncDraft] = useState<string>(
    snapshot?.rawJsonc ?? DEFAULT_JSONC_PLACEHOLDER,
  )
  const consumedCommitRevRef = useRef(INITIAL_REVISION)

  const isDirty = useMemo(
    () => hasFormFieldChanges(baselineForm, formDraft) || rawJsoncDraft !== baselineRawJsonc,
    [baselineForm, baselineRawJsonc, formDraft, rawJsoncDraft],
  )

  const syncSnapshotToDraft = useCallback((nextSnapshot: ControlPlaneMaskedConfigSnapshot) => {
    const nextForm = buildInitialFormDraft(nextSnapshot)
    setBaselineRev(nextSnapshot.rev)
    setBaselineForm(nextForm)
    setBaselineRawJsonc(nextSnapshot.rawJsonc)
    setFormDraft(nextForm)
    setRawJsoncDraft(nextSnapshot.rawJsonc)
  }, [])

  const pendingSelfCommitRev =
    snapshot !== null &&
    typeof lastCommittedRev === 'number' &&
    lastCommittedRev > consumedCommitRevRef.current &&
    snapshot.rev >= lastCommittedRev
      ? lastCommittedRev
      : null
  const isPendingSelfCommitSync = pendingSelfCommitRev !== null

  useEffect(() => {
    if (!snapshot) return
    if (pendingSelfCommitRev !== null) {
      consumedCommitRevRef.current = pendingSelfCommitRev
      syncSnapshotToDraft(snapshot)
      return
    }
    if (isDirty) return
    syncSnapshotToDraft(snapshot)
  }, [snapshot, isDirty, pendingSelfCommitRev, syncSnapshotToDraft])

  const adoptRemoteSnapshot = (): void => {
    if (!snapshot) return
    syncSnapshotToDraft(snapshot)
  }

  return {
    baselineRev,
    baselineForm,
    baselineRawJsonc,
    formDraft,
    rawJsoncDraft,
    isDirty,
    isPendingSelfCommitSync,
    adoptRemoteSnapshot,
    updateField: <K extends keyof ConfigFormDraft>(key: K, value: ConfigFormDraft[K]) => {
      setFormDraft((prev) => ({ ...prev, [key]: value }))
    },
    updateRawJsonc: (nextRaw: string) => {
      setRawJsoncDraft(nextRaw)
    },
  }
}

function EditorTabsSection(props: {
  readonly activeTab: ConfigEditorTab
  readonly onChangeTab: (tab: ConfigEditorTab) => void
  readonly draftState: ReturnType<typeof useDraftPreservingConfig>
  readonly portErrorMessage: string | null
  readonly secretKeys: readonly string[]
  readonly validationIssues: readonly ControlPlaneConfigValidationIssue[]
  readonly isReadOnly: boolean
  readonly onReplaceSecret?: (key: string, value: string) => void
  readonly onValidateJsonc?: (rawJsonc: string) => void
}): JSX.Element {
  return (
    <div className="space-y-3">
      <StudioSegmentedControl
        options={EDITOR_TAB_OPTIONS}
        value={props.activeTab}
        onChange={props.onChangeTab}
        layoutGroupId={EDITOR_VIEW_MODE_LAYOUT_GROUP_ID}
        ariaLabel="配置编辑视图切换"
        size="sm"
      />
      {props.activeTab === 'form' ? (
        <div className="space-y-4">
          <ConfigFormFields
            formDraft={props.draftState.formDraft}
            portErrorMessage={props.portErrorMessage}
            isReadOnly={props.isReadOnly}
            onUpdateField={props.draftState.updateField}
          />
          <SecretMaskStrip
            secretKeys={props.secretKeys}
            isReadOnly={props.isReadOnly}
            onReplaceSecret={props.onReplaceSecret}
          />
        </div>
      ) : (
        <JsoncSourcePane
          rawJsoncDraft={props.draftState.rawJsoncDraft}
          isReadOnly={props.isReadOnly}
          validationIssues={props.validationIssues}
          onChangeRaw={props.draftState.updateRawJsonc}
          onValidate={() => props.onValidateJsonc?.(props.draftState.rawJsoncDraft)}
        />
      )}
    </div>
  )
}

function buildActiveViewPatchRequest(params: {
  readonly activeTab: ConfigEditorTab
  readonly expectedRev: number
  readonly summary: string
  readonly isDryRun: boolean
  readonly isPortValid: boolean
  readonly pendingFormEdits: readonly ControlPlaneJsoncPatchOp[]
  readonly rawJsoncDraft: string
  readonly hasPendingRawJsonc: boolean
}): JsoncEditorPatchRequest | null {
  const summary = params.summary.trim() || DEFAULT_SUMMARY_TEXT
  if (params.activeTab === 'jsonc') {
    if (!params.hasPendingRawJsonc) return null
    return {
      expectedRev: params.expectedRev,
      summary,
      rawJsonc: params.rawJsoncDraft,
      isDryRun: params.isDryRun,
    }
  }
  if (!params.isPortValid || params.pendingFormEdits.length === 0) return null
  return {
    expectedRev: params.expectedRev,
    summary,
    edits: params.pendingFormEdits,
    isDryRun: params.isDryRun,
  }
}

function computeJsoncDraftChanges(params: {
  readonly isDirty: boolean
  readonly baselineForm: ConfigFormDraft
  readonly formDraft: ConfigFormDraft
  readonly baselineRawJsonc: string
  readonly rawJsoncDraft: string
  readonly onLocateFormField: (ariaLabel: string) => void
  readonly onLocateJsoncSource: () => void
}): readonly UnsavedDraftChangeItem[] {
  if (!params.isDirty) return []
  const items: UnsavedDraftChangeItem[] = []
  for (const meta of FORM_FIELD_DIFF_META) {
    const prevValue = params.baselineForm[meta.key]
    const nextValue = params.formDraft[meta.key]
    if (prevValue !== nextValue) {
      items.push({
        id: `jsonc-${meta.key}`,
        label: meta.label,
        sectionTitle: JSONC_FORM_SECTION_TITLE,
        summary: `${prevValue} → ${nextValue}`,
        onLocate: () => params.onLocateFormField(meta.ariaLabel),
      })
    }
  }
  if (params.rawJsoncDraft !== params.baselineRawJsonc) {
    items.push({
      id: 'jsonc-raw',
      label: JSONC_SOURCE_LABEL,
      sectionTitle: JSONC_FORM_SECTION_TITLE,
      summary: JSONC_RAW_MODIFIED_SUMMARY,
      onLocate: params.onLocateJsoncSource,
    })
  }
  return items
}

/**
 * Dual-view Form & JSONC configuration editor preserving local unsaved drafts across
 * WS reconnects and remote revisions, supporting comment-preserving source saves,
 * strict port validation, impact previews, and conflict guidance.
 *
 * @param props - Masked config snapshot, preview/validation state, and patch callbacks.
 * @returns Controlled dual-view configuration studio editor.
 */
export function JsoncEditor(props: JsoncEditorProps): JSX.Element {
  const { snapshot, isReadOnly = false } = props
  const [activeTab, setActiveTab] = useState<ConfigEditorTab>('form')
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const draftState = useDraftPreservingConfig(snapshot, props.lastCommittedRev)
  const hasRemoteDrift =
    snapshot !== null &&
    draftState.isDirty &&
    !draftState.isPendingSelfCommitSync &&
    snapshot.rev !== draftState.baselineRev

  const locateFormField = useCallback((ariaLabel: string): void => {
    setActiveTab('form')
    scrollAndPulseElement(`[aria-label="${ariaLabel}"]`)
  }, [])
  const locateJsoncSource = useCallback((): void => {
    setActiveTab('jsonc')
    scrollAndPulseElement(`textarea[aria-label="${JSONC_TEXTAREA_ARIA_LABEL}"]`)
  }, [])

  const isPortModified = draftState.formDraft.webuiPort !== draftState.baselineForm.webuiPort
  const portValidation = isPortModified
    ? validateWebuiPortInput(draftState.formDraft.webuiPort)
    : VALID_UNCHANGED_PORT
  const pendingFormEdits = buildEditsFromFormDraft(
    draftState.baselineForm,
    draftState.formDraft,
    portValidation,
  )
  const hasPendingRawJsonc =
    draftState.rawJsoncDraft !== draftState.baselineRawJsonc &&
    draftState.rawJsoncDraft.trim().length > 0

  const unsavedChanges = useMemo(
    () =>
      computeJsoncDraftChanges({
        isDirty: draftState.isDirty,
        baselineForm: draftState.baselineForm,
        formDraft: draftState.formDraft,
        baselineRawJsonc: draftState.baselineRawJsonc,
        rawJsoncDraft: draftState.rawJsoncDraft,
        onLocateFormField: locateFormField,
        onLocateJsoncSource: locateJsoncSource,
      }),
    [
      draftState.baselineForm,
      draftState.baselineRawJsonc,
      draftState.formDraft,
      draftState.isDirty,
      draftState.rawJsoncDraft,
      locateFormField,
      locateJsoncSource,
    ],
  )

  useUnsavedDraftRegistration({
    sourceId: JSONC_DRAFT_SOURCE_ID,
    label: UNSAVED_DRAFT_LABEL,
    isDirty: draftState.isDirty,
    changes: unsavedChanges,
  })

  const canSubmitActiveView =
    activeTab === 'form'
      ? portValidation.isValid && pendingFormEdits.length > 0
      : hasPendingRawJsonc

  const floatingImpact = useMemo<FloatingDockImpactPreview | null>(
    () =>
      props.previewResult
        ? {
            isApplied:
              typeof props.lastCommittedRev === 'number' &&
              props.previewResult.rev === props.lastCommittedRev,
            level: props.previewResult.level,
            isRestartRequired: props.previewResult.restartRequired,
            changedPointers: props.previewResult.changedPointers,
            affectedEntryIds: props.previewResult.affectedEntryIds,
          }
        : null,
    [props.lastCommittedRev, props.previewResult],
  )

  const submitActiveView = (isDryRun: boolean): void => {
    const request = buildActiveViewPatchRequest({
      activeTab,
      expectedRev: draftState.baselineRev,
      summary: draftState.formDraft.summary,
      isDryRun,
      isPortValid: portValidation.isValid,
      pendingFormEdits,
      rawJsoncDraft: draftState.rawJsoncDraft,
      hasPendingRawJsonc,
    })
    if (request) props.onSubmitPatch?.(request)
  }

  const handleAdoptRemote = (): void => {
    draftState.adoptRemoteSnapshot()
    props.onDismissConflict?.()
  }

  return (
    <section aria-label="双视图配置编辑器" className="space-y-3">
      <EditorToolbar
        toolbarRef={toolbarRef}
        baselineRev={draftState.baselineRev}
        isDirty={draftState.isDirty}
        hasPendingEdits={canSubmitActiveView}
        isReadOnly={isReadOnly}
        onReset={handleAdoptRemote}
        onPreview={() => submitActiveView(true)}
        onSave={() => submitActiveView(false)}
      />
      <ConflictOrDriftBanner
        conflictMessage={props.conflictMessage}
        hasRemoteDrift={hasRemoteDrift}
        remoteRev={snapshot?.rev ?? null}
        onAdoptRemote={handleAdoptRemote}
      />
      <ReloadTierPreviewBanner preview={props.previewResult} />
      <EditorTabsSection
        activeTab={activeTab}
        onChangeTab={setActiveTab}
        draftState={draftState}
        portErrorMessage={portValidation.errorMessage}
        secretKeys={snapshot?.secretKeys ?? []}
        validationIssues={props.validationIssues ?? []}
        isReadOnly={isReadOnly}
        onReplaceSecret={props.onReplaceSecret}
        onValidateJsonc={props.onValidateJsonc}
      />
      <StudioFloatingDock
        toolbarAnchorRef={toolbarRef}
        isDirty={draftState.isDirty && canSubmitActiveView}
        isSaveDisabled={isReadOnly || !canSubmitActiveView}
        saveLabel={SAVE_CONFIG_LABEL}
        onSave={isReadOnly ? undefined : () => submitActiveView(false)}
        isPreviewDisabled={isReadOnly || !canSubmitActiveView}
        onPreview={isReadOnly ? undefined : () => submitActiveView(true)}
        impactResult={floatingImpact}
      />
    </section>
  )
}
