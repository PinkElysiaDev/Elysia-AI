import type {
  ControlPlanePermissionPolicy,
  ControlPlanePolicyEffect,
  ControlPlanePolicySubjectType,
  ControlPlaneRuleScopeType,
  PermissionsUpsertPolicyInput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Pencil, Plus, RefreshCw, Save, Trash2, X } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog.tsx'
import {
  LunarDiamondDot,
  StudioButton,
  StudioInput,
  StudioSectionCard,
  StudioSelect,
  useStudioToast,
} from '../../components/ui/index.ts'
import {
  buildLabeledOptions,
  extractErrorMessage,
  RULE_SCOPE_LABELS,
  RULE_SCOPE_OPTIONS,
  STUDIO_TONE_CLASSES,
} from '../../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import { resolveScopeIdPlaceholder, validateScopeIdInput } from '../../lib/scope-id.ts'

const POLICIES_FETCH_LIMIT = 100
const DEFAULT_POLICY_PRIORITY = 0
const POLICY_PRIORITY_STEP = 1
const WILDCARD_ID = '*'
const POLICY_EFFECT_DOT_SIZE_PX = 5
const UPSERT_FORM_PANEL_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/45 p-4 space-y-2.5 text-xs'
const EFFECT_BADGE_BASE_CLASS =
  'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--studio-radius-xs)] border font-medium text-[11px]'
const OFFLINE_ALERT_CLASS = `px-4 py-3 rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.warn} text-xs flex items-center gap-2`
const MUTATION_ERROR_ALERT_CLASS = `px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`

const SUBJECT_LABEL_BY_TYPE: Readonly<Record<ControlPlanePolicySubjectType, string>> = {
  user: '用户',
  level: '权限等级',
  role: '角色',
  everyone: '所有人',
}

const SUBJECT_TYPE_OPTIONS = buildLabeledOptions(SUBJECT_LABEL_BY_TYPE)

const EFFECT_LABEL_BY_VALUE: Readonly<Record<ControlPlanePolicyEffect, string>> = {
  allow: '允许',
  deny: '拒绝',
}

const EFFECT_OPTIONS = buildLabeledOptions(EFFECT_LABEL_BY_VALUE)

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
  scopeId: WILDCARD_ID,
  capability: '',
  effect: 'allow',
  priorityText: String(DEFAULT_POLICY_PRIORITY),
  reason: '',
}

function toPolicyDraftForm(policy: ControlPlanePermissionPolicy): PolicyDraftFormState {
  return {
    subjectType: policy.subjectType,
    subjectId: policy.subjectId,
    scopeType: policy.scopeType,
    scopeId: policy.scopeId,
    capability: policy.capability,
    effect: policy.effect,
    priorityText: String(policy.priority),
    reason: policy.reason,
  }
}

function validatePolicyDraftForm(
  form: PolicyDraftFormState,
):
  | { readonly isValid: true; readonly payload: PermissionsUpsertPolicyInput }
  | { readonly isValid: false; readonly message: string } {
  const subjectId = form.subjectType === 'everyone' ? WILDCARD_ID : form.subjectId.trim()
  const scopeId = form.scopeType === 'global' ? WILDCARD_ID : form.scopeId.trim()
  const capability = form.capability.trim()
  const priority = Number(form.priorityText.trim() || String(DEFAULT_POLICY_PRIORITY))
  if (subjectId.length === 0 || scopeId.length === 0 || capability.length === 0) {
    return { isValid: false, message: '对象标识、作用域标识与能力标识均不能为空。' }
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

function renderSelectOptions(
  options: readonly { readonly value: string; readonly label: string }[],
): readonly JSX.Element[] {
  return options.map((option) => (
    <option key={option.value} value={option.value}>
      {option.label}
    </option>
  ))
}

function formatDeletePolicyDescription(policy: ControlPlanePermissionPolicy | null): string {
  if (policy === null) return ''
  return `确定要撤销对 ${SUBJECT_LABEL_BY_TYPE[policy.subjectType]}「${policy.subjectId}」的「${policy.capability}」策略吗？`
}

function PolicySubjectScopeFields(props: {
  readonly form: PolicyDraftFormState
  readonly isEditing: boolean
  readonly onPatch: (patch: Partial<PolicyDraftFormState>) => void
}): JSX.Element {
  const { form, isEditing, onPatch } = props
  return (
    <>
      <StudioSelect
        size="sm"
        aria-label="策略主体类型"
        disabled={isEditing}
        value={form.subjectType}
        onChange={(event) => {
          const nextType = event.target.value as ControlPlanePolicySubjectType
          onPatch({
            subjectType: nextType,
            ...(nextType === 'everyone' ? { subjectId: WILDCARD_ID } : {}),
          })
        }}
      >
        {renderSelectOptions(SUBJECT_TYPE_OPTIONS)}
      </StudioSelect>
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label="策略主体 ID"
        placeholder="对象标识（如 u_alice / moderator / *）"
        value={form.subjectType === 'everyone' ? WILDCARD_ID : form.subjectId}
        disabled={isEditing || form.subjectType === 'everyone'}
        onChange={(event) => onPatch({ subjectId: event.target.value })}
      />
      <StudioSelect
        size="sm"
        aria-label="策略作用域类型"
        disabled={isEditing}
        value={form.scopeType}
        onChange={(event) => {
          const nextScope = event.target.value as ControlPlaneRuleScopeType
          onPatch({
            scopeType: nextScope,
            ...(nextScope === 'global' ? { scopeId: WILDCARD_ID } : {}),
          })
        }}
      >
        {renderSelectOptions(RULE_SCOPE_OPTIONS)}
      </StudioSelect>
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label="策略作用域 ID"
        placeholder={resolveScopeIdPlaceholder(form.scopeType)}
        value={form.scopeType === 'global' ? WILDCARD_ID : form.scopeId}
        disabled={isEditing || form.scopeType === 'global'}
        onChange={(event) => onPatch({ scopeId: event.target.value })}
      />
    </>
  )
}

function PolicyEffectFields(props: {
  readonly form: PolicyDraftFormState
  readonly isEditing: boolean
  readonly onPatch: (patch: Partial<PolicyDraftFormState>) => void
}): JSX.Element {
  const { form, isEditing, onPatch } = props
  return (
    <>
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label="能力标识"
        placeholder="能力标识（如 agent.tool.shell）"
        disabled={isEditing}
        value={form.capability}
        onChange={(event) => onPatch({ capability: event.target.value })}
      />
      <StudioSelect
        size="sm"
        aria-label="策略效果"
        value={form.effect}
        onChange={(event) => onPatch({ effect: event.target.value as ControlPlanePolicyEffect })}
      >
        {renderSelectOptions(EFFECT_OPTIONS)}
      </StudioSelect>
      <StudioInput
        type="number"
        size="sm"
        isMono
        step={POLICY_PRIORITY_STEP}
        aria-label="策略优先级"
        placeholder="优先级"
        value={form.priorityText}
        onChange={(event) => onPatch({ priorityText: event.target.value })}
      />
      <StudioInput
        type="text"
        size="sm"
        aria-label="策略说明"
        placeholder="备注说明（可选）"
        value={form.reason}
        onChange={(event) => onPatch({ reason: event.target.value })}
      />
    </>
  )
}

function PolicyUpsertForm(props: {
  readonly editingPolicy: ControlPlanePermissionPolicy | null
  readonly isPending: boolean
  readonly onCancelEdit: () => void
  readonly onSubmit: (payload: PermissionsUpsertPolicyInput) => Promise<void>
}): JSX.Element {
  const [form, setForm] = useState<PolicyDraftFormState>(INITIAL_POLICY_FORM)
  const [validationError, setValidationError] = useState<string | null>(null)
  const isEditing = props.editingPolicy !== null

  useEffect(() => {
    setValidationError(null)
    setForm(
      props.editingPolicy !== null ? toPolicyDraftForm(props.editingPolicy) : INITIAL_POLICY_FORM,
    )
  }, [props.editingPolicy])

  const patchForm = (patch: Partial<PolicyDraftFormState>): void => {
    setValidationError(null)
    setForm((previousForm) => ({ ...previousForm, ...patch }))
  }

  const handleSubmit = async (): Promise<void> => {
    const validated = validatePolicyDraftForm(form)
    if (!validated.isValid) {
      setValidationError(validated.message)
      return
    }
    try {
      await props.onSubmit(validated.payload)
      setForm((previousForm) =>
        isEditing ? INITIAL_POLICY_FORM : { ...previousForm, capability: '', reason: '' },
      )
      if (isEditing) props.onCancelEdit()
    } catch {
      // Mutation error is surfaced via alert; keep the draft form intact so the operator can fix and retry.
    }
  }

  return (
    <div className={UPSERT_FORM_PANEL_CLASS}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--studio-ink-secondary)]">
          {isEditing ? `编辑能力策略 · ${props.editingPolicy.capability}` : '新增 / 更新能力策略'}
        </span>
        {isEditing && (
          <StudioButton variant="ghost" size="xs" icon={X} onClick={props.onCancelEdit}>
            取消编辑
          </StudioButton>
        )}
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <PolicySubjectScopeFields form={form} isEditing={isEditing} onPatch={patchForm} />
        <PolicyEffectFields form={form} isEditing={isEditing} onPatch={patchForm} />
      </div>
      {validationError && (
        <div role="alert" className="text-[var(--studio-danger)]">
          {validationError}
        </div>
      )}
      <div className="flex justify-end">
        <StudioButton
          variant="primary"
          size="sm"
          icon={isEditing ? Save : Plus}
          isLoading={props.isPending}
          onClick={() => void handleSubmit()}
        >
          {props.isPending ? '提交中…' : '保存策略'}
        </StudioButton>
      </div>
    </div>
  )
}

function PolicyMatrixRow(props: {
  readonly policy: ControlPlanePermissionPolicy
  readonly isReadOnly: boolean
  readonly isEditing: boolean
  readonly isDeleting: boolean
  readonly onEdit: (policy: ControlPlanePermissionPolicy) => void
  readonly onDelete: (policy: ControlPlanePermissionPolicy) => void
}): JSX.Element {
  const { policy } = props
  const isAllow = policy.effect === 'allow'

  return (
    <div
      data-testid={`policy-row-${policy.id}`}
      className={`px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs ${
        props.isEditing ? 'bg-[var(--studio-accent-soft)]' : ''
      }`}
    >
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span
          className={`${EFFECT_BADGE_BASE_CLASS} ${
            isAllow ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.danger
          }`}
        >
          <LunarDiamondDot tone={isAllow ? 'ok' : 'danger'} sizePx={POLICY_EFFECT_DOT_SIZE_PX} />
          {EFFECT_LABEL_BY_VALUE[policy.effect]}
        </span>
        <span className="studio-mono font-medium">{policy.capability}</span>
        <span className="text-[11px] text-[var(--studio-ink-secondary)]">
          {SUBJECT_LABEL_BY_TYPE[policy.subjectType]} ·{' '}
          <span className="studio-mono">{policy.subjectId}</span>
        </span>
        <span className="text-[11px] text-[var(--studio-ink-muted)]">
          {RULE_SCOPE_LABELS[policy.scopeType]}
          {policy.scopeId !== WILDCARD_ID ? ` · ${policy.scopeId}` : ''}
        </span>
        <span className="text-[11px] text-[var(--studio-ink-muted)]">优先级 {policy.priority}</span>
        {policy.reason.length > 0 && (
          <span className="text-[11px] text-[var(--studio-ink-muted)] truncate">
            {policy.reason}
          </span>
        )}
      </div>
      {!props.isReadOnly && (
        <div className="flex items-center gap-1 shrink-0">
          <StudioButton
            variant="ghost"
            size="xs"
            icon={Pencil}
            aria-label={`编辑策略 ${policy.id}`}
            onClick={() => props.onEdit(policy)}
          >
            编辑
          </StudioButton>
          <StudioButton
            variant="danger-ghost"
            size="xs"
            icon={Trash2}
            aria-label={`撤销策略 ${policy.id}`}
            disabled={props.isDeleting}
            onClick={() => props.onDelete(policy)}
          >
            撤销
          </StudioButton>
        </div>
      )}
    </div>
  )
}

function PolicyMatrixRows(props: {
  readonly policies: readonly ControlPlanePermissionPolicy[]
  readonly isReadOnly: boolean
  readonly editingPolicyId: string | null
  readonly deletingPolicyId: string | null
  readonly onEdit: (policy: ControlPlanePermissionPolicy) => void
  readonly onDelete: (policy: ControlPlanePermissionPolicy) => void
}): JSX.Element {
  if (props.policies.length === 0) {
    return (
      <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
        当前筛选条件下暂无权限策略。
      </div>
    )
  }
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.policies.map((policy) => (
        <PolicyMatrixRow
          key={policy.id}
          policy={policy}
          isReadOnly={props.isReadOnly}
          isEditing={policy.id === props.editingPolicyId}
          isDeleting={policy.id === props.deletingPolicyId}
          onEdit={props.onEdit}
          onDelete={props.onDelete}
        />
      ))}
    </div>
  )
}

function PoliciesFilterControls(props: {
  readonly subjectTypeFilter: ControlPlanePolicySubjectType | ''
  readonly capabilityFilter: string
  readonly onSubjectTypeChange: (value: ControlPlanePolicySubjectType | '') => void
  readonly onCapabilityChange: (value: string) => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <StudioSelect
        aria-label="按主体类型筛选策略"
        size="sm"
        value={props.subjectTypeFilter}
        onChange={(event) =>
          props.onSubjectTypeChange(event.target.value as ControlPlanePolicySubjectType | '')
        }
        wrapperClassName="w-auto min-w-[132px]"
      >
        <option value="">全部对象类型</option>
        {renderSelectOptions(SUBJECT_TYPE_OPTIONS)}
      </StudioSelect>
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label="按能力筛选策略"
        placeholder="按能力名称筛选…"
        value={props.capabilityFilter}
        onChange={(event) => props.onCapabilityChange(event.target.value)}
        className="w-44"
      />
      <StudioButton variant="secondary" size="sm" icon={RefreshCw} onClick={props.onRefresh}>
        刷新
      </StudioButton>
    </div>
  )
}

function usePoliciesMatrixData(
  rpcClient: ControlPlaneRpcClient,
  subjectTypeFilter: ControlPlanePolicySubjectType | '',
  capabilityFilter: string,
) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()
  const [mutationError, setMutationError] = useState<string | null>(null)
  const trimmedCapability = capabilityFilter.trim()

  const handleMutationSuccess = (message: string): void => {
    setMutationError(null)
    toast({ tone: 'success', message })
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsPolicies })
  }

  const policiesQuery = useQuery({
    queryKey: [...STUDIO_QUERY_KEYS.permissionsPolicies, subjectTypeFilter, trimmedCapability],
    queryFn: ({ signal }) =>
      rpcClient.call(
        'permissions/listPolicies',
        {
          limit: POLICIES_FETCH_LIMIT,
          ...(subjectTypeFilter !== '' ? { subjectType: subjectTypeFilter } : {}),
          ...(trimmedCapability.length > 0 ? { capability: trimmedCapability } : {}),
        },
        signal,
      ),
    retry: false,
  })
  const upsertMutation = useMutation({
    mutationFn: (payload: PermissionsUpsertPolicyInput) =>
      rpcClient.call('permissions/upsertPolicy', payload),
    onSuccess: (result) => handleMutationSuccess(`已保存策略：${result.policy.capability}`),
    onError: (error) => {
      setMutationError(extractErrorMessage(error, '保存策略失败'))
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (policyId: string) => rpcClient.call('permissions/deletePolicy', { policyId }),
    onSuccess: () => handleMutationSuccess('已撤销权限策略'),
    onError: (error) => {
      setMutationError(extractErrorMessage(error, '撤销策略失败'))
    },
  })
  return { policiesQuery, upsertMutation, deleteMutation, mutationError }
}

/** Fine-grained allow/deny capability policy matrix section inside `PermissionsPage`. */
export function PoliciesMatrixSection(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const [subjectTypeFilter, setSubjectTypeFilter] = useState<ControlPlanePolicySubjectType | ''>('')
  const [capabilityFilter, setCapabilityFilter] = useState('')
  const [editingPolicy, setEditingPolicy] = useState<ControlPlanePermissionPolicy | null>(null)
  const [pendingDeletePolicy, setPendingDeletePolicy] =
    useState<ControlPlanePermissionPolicy | null>(null)
  const { policiesQuery, upsertMutation, deleteMutation, mutationError } = usePoliciesMatrixData(
    props.rpcClient,
    subjectTypeFilter,
    capabilityFilter,
  )
  const isServiceOffline = isServiceUnavailableError(policiesQuery.error)
  const policies = policiesQuery.data?.items ?? []

  const handleConfirmDeletePolicy = (): void => {
    if (pendingDeletePolicy === null) return
    const targetId = pendingDeletePolicy.id
    if (editingPolicy?.id === targetId) setEditingPolicy(null)
    setPendingDeletePolicy(null)
    deleteMutation.mutate(targetId)
  }

  return (
    <StudioSectionCard
      testId="permissions-policies-section"
      title={<span className="studio-display-title text-[15px]">细粒度能力策略</span>}
      actions={
        <PoliciesFilterControls
          subjectTypeFilter={subjectTypeFilter}
          capabilityFilter={capabilityFilter}
          onSubjectTypeChange={setSubjectTypeFilter}
          onCapabilityChange={setCapabilityFilter}
          onRefresh={() => void policiesQuery.refetch()}
        />
      }
      bodyClassName="p-5 space-y-4"
    >
      {isServiceOffline ? (
        <div role="alert" data-testid="permissions-service-offline" className={OFFLINE_ALERT_CLASS}>
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>权限策略服务暂不可用，上方权限等级表仍可正常编辑。</span>
        </div>
      ) : (
        <>
          {mutationError && (
            <div role="alert" className={MUTATION_ERROR_ALERT_CLASS}>
              {mutationError}
            </div>
          )}
          {!props.isReadOnly && (
            <PolicyUpsertForm
              editingPolicy={editingPolicy}
              isPending={upsertMutation.isPending}
              onCancelEdit={() => setEditingPolicy(null)}
              onSubmit={async (payload) => {
                await upsertMutation.mutateAsync(payload)
              }}
            />
          )}
          <div className="rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] overflow-hidden">
            <PolicyMatrixRows
              policies={policies}
              isReadOnly={props.isReadOnly}
              editingPolicyId={editingPolicy?.id ?? null}
              deletingPolicyId={
                deleteMutation.isPending ? (deleteMutation.variables ?? null) : null
              }
              onEdit={setEditingPolicy}
              onDelete={setPendingDeletePolicy}
            />
          </div>
          <ConfirmDialog
            isOpen={pendingDeletePolicy !== null}
            title="确认撤销权限策略"
            description={formatDeletePolicyDescription(pendingDeletePolicy)}
            confirmLabel="确认撤销"
            tone="danger"
            isPending={deleteMutation.isPending}
            onCancel={() => setPendingDeletePolicy(null)}
            onConfirm={handleConfirmDeletePolicy}
          />
        </>
      )}
    </StudioSectionCard>
  )
}
