import type {
  ControlPlanePermissionLevel,
  ControlPlanePermissionTierAlias,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Save, Trash2 } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog.tsx'
import {
  StudioButton,
  StudioInput,
  StudioSectionCard,
  StudioSelect,
  useStudioToast,
} from '../../components/ui/index.ts'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  isConfigConflictError,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import type { UnsavedDraftChangeItem } from '../../lib/store.ts'
import { scrollAndPulseElement, useUnsavedDraftRegistration } from '../../lib/unsaved-draft-diff.ts'

const DEFAULT_NEW_LEVEL_RANK_STEP = 10
const LEVELS_DRAFT_SOURCE_ID = 'permissions-levels'
const LEVELS_DRAFT_LABEL = '权限等级表'
const LEVELS_SECTION_SELECTOR = '[data-testid="permissions-levels-section"]'
const PENDING_REMOVE_SUMMARY = '待移除'
const UNNAMED_LEVEL_LABEL = '未命名'
const MIN_LEVEL_RANK = 0
const RANK_INPUT_STEP = 1
const INITIAL_ROW_SEED = 1
const DEFAULT_LEVELS_SAVE_SUMMARY = 'WebUI Studio 更新权限等级表'
const LEVEL_GRID_COLUMNS_CLASS = 'grid grid-cols-1 md:grid-cols-[1fr_1fr_110px_140px_auto] gap-2'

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
    // Coerce RPC boundary fields so sparse/legacy level payloads never crash string normalization.
    id: level.id ?? '',
    label: level.label ?? '',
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
    const trimmedRankText = row.rankText.trim()
    const rank = Number(trimmedRankText)
    if (id.length === 0 || label.length === 0) {
      return { isValid: false, message: '所有等级条目的标识与显示名称均不能为空。' }
    }
    if (seenIds.has(id)) {
      return { isValid: false, message: `存在重复的权限等级标识：「${id}」。` }
    }
    if (trimmedRankText.length === 0 || !Number.isInteger(rank) || rank < MIN_LEVEL_RANK) {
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
  }, MIN_LEVEL_RANK)
  const nextRank = maxRank + DEFAULT_NEW_LEVEL_RANK_STEP
  return {
    rowKey: `lvl-new-${String(keySeed)}`,
    id: `level_${String(nextRank)}`,
    label: `自定义等级 ${String(nextRank)}`,
    rankText: String(nextRank),
    tierAlias: '',
  }
}

interface NormalizedLevelRow {
  readonly id: string
  readonly label: string
  readonly rank: number | string
  readonly tierAlias: ControlPlanePermissionTierAlias | ''
}

function normalizeLevelRowForCompare(row: DraftLevelRow): NormalizedLevelRow {
  const trimmedRank = row.rankText.trim()
  const parsedRank = trimmedRank.length > 0 ? Number(trimmedRank) : Number.NaN
  return {
    id: row.id.trim(),
    label: row.label.trim(),
    rank: Number.isFinite(parsedRank) ? parsedRank : trimmedRank,
    tierAlias: row.tierAlias,
  }
}

function formatLevelRowDisplayName(row: DraftLevelRow): string {
  return row.label || row.id || UNNAMED_LEVEL_LABEL
}

function areNormalizedLevelRowsEqual(leftRow: DraftLevelRow, rightRow: DraftLevelRow): boolean {
  const left = normalizeLevelRowForCompare(leftRow)
  const right = normalizeLevelRowForCompare(rightRow)
  return (
    left.id === right.id &&
    left.label === right.label &&
    left.rank === right.rank &&
    left.tierAlias === right.tierAlias
  )
}

function areNormalizedLevelListsEqual(
  baselineRows: readonly DraftLevelRow[],
  currentRows: readonly DraftLevelRow[],
): boolean {
  if (baselineRows.length !== currentRows.length) return false
  return baselineRows.every((baselineRow, index) => {
    const currentRow = currentRows[index]
    return currentRow !== undefined && areNormalizedLevelRowsEqual(baselineRow, currentRow)
  })
}

function LevelRowEditor(props: {
  readonly row: DraftLevelRow
  readonly isReadOnly: boolean
  readonly onChange: (patch: Partial<DraftLevelRow>) => void
  readonly onRemove: () => void
}): JSX.Element {
  const { row } = props
  return (
    <div className={`px-4 py-2.5 ${LEVEL_GRID_COLUMNS_CLASS} items-center text-xs`}>
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label="权限等级 ID"
        disabled={props.isReadOnly}
        value={row.id}
        onChange={(event) => props.onChange({ id: event.target.value })}
      />
      <StudioInput
        type="text"
        size="sm"
        aria-label="权限等级名称"
        disabled={props.isReadOnly}
        value={row.label}
        onChange={(event) => props.onChange({ label: event.target.value })}
      />
      <StudioInput
        type="number"
        size="sm"
        isMono
        min={MIN_LEVEL_RANK}
        step={RANK_INPUT_STEP}
        aria-label="权限等级 Rank"
        disabled={props.isReadOnly}
        value={row.rankText}
        onChange={(event) => props.onChange({ rankText: event.target.value })}
      />
      <StudioSelect
        size="sm"
        aria-label="权限语义别名"
        disabled={props.isReadOnly}
        value={row.tierAlias}
        onChange={(event) =>
          props.onChange({
            tierAlias: event.target.value as ControlPlanePermissionTierAlias | '',
          })
        }
      >
        <option value="">无关联角色</option>
        {TIER_ALIAS_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </StudioSelect>
      {!props.isReadOnly && (
        <StudioButton
          variant="danger-ghost"
          size="sm"
          isIconOnly
          icon={Trash2}
          aria-label={`删除等级 ${row.id}`}
          onClick={props.onRemove}
        />
      )}
    </div>
  )
}

function computeSparseLevelDraftChanges(
  isDirty: boolean,
  baselineRows: readonly DraftLevelRow[],
  rows: readonly DraftLevelRow[],
  onLocate: () => void,
): readonly UnsavedDraftChangeItem[] {
  if (!isDirty) return []
  const items: UnsavedDraftChangeItem[] = []
  const baselineByKey = new Map(baselineRows.map((row) => [row.rowKey, row]))
  const currentByKey = new Map(rows.map((row) => [row.rowKey, row]))

  for (const row of rows) {
    const baselineRow = baselineByKey.get(row.rowKey)
    if (!baselineRow) {
      items.push({
        id: `level-add-${row.rowKey}`,
        label: `新增等级 · ${formatLevelRowDisplayName(row)}`,
        sectionTitle: LEVELS_DRAFT_LABEL,
        summary: `权重 ${row.rankText}`,
        onLocate,
      })
    } else if (!areNormalizedLevelRowsEqual(baselineRow, row)) {
      items.push({
        id: `level-mod-${row.rowKey}`,
        label: `修改等级 · ${formatLevelRowDisplayName(row)}`,
        sectionTitle: LEVELS_DRAFT_LABEL,
        summary: `${baselineRow.id} / ${baselineRow.label} → ${row.id} / ${row.label}`,
        onLocate,
      })
    }
  }
  for (const baselineRow of baselineRows) {
    if (!currentByKey.has(baselineRow.rowKey)) {
      items.push({
        id: `level-del-${baselineRow.rowKey}`,
        label: `移除等级 · ${formatLevelRowDisplayName(baselineRow)}`,
        sectionTitle: LEVELS_DRAFT_LABEL,
        summary: PENDING_REMOVE_SUMMARY,
        onLocate,
      })
    }
  }
  return items
}

function useSparseLevelsController(rpcClient: ControlPlaneRpcClient) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()
  const seedRef = useRef(INITIAL_ROW_SEED)
  const shouldForceSyncRef = useRef(false)
  const [rows, setRows] = useState<readonly DraftLevelRow[]>([])
  const [baselineRows, setBaselineRows] = useState<readonly DraftLevelRow[]>([])
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  // Compare normalized row payloads (ignoring synthetic rowKey) so reverting edits clears dirty state.
  const isDirty = useMemo(
    () => !areNormalizedLevelListsEqual(baselineRows, rows),
    [baselineRows, rows],
  )

  const levelsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.permissionsLevels,
    queryFn: ({ signal }) => rpcClient.call('permissions/getLevels', {}, signal),
  })

  useEffect(() => {
    if (!levelsQuery.data || (isDirty && !shouldForceSyncRef.current)) return
    shouldForceSyncRef.current = false
    seedRef.current += 1
    const hydrated = toDraftLevelRows(levelsQuery.data.levels, seedRef.current)
    setRows(hydrated)
    setBaselineRows(hydrated)
  }, [levelsQuery.data, isDirty])

  const locateLevelsSection = useCallback(() => {
    scrollAndPulseElement(LEVELS_SECTION_SELECTOR, { shouldFocus: false })
  }, [])

  const unsavedLevelChanges = useMemo(
    () => computeSparseLevelDraftChanges(isDirty, baselineRows, rows, locateLevelsSection),
    [baselineRows, isDirty, locateLevelsSection, rows],
  )

  useUnsavedDraftRegistration({
    sourceId: LEVELS_DRAFT_SOURCE_ID,
    label: LEVELS_DRAFT_LABEL,
    isDirty,
    changes: unsavedLevelChanges,
  })

  const saveMutation = useMutation({
    mutationFn: (levels: readonly ControlPlanePermissionLevel[]) =>
      rpcClient.call('permissions/saveLevels', {
        expectedRev: levelsQuery.data?.rev,
        summary: DEFAULT_LEVELS_SAVE_SUMMARY,
        levels,
      }),
    onSuccess: (result) => {
      shouldForceSyncRef.current = false
      setErrorMessage(null)
      seedRef.current += 1
      const savedRows = toDraftLevelRows(result.levels, seedRef.current)
      setRows(savedRows)
      setBaselineRows(savedRows)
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
      if (isConfigConflictError(error)) {
        setErrorMessage(`配置已被其他人修改，请刷新后重试：${error.message}`)
        shouldForceSyncRef.current = true
        void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.permissionsLevels })
        return
      }
      setErrorMessage(extractErrorMessage(error, '保存权限等级表失败'))
    },
  })

  const mutateRows = (
    updater: (prev: readonly DraftLevelRow[]) => readonly DraftLevelRow[],
  ): void => {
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

/** Editable permission level ladder section inside `PermissionsPage`. */
export function SparseLevelsSection(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
}): JSX.Element {
  const controller = useSparseLevelsController(props.rpcClient)
  const [pendingRemoveRow, setPendingRemoveRow] = useState<DraftLevelRow | null>(null)
  return (
    <StudioSectionCard
      testId="permissions-levels-section"
      title={<span className="studio-display-title text-[15px]">权限等级定义</span>}
      actions={
        !props.isReadOnly ? (
          <>
            <StudioButton variant="secondary" size="xs" icon={Plus} onClick={controller.addRow}>
              添加等级
            </StudioButton>
            <StudioButton
              variant="primary"
              size="xs"
              icon={Save}
              isLoading={controller.isSaving}
              onClick={controller.submitLevels}
            >
              {controller.isSaving ? '保存中…' : '保存等级表'}
            </StudioButton>
          </>
        ) : undefined
      }
      isDivided
    >
      {controller.errorMessage && (
        <div
          role="alert"
          className={`mx-5 my-3 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
        >
          {controller.errorMessage}
        </div>
      )}
      <div
        className={`relative px-4 py-2.5 bg-[var(--studio-surface-subtle)] ${LEVEL_GRID_COLUMNS_CLASS} studio-overline`}
      >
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
      <ConfirmDialog
        isOpen={pendingRemoveRow !== null}
        title="确认删除权限等级"
        description={
          pendingRemoveRow !== null
            ? `确定要从列表中移除权限等级「${formatLevelRowDisplayName(pendingRemoveRow)}」吗？点击「保存等级表」后生效。`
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
    </StudioSectionCard>
  )
}
