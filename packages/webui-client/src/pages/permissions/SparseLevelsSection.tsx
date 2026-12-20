import type {
  ControlPlanePermissionLevel,
  ControlPlanePermissionTierAlias,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Save, ShieldCheck, Trash2 } from 'lucide-react'
import { type JSX, useEffect, useRef, useState } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog.tsx'
import { StudioButton, useStudioToast } from '../../components/ui/index.ts'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  isConfigConflictError,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import { useStudioStore } from '../../lib/store.ts'

const DEFAULT_NEW_LEVEL_RANK_STEP = 10
const MIN_LEVEL_RANK = 0
const DEFAULT_LEVELS_SAVE_SUMMARY = 'WebUI Studio 更新权限等级表'

const TIER_ALIAS_OPTIONS: readonly {
  readonly value: ControlPlanePermissionTierAlias
  readonly label: string
}[] = [
  { value: 'guest', label: '访客' },
  { value: 'member', label: '成员' },
  { value: 'moderator', label: '协管员' },
  { value: 'admin', label: '管理员' },
  { value: 'owner', label: '拥有者' },
]

interface DraftLevelRow {
  readonly rowKey: string
  readonly id: string
  readonly label: string
  readonly rankText: string
  readonly tierAlias: ControlPlanePermissionTierAlias | ''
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
      return { isValid: false, message: '所有等级条目的标识与显示名称均不能为空。' }
    }
    if (seenIds.has(id)) {
      return { isValid: false, message: `存在重复的权限等级标识：「${id}」。` }
    }
    if (row.rankText.trim().length === 0 || !Number.isInteger(rank) || rank < MIN_LEVEL_RANK) {
      return { isValid: false, message: `等级「${id}」的权重必须为非负整数。` }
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

function formatSaveLevelsError(error: unknown): string {
  if (isConfigConflictError(error)) {
    return `配置已被其他人修改，请刷新后重试：${error.message}`
  }
  return extractErrorMessage(error, '保存权限等级表失败')
}

function LevelRowEditor(props: {
  readonly row: DraftLevelRow
  readonly isReadOnly: boolean
  readonly onChange: (patch: Partial<DraftLevelRow>) => void
  readonly onRemove: () => void
}): JSX.Element {
  const { row } = props
  return (
    <div className="px-4 py-2.5 grid grid-cols-1 md:grid-cols-[1fr_1fr_110px_140px_auto] gap-2 items-center text-xs">
      <input
        type="text"
        aria-label="权限等级 ID"
        disabled={props.isReadOnly}
        value={row.id}
        onChange={(event) => props.onChange({ id: event.target.value })}
        className="studio-input studio-mono"
      />
      <input
        type="text"
        aria-label="权限等级名称"
        disabled={props.isReadOnly}
        value={row.label}
        onChange={(event) => props.onChange({ label: event.target.value })}
        className="studio-input"
      />
      <input
        type="number"
        min={MIN_LEVEL_RANK}
        step={1}
        aria-label="权限等级 Rank"
        disabled={props.isReadOnly}
        value={row.rankText}
        onChange={(event) => props.onChange({ rankText: event.target.value })}
        className="studio-input studio-mono"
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
        className="studio-input"
      >
        <option value="">无关联角色</option>
        {TIER_ALIAS_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {!props.isReadOnly && (
        <StudioButton
          variant="danger-ghost"
          size="xs"
          isIconOnly
          icon={Trash2}
          aria-label={`删除等级 ${row.id}`}
          onClick={props.onRemove}
        />
      )}
    </div>
  )
}

function useSparseLevelsController(rpcClient: ControlPlaneRpcClient) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()
  const seedRef = useRef(1)
  const [rows, setRows] = useState<readonly DraftLevelRow[]>([])
  const [isDirty, setIsDirty] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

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
      setErrorMessage(null)
      seedRef.current += 1
      setRows(toDraftLevelRows(result.levels, seedRef.current))
      queryClient.setQueryData(STUDIO_QUERY_KEYS.permissionsLevels, {
        rev: result.rev,
        levels: result.levels,
      })
      toast({
        tone: 'success',
        message: `已保存权限等级表（共 ${String(result.levels.length)} 项）`,
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsLevels })
    },
    onError: (error) => {
      setErrorMessage(formatSaveLevelsError(error))
      if (isConfigConflictError(error)) {
        setIsDirty(false)
        void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsLevels })
      }
    },
  })

  const mutateRows = (updater: (prev: readonly DraftLevelRow[]) => readonly DraftLevelRow[]) => {
    setIsDirty(true)
    setErrorMessage(null)
    setRows(updater)
  }

  return {
    rows,
    errorMessage,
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
        setErrorMessage(validated.message)
        return
      }
      saveMutation.mutate(validated.levels)
    },
  }
}

function SparseLevelsHeader(props: {
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onAddRow: () => void
  readonly onSave: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="space-y-0.5">
        <h2 className="studio-title text-sm flex items-center gap-1.5">
          <ShieldCheck className="w-4 h-4 text-[var(--studio-accent)]" />
          权限等级定义
        </h2>
        <p className="text-xs text-[var(--studio-ink-muted)]">
          配置用户可被授予的基础权限阶梯，权重越大权限越高。
        </p>
      </div>
      {!props.isReadOnly && (
        <div className="flex items-center gap-2">
          <StudioButton variant="secondary" size="xs" icon={Plus} onClick={props.onAddRow}>
            添加等级
          </StudioButton>
          <StudioButton
            variant="primary"
            size="xs"
            icon={Save}
            isLoading={props.isSaving}
            onClick={props.onSave}
          >
            {props.isSaving ? '保存中…' : '保存等级表'}
          </StudioButton>
        </div>
      )}
    </div>
  )
}

/** Editable permission level ladder section inside `PermissionsPage`. */
export function SparseLevelsSection(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const controller = useSparseLevelsController(props.rpcClient)
  const [pendingRemoveRow, setPendingRemoveRow] = useState<DraftLevelRow | null>(null)
  return (
    <section className="px-6 py-5 space-y-3" data-testid="permissions-levels-section">
      <SparseLevelsHeader
        isReadOnly={props.isReadOnly}
        isSaving={controller.isSaving}
        onAddRow={controller.addRow}
        onSave={controller.submitLevels}
      />
      {controller.errorMessage && (
        <div
          role="alert"
          className={`px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
        >
          {controller.errorMessage}
        </div>
      )}
      <div className="studio-crystal divide-y divide-[var(--studio-hairline)] overflow-hidden">
        <div className="px-4 py-2 grid grid-cols-1 md:grid-cols-[1fr_1fr_110px_140px_auto] gap-2 studio-overline">
          <span>等级标识</span>
          <span>显示名称</span>
          <span>权重</span>
          <span>系统角色</span>
          <span className="sr-only">操作</span>
        </div>
        {controller.rows.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-[var(--studio-ink-muted)]">
            {controller.isLoading ? '正在加载权限等级…' : '暂无权限等级条目。'}
          </div>
        ) : (
          controller.rows.map((row) => (
            <LevelRowEditor
              key={row.rowKey}
              row={row}
              isReadOnly={props.isReadOnly}
              onChange={(patch) => controller.updateRow(row.rowKey, patch)}
              onRemove={() => setPendingRemoveRow(row)}
            />
          ))
        )}
      </div>
      <ConfirmDialog
        isOpen={pendingRemoveRow !== null}
        title="确认删除权限等级"
        description={
          pendingRemoveRow !== null
            ? `确定要从列表中移除权限等级「${pendingRemoveRow.label || pendingRemoveRow.id || '未命名'}」吗？点击「保存等级表」后生效。`
            : ''
        }
        confirmLabel="确认移除"
        tone="danger"
        onCancel={() => setPendingRemoveRow(null)}
        onConfirm={() => {
          if (pendingRemoveRow !== null) {
            controller.removeRow(pendingRemoveRow.rowKey)
            setPendingRemoveRow(null)
          }
        }}
      />
    </section>
  )
}
