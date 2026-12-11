import type {
  ControlPlaneConfigPatchResult,
  ControlPlaneConfigValidationIssue,
  ControlPlaneHotReloadLevel,
  ControlPlaneJsoncPatchOp,
  ControlPlaneMaskedConfigSnapshot,
} from '@elysia-ai/webui/contracts'
import * as Tabs from '@radix-ui/react-tabs'
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Eye,
  KeyRound,
  RotateCcw,
  Save,
  SlidersHorizontal,
} from 'lucide-react'
import { type JSX, useCallback, useEffect, useRef, useState } from 'react'
import { useStudioStore } from '../lib/store.ts'

const DEFAULT_JSONC_PLACEHOLDER = '{\n  // elysia.config.json\n}'
const DEFAULT_SUMMARY_TEXT = 'WebUI Studio 配置更新'
const DEFAULT_DATABASE_URL = 'file:./data/elysia.db'
const DEFAULT_WEBUI_HOST = '127.0.0.1'
const DEFAULT_WEBUI_PORT = '5140'
const DEFAULT_LOG_LEVEL = 'info'
const JSONC_EDITOR_ROWS = 16
const MIN_WEBUI_PORT = 1
const MAX_WEBUI_PORT = 65_535
const INTEGER_DIGITS_PATTERN = /^\d+$/

type ConfigEditorTab = 'form' | 'jsonc'

interface WebuiPortValidationResult {
  readonly isValid: boolean
  readonly parsedPort: number | null
  readonly errorMessage: string | null
}

const VALID_UNCHANGED_PORT: WebuiPortValidationResult = {
  isValid: true,
  parsedPort: null,
  errorMessage: null,
}

const HOT_RELOAD_TIER_META: Readonly<
  Record<ControlPlaneHotReloadLevel, { readonly label: string; readonly toneClass: string }>
> = {
  L0: {
    label: 'L0 热读（零重启、立即生效）',
    toneClass:
      'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]',
  },
  L1: {
    label: 'L1 局部重载（仅重载受影响子树，WebUI 零断连）',
    toneClass:
      'border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]',
  },
  L2: {
    label: 'L2 受控重启（需退出码 51 优雅替换进程）',
    toneClass:
      'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]',
  },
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
  /** Latest dry-run L0/L1/L2 preview returned by `config.patch({ dryRun: true })`. */
  readonly previewResult?: ControlPlaneConfigPatchResult | null
  /** Inline validation diagnostics returned by `config.validate`. */
  readonly validationIssues?: readonly ControlPlaneConfigValidationIssue[]
  /** Optimistic lock conflict message (`409 CONFIG_CONFLICT`) when remote rev moved ahead. */
  readonly conflictMessage?: string | null
  /** Latest non-dryRun revision committed by this editor so baseline syncs cleanly after save. */
  readonly lastCommittedRev?: number | null
  /** Invoked to validate raw JSONC text. */
  readonly onValidateJsonc?: (rawJsonc: string) => void
  /** Invoked to preview or apply structured `edits` or `rawJsonc` source with `expectedRev`. */
  readonly onSubmitPatch?: (request: JsoncEditorPatchRequest) => void
  /** Invoked when setting a masked secret key one-way (`secrets.setKey`). */
  readonly onReplaceSecret?: (key: string, value: string) => void
}

function readPathString(
  root: Readonly<Record<string, unknown>> | undefined,
  segments: readonly string[],
  fallback: string,
): string {
  let cursor: unknown = root
  for (const segment of segments) {
    if (!cursor || typeof cursor !== 'object') return fallback
    cursor = (cursor as Readonly<Record<string, unknown>>)[segment]
  }
  return cursor !== undefined && cursor !== null ? String(cursor) : fallback
}

function buildInitialFormDraft(snapshot: ControlPlaneMaskedConfigSnapshot | null): ConfigFormDraft {
  const root = snapshot?.data
  return {
    databaseUrl: readPathString(root, ['database', 'url'], DEFAULT_DATABASE_URL),
    webuiHost: readPathString(root, ['webui', 'host'], DEFAULT_WEBUI_HOST),
    webuiPort: readPathString(root, ['webui', 'port'], DEFAULT_WEBUI_PORT),
    logLevel: readPathString(root, ['runtime', 'log', 'level'], DEFAULT_LOG_LEVEL),
    summary: DEFAULT_SUMMARY_TEXT,
  }
}

function validateWebuiPortInput(rawPort: string): WebuiPortValidationResult {
  const trimmed = rawPort.trim()
  if (trimmed.length === 0) {
    return {
      isValid: false,
      parsedPort: null,
      errorMessage: `控制面端口不能为空，请输入 ${String(MIN_WEBUI_PORT)}–${String(MAX_WEBUI_PORT)} 之间的整数。`,
    }
  }
  if (!INTEGER_DIGITS_PATTERN.test(trimmed)) {
    return {
      isValid: false,
      parsedPort: null,
      errorMessage: `控制面端口必须为 ${String(MIN_WEBUI_PORT)}–${String(MAX_WEBUI_PORT)} 之间的整数，禁止小数或非法字符。`,
    }
  }
  const parsedPort = Number(trimmed)
  if (
    !Number.isSafeInteger(parsedPort) ||
    parsedPort < MIN_WEBUI_PORT ||
    parsedPort > MAX_WEBUI_PORT
  ) {
    return {
      isValid: false,
      parsedPort: null,
      errorMessage: `控制面端口超出合法范围，请输入 ${String(MIN_WEBUI_PORT)}–${String(MAX_WEBUI_PORT)} 之间的整数。`,
    }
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
    edits.push({ path: ['database', 'url'], value: current.databaseUrl })
  }
  if (current.webuiHost !== baseline.webuiHost) {
    edits.push({ path: ['webui', 'host'], value: current.webuiHost })
  }
  if (
    current.webuiPort !== baseline.webuiPort &&
    portValidation.isValid &&
    portValidation.parsedPort !== null
  ) {
    edits.push({ path: ['webui', 'port'], value: portValidation.parsedPort })
  }
  if (current.logLevel !== baseline.logLevel) {
    edits.push({ path: ['runtime', 'log', 'level'], value: current.logLevel })
  }
  return edits
}

function SecretMaskStrip(props: {
  readonly secretKeys: readonly string[]
  readonly isReadOnly: boolean
  readonly onReplaceSecret?: (key: string, value: string) => void
}): JSX.Element | null {
  const [selectedKey, setSelectedKey] = useState('')
  const [secretValue, setSecretValue] = useState('')
  if (props.secretKeys.length === 0 && !props.onReplaceSecret) return null
  const activeKey = selectedKey || props.secretKeys[0] || ''

  return (
    <div className="pt-3 studio-hairline-t space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-medium">
        <KeyRound className="w-3.5 h-3.5 text-[var(--studio-ink-muted)]" />
        <span>单向密钥覆写（已配置密钥永不回显明文）</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label="密钥名称"
          disabled={props.isReadOnly}
          value={activeKey}
          onChange={(event) => setSelectedKey(event.target.value)}
          placeholder="例如 llm.openai_api_key"
          className="w-52 px-2 py-1 text-xs studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
        />
        <input
          type="password"
          aria-label="新密钥值"
          disabled={props.isReadOnly}
          value={secretValue}
          onChange={(event) => setSecretValue(event.target.value)}
          placeholder="输入新密钥值替换 ***"
          className="flex-1 min-w-[180px] px-2 py-1 text-xs studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
        />
        <button
          type="button"
          disabled={props.isReadOnly || !activeKey.trim() || !secretValue.trim()}
          onClick={() => {
            props.onReplaceSecret?.(activeKey.trim(), secretValue)
            setSecretValue('')
          }}
          className="px-2.5 py-1 text-xs rounded border border-[var(--studio-hairline-strong)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
        >
          覆盖写入
        </button>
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
        className="flex items-center justify-between gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
      >
        <span className="flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{props.conflictMessage}</span>
        </span>
        <button
          type="button"
          onClick={props.onAdoptRemote}
          className="shrink-0 px-2 py-0.5 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer"
        >
          同步最新基线
        </button>
      </div>
    )
  }
  if (!props.hasRemoteDrift || props.remoteRev === null) return null
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]"
    >
      <span>远端配置已更新至修订版 #{props.remoteRev}，您的本地草稿已保留未清空。</span>
      <button
        type="button"
        onClick={props.onAdoptRemote}
        className="shrink-0 px-2 py-0.5 rounded border border-[var(--studio-warn-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer"
      >
        加载远端版本
      </button>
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
      className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs rounded border ${tierMeta.toneClass}`}
    >
      <span className="flex items-center gap-1.5 font-medium">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>{tierMeta.label}</span>
      </span>
      <span className="studio-mono text-[11px]">
        变更指针: {props.preview.changedPointers.join(', ') || '无'}
      </span>
    </div>
  )
}

const TEXT_CONFIG_FIELDS: readonly {
  readonly key: Exclude<keyof ConfigFormDraft, 'logLevel'>
  readonly label: string
  readonly ariaLabel: string
  readonly inputMode?: 'numeric'
  readonly isWide?: boolean
}[] = [
  {
    key: 'databaseUrl',
    label: '数据库地址 (database.url · L1)',
    ariaLabel: 'database.url',
  },
  {
    key: 'webuiHost',
    label: '控制面监听地址 (webui.host · L2)',
    ariaLabel: 'webui.host',
  },
  {
    key: 'webuiPort',
    label: '控制面端口 (webui.port · L2)',
    ariaLabel: 'webui.port',
    inputMode: 'numeric',
  },
  { key: 'summary', label: '本次修订摘要', ariaLabel: '修订摘要', isWide: true },
]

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
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {TEXT_CONFIG_FIELDS.map((field) => {
        const isPortError = field.key === 'webuiPort' && portErrorMessage !== null
        return (
          <label
            key={field.key}
            className={`space-y-1 text-xs ${field.isWide ? 'md:col-span-2' : ''}`}
          >
            <span className="text-[var(--studio-ink-secondary)]">{field.label}</span>
            <input
              type="text"
              inputMode={field.inputMode}
              aria-label={field.ariaLabel}
              aria-invalid={isPortError || undefined}
              disabled={isReadOnly}
              value={formDraft[field.key]}
              onChange={(event) => onUpdateField(field.key, event.target.value)}
              className={`w-full px-2.5 py-1.5 studio-mono border rounded bg-[var(--studio-canvas)] ${
                isPortError
                  ? 'border-[var(--studio-danger)] text-[var(--studio-danger)]'
                  : 'border-[var(--studio-hairline)]'
              }`}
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
          </label>
        )
      })}
      <label className="space-y-1 text-xs">
        <span className="text-[var(--studio-ink-secondary)]">
          日志等级 (runtime.log.level · L0)
        </span>
        <select
          aria-label="runtime.log.level"
          disabled={isReadOnly}
          value={formDraft.logLevel}
          onChange={(event) => onUpdateField('logLevel', event.target.value)}
          className="w-full px-2.5 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
        >
          <option value="trace">trace</option>
          <option value="debug">debug</option>
          <option value="info">info</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
          <option value="fatal">fatal</option>
        </select>
      </label>
    </div>
  )
}

function EditorToolbar(props: {
  readonly baselineRev: number
  readonly activeTab: ConfigEditorTab
  readonly isDirty: boolean
  readonly hasPendingEdits: boolean
  readonly isReadOnly: boolean
  readonly onReset: () => void
  readonly onPreview: () => void
  readonly onSave: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 studio-hairline-b">
      <div className="flex items-center gap-2 text-xs">
        <span className="studio-mono px-2 py-0.5 rounded bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)]">
          expectedRev #{props.baselineRev}
        </span>
        <span className="text-[11px] studio-mono text-[var(--studio-ink-muted)]">
          {props.activeTab === 'jsonc' ? 'rawJsonc 提交模式' : '结构化表单模式'}
        </span>
        {props.isDirty && <span className="text-[var(--studio-warn)] font-medium">未保存草稿</span>}
      </div>
      {!props.isReadOnly && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={props.onReset}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            放弃草稿
          </button>
          <button
            type="button"
            disabled={!props.hasPendingEdits}
            onClick={props.onPreview}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-[var(--studio-hairline-strong)] rounded hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
          >
            <Eye className="w-3 h-3" />
            预览 L0/L1/L2
          </button>
          <button
            type="button"
            disabled={!props.hasPendingEdits}
            onClick={props.onSave}
            className="inline-flex items-center gap-1 px-3 py-1 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-3 h-3" />
            保存配置
          </button>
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
        aria-label="JSONC 配置源码"
        readOnly={props.isReadOnly}
        value={props.rawJsoncDraft}
        onChange={(event) => props.onChangeRaw(event.target.value)}
        rows={JSONC_EDITOR_ROWS}
        className="w-full p-3 text-xs studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)] outline-none focus:border-[var(--studio-accent)]"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-[var(--studio-ink-muted)]">
          保留全部用户 JSONC 注释与尾逗号；预览与保存以 rawJsonc 模式提交并自动拦截 *** 掩码覆写。
        </span>
        <button
          type="button"
          onClick={props.onValidate}
          className="shrink-0 px-2.5 py-1 text-xs border border-[var(--studio-hairline-strong)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          校验 JSONC 语法
        </button>
      </div>
      {props.validationIssues.length > 0 && (
        <div
          role="alert"
          className="space-y-1 p-2.5 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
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

function useDraftPreservingConfig(
  snapshot: ControlPlaneMaskedConfigSnapshot | null,
  lastCommittedRev: number | null | undefined,
) {
  const [baselineRev, setBaselineRev] = useState<number>(snapshot?.rev ?? 0)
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
  const [isDirty, setIsDirty] = useState(false)
  const consumedCommitRevRef = useRef(0)

  const syncSnapshotToDraft = useCallback((nextSnapshot: ControlPlaneMaskedConfigSnapshot) => {
    const nextForm = buildInitialFormDraft(nextSnapshot)
    setBaselineRev(nextSnapshot.rev)
    setBaselineForm(nextForm)
    setBaselineRawJsonc(nextSnapshot.rawJsonc)
    setFormDraft(nextForm)
    setRawJsoncDraft(nextSnapshot.rawJsonc)
  }, [])

  const isPendingSelfCommitSync =
    snapshot !== null &&
    lastCommittedRev !== null &&
    lastCommittedRev !== undefined &&
    lastCommittedRev > consumedCommitRevRef.current &&
    snapshot.rev >= lastCommittedRev

  useEffect(() => {
    if (!snapshot) return
    if (isPendingSelfCommitSync && lastCommittedRev !== null && lastCommittedRev !== undefined) {
      consumedCommitRevRef.current = lastCommittedRev
      syncSnapshotToDraft(snapshot)
      setIsDirty(false)
      return
    }
    if (isDirty) return
    syncSnapshotToDraft(snapshot)
  }, [snapshot, isDirty, isPendingSelfCommitSync, lastCommittedRev, syncSnapshotToDraft])

  useEffect(() => {
    useStudioStore.getState().setUnsavedDraft(isDirty, isDirty ? '配置编辑器' : null)
    return () => {
      useStudioStore.getState().setUnsavedDraft(false)
    }
  }, [isDirty])

  const adoptRemoteSnapshot = (): void => {
    if (!snapshot) return
    syncSnapshotToDraft(snapshot)
    setIsDirty(false)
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
      setIsDirty(true)
      setFormDraft((prev) => ({ ...prev, [key]: value }))
    },
    updateRawJsonc: (nextRaw: string) => {
      setIsDirty(true)
      setRawJsoncDraft(nextRaw)
    },
  }
}

function EditorTabsSection(props: {
  readonly activeTab: ConfigEditorTab
  readonly onChangeTab: (tab: ConfigEditorTab) => void
  readonly draft: ReturnType<typeof useDraftPreservingConfig>
  readonly portErrorMessage: string | null
  readonly secretKeys: readonly string[]
  readonly validationIssues: readonly ControlPlaneConfigValidationIssue[]
  readonly isReadOnly: boolean
  readonly onReplaceSecret?: (key: string, value: string) => void
  readonly onValidateJsonc?: (rawJsonc: string) => void
}): JSX.Element {
  return (
    <Tabs.Root
      value={props.activeTab}
      onValueChange={(nextValue) => props.onChangeTab(nextValue === 'jsonc' ? 'jsonc' : 'form')}
      className="space-y-3"
    >
      <Tabs.List className="inline-flex border border-[var(--studio-hairline)] rounded p-0.5 bg-[var(--studio-surface-subtle)]">
        <Tabs.Trigger
          value="form"
          onClick={() => props.onChangeTab('form')}
          className="inline-flex items-center gap-1.5 px-3 py-1 text-xs rounded data-[state=active]:bg-[var(--studio-surface)] data-[state=active]:font-medium cursor-pointer"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          表单视图
        </Tabs.Trigger>
        <Tabs.Trigger
          value="jsonc"
          onClick={() => props.onChangeTab('jsonc')}
          className="inline-flex items-center gap-1.5 px-3 py-1 text-xs rounded data-[state=active]:bg-[var(--studio-surface)] data-[state=active]:font-medium cursor-pointer"
        >
          <Code2 className="w-3.5 h-3.5" />
          JSONC 源码视图
        </Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="form" className="space-y-4">
        <ConfigFormFields
          formDraft={props.draft.formDraft}
          portErrorMessage={props.portErrorMessage}
          isReadOnly={props.isReadOnly}
          onUpdateField={props.draft.updateField}
        />
        <SecretMaskStrip
          secretKeys={props.secretKeys}
          isReadOnly={props.isReadOnly}
          onReplaceSecret={props.onReplaceSecret}
        />
      </Tabs.Content>
      <Tabs.Content value="jsonc">
        <JsoncSourcePane
          rawJsoncDraft={props.draft.rawJsoncDraft}
          isReadOnly={props.isReadOnly}
          validationIssues={props.validationIssues}
          onChangeRaw={props.draft.updateRawJsonc}
          onValidate={() => props.onValidateJsonc?.(props.draft.rawJsoncDraft)}
        />
      </Tabs.Content>
    </Tabs.Root>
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

/**
 * Dual-view Form & JSONC configuration editor preserving local unsaved drafts across
 * WS reconnects and remote revisions, supporting comment-preserving `rawJsonc` saves,
 * strict `webui.port` validation, L0/L1/L2 impact previews, and `409` conflict guidance.
 *
 * @param props - Masked config snapshot, preview/validation state, and patch callbacks.
 * @returns Controlled dual-view configuration studio editor.
 */
export function JsoncEditor(props: JsoncEditorProps): JSX.Element {
  const { snapshot, isReadOnly = false } = props
  const [activeTab, setActiveTab] = useState<ConfigEditorTab>('form')
  const draft = useDraftPreservingConfig(snapshot, props.lastCommittedRev)
  const hasRemoteDrift = Boolean(
    snapshot &&
      draft.isDirty &&
      !draft.isPendingSelfCommitSync &&
      snapshot.rev !== draft.baselineRev,
  )

  const isPortModified = draft.formDraft.webuiPort !== draft.baselineForm.webuiPort
  const portValidation = isPortModified
    ? validateWebuiPortInput(draft.formDraft.webuiPort)
    : VALID_UNCHANGED_PORT
  const pendingFormEdits = buildEditsFromFormDraft(
    draft.baselineForm,
    draft.formDraft,
    portValidation,
  )
  const hasPendingRawJsonc =
    draft.rawJsoncDraft !== draft.baselineRawJsonc && draft.rawJsoncDraft.trim().length > 0
  const canSubmitActiveView =
    activeTab === 'form'
      ? portValidation.isValid && pendingFormEdits.length > 0
      : hasPendingRawJsonc

  const submitActiveView = (isDryRun: boolean): void => {
    const request = buildActiveViewPatchRequest({
      activeTab,
      expectedRev: draft.baselineRev,
      summary: draft.formDraft.summary,
      isDryRun,
      isPortValid: portValidation.isValid,
      pendingFormEdits,
      rawJsoncDraft: draft.rawJsoncDraft,
      hasPendingRawJsonc,
    })
    if (request) props.onSubmitPatch?.(request)
  }

  return (
    <section aria-label="双视图配置编辑器" className="space-y-3">
      <EditorToolbar
        baselineRev={draft.baselineRev}
        activeTab={activeTab}
        isDirty={draft.isDirty}
        hasPendingEdits={canSubmitActiveView}
        isReadOnly={isReadOnly}
        onReset={draft.adoptRemoteSnapshot}
        onPreview={() => submitActiveView(true)}
        onSave={() => submitActiveView(false)}
      />
      <ConflictOrDriftBanner
        conflictMessage={props.conflictMessage}
        hasRemoteDrift={hasRemoteDrift}
        remoteRev={snapshot?.rev ?? null}
        onAdoptRemote={draft.adoptRemoteSnapshot}
      />
      <ReloadTierPreviewBanner preview={props.previewResult} />
      <EditorTabsSection
        activeTab={activeTab}
        onChangeTab={setActiveTab}
        draft={draft}
        portErrorMessage={portValidation.errorMessage}
        secretKeys={snapshot?.secretKeys ?? []}
        validationIssues={props.validationIssues ?? []}
        isReadOnly={isReadOnly}
        onReplaceSecret={props.onReplaceSecret}
        onValidateJsonc={props.onValidateJsonc}
      />
    </section>
  )
}
