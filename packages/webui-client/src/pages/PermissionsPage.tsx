import type {
  ControlPlanePermissionLevel,
  ControlPlanePermissionPolicy,
  ControlPlanePermissionTierAlias,
  ControlPlanePolicyEffect,
  ControlPlanePolicySubjectType,
  ControlPlaneRuleScopeType,
  PermissionsUpsertPolicyInput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Plus, RefreshCw, Save, ShieldCheck, Trash2 } from 'lucide-react'
import { type JSX, useEffect, useRef, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import {
  type ControlPlaneRpcClient,
  isConfigConflictError,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../lib/scope-id.ts'
import { useStudioStore } from '../lib/store.ts'

const POLICIES_FETCH_LIMIT = 100
const DEFAULT_NEW_LEVEL_RANK_STEP = 10
const DEFAULT_POLICY_PRIORITY = 0
const MIN_LEVEL_RANK = 0
const DEFAULT_LEVELS_SAVE_SUMMARY = 'WebUI Studio 更新权限等级表'

const TIER_ALIAS_OPTIONS: readonly ControlPlanePermissionTierAlias[] = [
  'guest',
  'member',
  'moderator',
  'admin',
  'owner',
]
const SUBJECT_TYPE_OPTIONS: readonly ControlPlanePolicySubjectType[] = [
  'user',
  'level',
  'role',
  'everyone',
]
const SCOPE_TYPE_OPTIONS: readonly ControlPlaneRuleScopeType[] = [
  'global',
  'platform',
  'guild',
  'channel',
]

/** Props accepted by {@link PermissionsPage}. */
export interface PermissionsPageProps {
  /** Strongly typed RPC client targeting `permissions/*` control plane methods. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts write mutations when the authenticated principal has `observer` role. */
  readonly isReadOnly?: boolean
}

interface DraftLevelRow {
  readonly rowKey: string
  readonly id: string
  readonly label: string
  readonly rankText: string
  readonly tierAlias: ControlPlanePermissionTierAlias | ''
}

interface PolicyDraftFormState {
  readonly subjectType: ControlPlanePolicySubjectType
  readonly subjectId: string
  readonly scopeType: ControlPlaneRuleScopeType
  readonly scopeId: string
  readonly capability: string
  readonly effect: ControlPlanePolicyEffect
  readonly priorityText: string
  readonly reason: string
}

const INITIAL_POLICY_FORM: PolicyDraftFormState = {
  subjectType: 'user',
  subjectId: '',
  scopeType: 'global',
  scopeId: '*',
  capability: '',
  effect: 'allow',
  priorityText: String(DEFAULT_POLICY_PRIORITY),
  reason: '',
}

function toDraftLevelRows(
  levels: readonly ControlPlanePermissionLevel[],
  seed: number,
): readonly DraftLevelRow[] {
  return levels.map((level, index) => ({
    rowKey: `lvl-${String(seed)}-${String(index)}`,
    id: level.id,
    label: level.label,
    rankText: String(level.rank),
    tierAlias: level.tierAlias ?? '',
  }))
}

function parseAndValidateLevelRows(
  rows: readonly DraftLevelRow[],
):
  | { readonly isValid: true; readonly levels: readonly ControlPlanePermissionLevel[] }
  | { readonly isValid: false; readonly message: string } {
  if (rows.length === 0) {
    return { isValid: false, message: '权限等级表至少需要保留 1 个等级条目。' }
  }
  const seenIds = new Set<string>()
  const parsed: ControlPlanePermissionLevel[] = []
  for (const row of rows) {
    const id = row.id.trim()
    const label = row.label.trim()
    const rank = Number(row.rankText.trim())
    if (id.length === 0 || label.length === 0) {
      return { isValid: false, message: '所有等级条目的 ID 与显示名称均不能为空。' }
    }
    if (seenIds.has(id)) {
      return { isValid: false, message: `存在重复的权限等级 ID：「${id}」。` }
    }
    if (row.rankText.trim().length === 0 || !Number.isInteger(rank) || rank < MIN_LEVEL_RANK) {
      return { isValid: false, message: `等级「${id}」的 rank 必须为非负整数。` }
    }
    seenIds.add(id)
    parsed.push({
      id,
      label,
      rank,
      ...(row.tierAlias !== '' ? { tierAlias: row.tierAlias } : {}),
    })
  }
  return { isValid: true, levels: parsed.sort((left, right) => left.rank - right.rank) }
}

function buildNextLevelRow(rows: readonly DraftLevelRow[], keySeed: number): DraftLevelRow {
  const maxRank = rows.reduce((highest, row) => {
    const parsed = Number(row.rankText)
    return Number.isFinite(parsed) ? Math.max(highest, parsed) : highest
  }, 0)
  const nextRank = maxRank + DEFAULT_NEW_LEVEL_RANK_STEP
  return {
    rowKey: `lvl-new-${String(keySeed)}`,
    id: `level_${String(nextRank)}`,
    label: `自定义等级 ${String(nextRank)}`,
    rankText: String(nextRank),
    tierAlias: '',
  }
}

function LevelRowEditor(props: {
  readonly row: DraftLevelRow
  readonly isReadOnly: boolean
  readonly onChange: (patch: Partial<DraftLevelRow>) => void
  readonly onRemove: () => void
}): JSX.Element {
  const { row } = props
  return (
    <div className="px-4 py-2 grid grid-cols-1 md:grid-cols-[1fr_1fr_110px_140px_auto] gap-2 items-center text-xs">
      <input
        type="text"
        aria-label="权限等级 ID"
        disabled={props.isReadOnly}
        value={row.id}
        onChange={(event) => props.onChange({ id: event.target.value })}
        className="px-2 py-1 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      />
      <input
        type="text"
        aria-label="权限等级名称"
        disabled={props.isReadOnly}
        value={row.label}
        onChange={(event) => props.onChange({ label: event.target.value })}
        className="px-2 py-1 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      />
      <input
        type="number"
        min={MIN_LEVEL_RANK}
        step={1}
        aria-label="权限等级 Rank"
        disabled={props.isReadOnly}
        value={row.rankText}
        onChange={(event) => props.onChange({ rankText: event.target.value })}
        className="px-2 py-1 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      />
      <select
        aria-label="权限语义别名"
        disabled={props.isReadOnly}
        value={row.tierAlias}
        onChange={(event) =>
          props.onChange({
            tierAlias: event.target.value as ControlPlanePermissionTierAlias | '',
          })
        }
        className="px-2 py-1 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      >
        <option value="">无别名</option>
        {TIER_ALIAS_OPTIONS.map((alias) => (
          <option key={alias} value={alias}>
            {alias}
          </option>
        ))}
      </select>
      {!props.isReadOnly && (
        <button
          type="button"
          aria-label={`删除等级 ${row.id}`}
          onClick={props.onRemove}
          className="p-1.5 rounded border border-[var(--studio-hairline)] text-[var(--studio-danger)] hover:bg-[var(--studio-danger-soft)] cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  )
}

interface StatusFeedback {
  readonly tone: 'ok' | 'error'
  readonly text: string
}

function formatSaveLevelsError(error: unknown): string {
  if (isConfigConflictError(error)) {
    return `并发配置冲突 (409)：${error.message}`
  }
  return error instanceof Error ? error.message : '保存权限等级表失败'
}

function useSparseLevelsController(rpcClient: ControlPlaneRpcClient) {
  const queryClient = useQueryClient()
  const seedRef = useRef(1)
  const [rows, setRows] = useState<readonly DraftLevelRow[]>([])
  const [isDirty, setIsDirty] = useState(false)
  const [feedback, setFeedback] = useState<StatusFeedback | null>(null)

  const levelsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.permissionsLevels,
    queryFn: ({ signal }) => rpcClient.call('permissions/getLevels', {}, signal),
  })

  useEffect(() => {
    if (!levelsQuery.data || isDirty) return
    seedRef.current += 1
    setRows(toDraftLevelRows(levelsQuery.data.levels, seedRef.current))
  }, [levelsQuery.data, isDirty])

  useEffect(() => {
    useStudioStore.getState().setUnsavedDraft(isDirty, isDirty ? '权限等级表' : null)
    return () => {
      useStudioStore.getState().setUnsavedDraft(false)
    }
  }, [isDirty])

  const saveMutation = useMutation({
    mutationFn: (levels: readonly ControlPlanePermissionLevel[]) =>
      rpcClient.call('permissions/saveLevels', {
        expectedRev: levelsQuery.data?.rev,
        summary: DEFAULT_LEVELS_SAVE_SUMMARY,
        levels,
      }),
    onSuccess: (result) => {
      setIsDirty(false)
      seedRef.current += 1
      setRows(toDraftLevelRows(result.levels, seedRef.current))
      queryClient.setQueryData(STUDIO_QUERY_KEYS.permissionsLevels, {
        rev: result.rev,
        levels: result.levels,
      })
      setFeedback({
        tone: 'ok',
        text: `已保注释保存权限等级表（rev #${String(result.rev)}，共 ${String(result.levels.length)} 项）。`,
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsLevels })
    },
    onError: (error) => {
      setFeedback({ tone: 'error', text: formatSaveLevelsError(error) })
      if (isConfigConflictError(error)) {
        setIsDirty(false)
        void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsLevels })
      }
    },
  })

  const mutateRows = (updater: (prev: readonly DraftLevelRow[]) => readonly DraftLevelRow[]) => {
    setIsDirty(true)
    setFeedback(null)
    setRows(updater)
  }

  return {
    rows,
    feedback,
    rev: levelsQuery.data?.rev,
    isLoading: levelsQuery.isPending,
    isSaving: saveMutation.isPending,
    updateRow: (rowKey: string, patch: Partial<DraftLevelRow>) =>
      mutateRows((prev) => prev.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row))),
    removeRow: (rowKey: string) =>
      mutateRows((prev) => prev.filter((row) => row.rowKey !== rowKey)),
    addRow: () => {
      seedRef.current += 1
      const nextSeed = seedRef.current
      mutateRows((prev) => [...prev, buildNextLevelRow(prev, nextSeed)])
    },
    submitLevels: () => {
      const validated = parseAndValidateLevelRows(rows)
      if (!validated.isValid) {
        setFeedback({ tone: 'error', text: validated.message })
        return
      }
      saveMutation.mutate(validated.levels)
    },
  }
}

function SparseLevelsHeader(props: {
  readonly rev?: number
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onAddRow: () => void
  readonly onSave: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="space-y-0.5">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-[var(--studio-accent)]" />
          稀疏权限等级表 (`runtime.permissionLevels`)
          {props.rev !== undefined && (
            <span className="studio-mono text-[11px] font-normal">· rev #{props.rev}</span>
          )}
        </h2>
        <p className="text-xs text-[var(--studio-ink-muted)]">
          通过 `ctx.config.patch` 保注释更新，无数据库降级模式下仍可独立维护。
        </p>
      </div>
      {!props.isReadOnly && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={props.onAddRow}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            添加等级
          </button>
          <button
            type="button"
            disabled={props.isSaving}
            onClick={props.onSave}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded bg-[var(--studio-accent)] text-white disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-3 h-3" />
            {props.isSaving ? '保存中…' : '保存等级表'}
          </button>
        </div>
      )}
    </div>
  )
}

function SparseLevelsSection(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const ctrl = useSparseLevelsController(props.rpcClient)
  const [pendingRemoveRow, setPendingRemoveRow] = useState<DraftLevelRow | null>(null)
  return (
    <section className="px-6 py-4 space-y-3" data-testid="permissions-levels-section">
      <SparseLevelsHeader
        rev={ctrl.rev}
        isReadOnly={props.isReadOnly}
        isSaving={ctrl.isSaving}
        onAddRow={ctrl.addRow}
        onSave={ctrl.submitLevels}
      />
      {ctrl.feedback && (
        <div
          role={ctrl.feedback.tone === 'error' ? 'alert' : 'status'}
          className={`px-3 py-2 text-xs rounded border ${
            ctrl.feedback.tone === 'error'
              ? 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
              : 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
          }`}
        >
          {ctrl.feedback.text}
        </div>
      )}
      <div className="border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)] divide-y divide-[var(--studio-hairline)]">
        <div className="px-4 py-2 grid grid-cols-1 md:grid-cols-[1fr_1fr_110px_140px_auto] gap-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
          <span>等级 ID</span>
          <span>显示名称</span>
          <span>Rank</span>
          <span>语义别名</span>
          <span className="sr-only">操作</span>
        </div>
        {ctrl.rows.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
            {ctrl.isLoading ? '加载权限等级表中…' : '暂无权限等级条目。'}
          </div>
        ) : (
          ctrl.rows.map((row) => (
            <LevelRowEditor
              key={row.rowKey}
              row={row}
              isReadOnly={props.isReadOnly}
              onChange={(patch) => ctrl.updateRow(row.rowKey, patch)}
              onRemove={() => setPendingRemoveRow(row)}
            />
          ))
        )}
      </div>
      <ConfirmDialog
        isOpen={pendingRemoveRow !== null}
        title="确认删除权限等级行"
        description={
          pendingRemoveRow !== null
            ? `确定要从草稿中移除权限等级「${pendingRemoveRow.id || '未命名'}」（rank=${pendingRemoveRow.rankText}）吗？点击「保存等级表」后将生效。`
            : ''
        }
        confirmLabel="确认移除"
        tone="danger"
        onCancel={() => setPendingRemoveRow(null)}
        onConfirm={() => {
          if (pendingRemoveRow !== null) {
            ctrl.removeRow(pendingRemoveRow.rowKey)
            setPendingRemoveRow(null)
          }
        }}
      />
    </section>
  )
}

function validatePolicyDraftForm(
  form: PolicyDraftFormState,
):
  | { readonly isValid: true; readonly payload: PermissionsUpsertPolicyInput }
  | { readonly isValid: false; readonly message: string } {
  const subjectId = form.subjectType === 'everyone' ? '*' : form.subjectId.trim()
  const scopeId = form.scopeType === 'global' ? '*' : form.scopeId.trim()
  const capability = form.capability.trim()
  const priority = Number(form.priorityText.trim() || '0')
  if (subjectId.length === 0 || scopeId.length === 0 || capability.length === 0) {
    return { isValid: false, message: '主体 ID、作用域 ID 与能力标识均不能为空。' }
  }
  const scopeError = validateScopeIdInput(form.scopeType, scopeId)
  if (scopeError !== null) {
    return { isValid: false, message: scopeError }
  }
  if (!Number.isInteger(priority)) {
    return { isValid: false, message: '策略优先级必须为整数。' }
  }
  return {
    isValid: true,
    payload: {
      subjectType: form.subjectType,
      subjectId,
      scopeType: form.scopeType,
      scopeId,
      capability,
      effect: form.effect,
      priority,
      ...(form.reason.trim().length > 0 ? { reason: form.reason.trim() } : {}),
    },
  }
}

function PolicySubjectScopeFields(props: {
  readonly form: PolicyDraftFormState
  readonly onPatch: (patch: Partial<PolicyDraftFormState>) => void
}): JSX.Element {
  const { form, onPatch } = props
  return (
    <>
      <select
        aria-label="策略主体类型"
        value={form.subjectType}
        onChange={(event) => {
          const nextType = event.target.value as ControlPlanePolicySubjectType
          onPatch({
            subjectType: nextType,
            ...(nextType === 'everyone' ? { subjectId: '*' } : {}),
          })
        }}
        className="px-2 py-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        {SUBJECT_TYPE_OPTIONS.map((type) => (
          <option key={type} value={type}>
            主体: {type}
          </option>
        ))}
      </select>
      <input
        type="text"
        aria-label="策略主体 ID"
        placeholder="主体 ID（如 u_alice / moderator / *）"
        value={form.subjectType === 'everyone' ? '*' : form.subjectId}
        disabled={form.subjectType === 'everyone'}
        onChange={(event) => onPatch({ subjectId: event.target.value })}
        className="px-2 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      />
      <select
        aria-label="策略作用域类型"
        value={form.scopeType}
        onChange={(event) => {
          const nextScope = event.target.value as ControlPlaneRuleScopeType
          onPatch({
            scopeType: nextScope,
            ...(nextScope === 'global' ? { scopeId: '*' } : {}),
          })
        }}
        className="px-2 py-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        {SCOPE_TYPE_OPTIONS.map((scope) => (
          <option key={scope} value={scope}>
            作用域: {scope}
          </option>
        ))}
      </select>
      <input
        type="text"
        aria-label="策略作用域 ID"
        placeholder={resolveScopeIdPlaceholder(form.scopeType)}
        value={form.scopeType === 'global' ? '*' : form.scopeId}
        disabled={form.scopeType === 'global'}
        onChange={(event) => onPatch({ scopeId: event.target.value })}
        className="px-2 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)] disabled:opacity-60"
      />
    </>
  )
}

function PolicyEffectFields(props: {
  readonly form: PolicyDraftFormState
  readonly onPatch: (patch: Partial<PolicyDraftFormState>) => void
}): JSX.Element {
  const { form, onPatch } = props
  return (
    <>
      <input
        type="text"
        aria-label="能力标识"
        placeholder="能力标识（如 agent.tool.shell）"
        value={form.capability}
        onChange={(event) => onPatch({ capability: event.target.value })}
        className="px-2 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      />
      <select
        aria-label="策略效果"
        value={form.effect}
        onChange={(event) => onPatch({ effect: event.target.value as ControlPlanePolicyEffect })}
        className="px-2 py-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        <option value="allow">ALLOW（显式允许）</option>
        <option value="deny">DENY（显式拒绝）</option>
      </select>
      <input
        type="number"
        step={1}
        aria-label="策略优先级"
        placeholder="优先级"
        value={form.priorityText}
        onChange={(event) => onPatch({ priorityText: event.target.value })}
        className="px-2 py-1.5 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      />
      <input
        type="text"
        aria-label="策略说明"
        placeholder="原因 / 审计说明（可选）"
        value={form.reason}
        onChange={(event) => onPatch({ reason: event.target.value })}
        className="px-2 py-1.5 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      />
    </>
  )
}

function PolicyUpsertForm(props: {
  readonly isPending: boolean
  readonly onSubmit: (payload: PermissionsUpsertPolicyInput) => void
}): JSX.Element {
  const [form, setForm] = useState<PolicyDraftFormState>(INITIAL_POLICY_FORM)
  const [validationError, setValidationError] = useState<string | null>(null)

  const patchForm = (patch: Partial<PolicyDraftFormState>): void => {
    setValidationError(null)
    setForm((prev) => ({ ...prev, ...patch }))
  }

  const submitForm = (): void => {
    const validated = validatePolicyDraftForm(form)
    if (!validated.isValid) {
      setValidationError(validated.message)
      return
    }
    props.onSubmit(validated.payload)
    setForm((prev) => ({ ...prev, capability: '', reason: '' }))
  }

  return (
    <div className="p-3 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] space-y-2.5 text-xs">
      <div className="font-medium text-[var(--studio-ink-secondary)]">新增 / 覆写能力策略</div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <PolicySubjectScopeFields form={form} onPatch={patchForm} />
        <PolicyEffectFields form={form} onPatch={patchForm} />
      </div>
      {validationError && (
        <div role="alert" className="text-[var(--studio-danger)]">
          {validationError}
        </div>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          disabled={props.isPending}
          onClick={submitForm}
          className="inline-flex items-center gap-1 px-3 py-1.5 font-medium rounded bg-[var(--studio-accent)] text-white disabled:opacity-50 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          {props.isPending ? '提交中…' : '保存策略'}
        </button>
      </div>
    </div>
  )
}

function PolicyMatrixRows(props: {
  readonly policies: readonly ControlPlanePermissionPolicy[]
  readonly isReadOnly: boolean
  readonly deletingPolicyId: string | null
  readonly onDelete: (policyId: string) => void
}): JSX.Element {
  if (props.policies.length === 0) {
    return (
      <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
        当前过滤条件下无显式权限策略记录。
      </div>
    )
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.policies.map((policy) => {
        const isAllow = policy.effect === 'allow'
        return (
          <div
            key={policy.id}
            data-testid={`policy-row-${policy.id}`}
            className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span
                className={`px-2 py-0.5 rounded border studio-mono font-semibold uppercase text-[10px] ${
                  isAllow
                    ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
                    : 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
                }`}
              >
                {policy.effect}
              </span>
              <span className="studio-mono font-medium">{policy.capability}</span>
              <span className="studio-mono text-[11px] text-[var(--studio-ink-secondary)]">
                {policy.subjectType}:{policy.subjectId}
              </span>
              <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)]">
                @{policy.scopeType}:{policy.scopeId}
              </span>
              <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)]">
                prio:{policy.priority}
              </span>
              {policy.reason.length > 0 && (
                <span className="text-[11px] text-[var(--studio-ink-secondary)] truncate">
                  · {policy.reason}
                </span>
              )}
            </div>
            {!props.isReadOnly && (
              <button
                type="button"
                aria-label={`撤销策略 ${policy.id}`}
                disabled={props.deletingPolicyId === policy.id}
                onClick={() => props.onDelete(policy.id)}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--studio-danger-border)] text-[var(--studio-danger)] hover:bg-[var(--studio-danger-soft)] disabled:opacity-50 cursor-pointer shrink-0"
              >
                <Trash2 className="w-3 h-3" />
                撤销
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

function PoliciesFilterHeader(props: {
  readonly subjectTypeFilter: ControlPlanePolicySubjectType | ''
  readonly capabilityFilter: string
  readonly onSubjectTypeChange: (value: ControlPlanePolicySubjectType | '') => void
  readonly onCapabilityChange: (value: string) => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
        显式 Allow / Deny 能力策略矩阵 (`permission_policies`)
      </h2>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select
          aria-label="按主体类型筛选策略"
          value={props.subjectTypeFilter}
          onChange={(event) =>
            props.onSubjectTypeChange(event.target.value as ControlPlanePolicySubjectType | '')
          }
          className="px-2 py-1 border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]"
        >
          <option value="">全部主体</option>
          {SUBJECT_TYPE_OPTIONS.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <input
          type="text"
          aria-label="按能力筛选策略"
          placeholder="过滤 capability…"
          value={props.capabilityFilter}
          onChange={(event) => props.onCapabilityChange(event.target.value)}
          className="px-2 py-1 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]"
        />
        <button
          type="button"
          onClick={props.onRefresh}
          className="inline-flex items-center gap-1 px-2 py-1 border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          刷新
        </button>
      </div>
    </div>
  )
}

function usePoliciesMatrixData(
  rpcClient: ControlPlaneRpcClient,
  subjectTypeFilter: ControlPlanePolicySubjectType | '',
  capabilityFilter: string,
) {
  const queryClient = useQueryClient()
  const [mutationError, setMutationError] = useState<string | null>(null)
  const trimmedCap = capabilityFilter.trim()

  const policiesQuery = useQuery({
    queryKey: [...STUDIO_QUERY_KEYS.permissionsPolicies, subjectTypeFilter, trimmedCap],
    queryFn: ({ signal }) =>
      rpcClient.call(
        'permissions/listPolicies',
        {
          limit: POLICIES_FETCH_LIMIT,
          ...(subjectTypeFilter !== '' ? { subjectType: subjectTypeFilter } : {}),
          ...(trimmedCap.length > 0 ? { capability: trimmedCap } : {}),
        },
        signal,
      ),
    retry: false,
  })
  const upsertMutation = useMutation({
    mutationFn: (payload: PermissionsUpsertPolicyInput) =>
      rpcClient.call('permissions/upsertPolicy', payload),
    onSuccess: () => {
      setMutationError(null)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsPolicies })
    },
    onError: (error) => {
      setMutationError(error instanceof Error ? error.message : '保存策略失败')
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (policyId: string) => rpcClient.call('permissions/deletePolicy', { policyId }),
    onSuccess: () => {
      setMutationError(null)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsPolicies })
    },
    onError: (error) => {
      setMutationError(error instanceof Error ? error.message : '撤销策略失败')
    },
  })
  return { policiesQuery, upsertMutation, deleteMutation, mutationError }
}

function PoliciesMatrixSection(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const [subjectTypeFilter, setSubjectTypeFilter] = useState<ControlPlanePolicySubjectType | ''>('')
  const [capabilityFilter, setCapabilityFilter] = useState('')
  const [pendingDeletePolicy, setPendingDeletePolicy] =
    useState<ControlPlanePermissionPolicy | null>(null)
  const { policiesQuery, upsertMutation, deleteMutation, mutationError } = usePoliciesMatrixData(
    props.rpcClient,
    subjectTypeFilter,
    capabilityFilter,
  )
  const isServiceOffline = isServiceUnavailableError(policiesQuery.error)
  const policies = policiesQuery.data?.items ?? []

  return (
    <section className="px-6 py-4 space-y-3" data-testid="permissions-policies-section">
      <PoliciesFilterHeader
        subjectTypeFilter={subjectTypeFilter}
        capabilityFilter={capabilityFilter}
        onSubjectTypeChange={setSubjectTypeFilter}
        onCapabilityChange={setCapabilityFilter}
        onRefresh={() => void policiesQuery.refetch()}
      />
      {isServiceOffline ? (
        <div
          role="alert"
          data-testid="permissions-service-offline"
          className="px-4 py-3 rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] text-xs flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            权限策略服务 (`ctx.permissions`) 当前离线或无数据库可用
            (503)，上方稀疏等级表仍可正常编辑。
          </span>
        </div>
      ) : (
        <>
          {mutationError && (
            <div
              role="alert"
              className="px-3 py-2 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
            >
              {mutationError}
            </div>
          )}
          {!props.isReadOnly && (
            <PolicyUpsertForm
              isPending={upsertMutation.isPending}
              onSubmit={(payload) => upsertMutation.mutate(payload)}
            />
          )}
          <div className="border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]">
            <PolicyMatrixRows
              policies={policies}
              isReadOnly={props.isReadOnly}
              deletingPolicyId={
                deleteMutation.isPending ? (deleteMutation.variables ?? null) : null
              }
              onDelete={(policyId) => {
                const target = policies.find((policy) => policy.id === policyId) ?? null
                setPendingDeletePolicy(target)
              }}
            />
          </div>
          <ConfirmDialog
            isOpen={pendingDeletePolicy !== null}
            title="确认撤销能力权限策略"
            description={
              pendingDeletePolicy !== null
                ? `确定要撤销对 ${pendingDeletePolicy.subjectType}:${pendingDeletePolicy.subjectId} 的「${pendingDeletePolicy.capability}」(${pendingDeletePolicy.effect.toUpperCase()}) 策略吗？`
                : ''
            }
            confirmLabel="确认撤销"
            tone="danger"
            isPending={deleteMutation.isPending}
            onCancel={() => setPendingDeletePolicy(null)}
            onConfirm={() => {
              if (pendingDeletePolicy !== null) {
                const id = pendingDeletePolicy.id
                setPendingDeletePolicy(null)
                deleteMutation.mutate(id)
              }
            }}
          />
        </>
      )}
    </section>
  )
}

/**
 * Permission Matrix management page exposing editable sparse `runtime.permissionLevels`
 * and dynamic explicit `allow` / `deny` capability policies via `permissions/*` RPCs.
 *
 * @param props - Typed RPC client and RBAC read-only observer flag.
 * @returns Borderless Studio permissions workspace.
 */
export function PermissionsPage(props: PermissionsPageProps): JSX.Element {
  const isReadOnly = props.isReadOnly ?? false
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {isReadOnly && (
        <div className="px-6 py-2 text-xs bg-[var(--studio-info-soft)] text-[var(--studio-info)]">
          当前为只读观察者模式 (`observer`)，仅允许查看权限等级与策略矩阵。
        </div>
      )}
      <SparseLevelsSection rpcClient={props.rpcClient} isReadOnly={isReadOnly} />
      <PoliciesMatrixSection rpcClient={props.rpcClient} isReadOnly={isReadOnly} />
    </div>
  )
}
