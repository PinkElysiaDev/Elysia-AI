import type { FilterEvalInput, FilterExplainNode, FilterNode } from '@elysia-ai/webui/contracts'
import { type JSX, useCallback, useMemo, useState } from 'react'
import { DryRunPanel } from '../components/DryRunPanel.tsx'
import { RuleBuilder } from '../components/RuleBuilder.tsx'
import {
  type FilterEditorGroupNode,
  hydrateEditorTree,
  serializeEditorTreeToAst,
} from '../lib/filter-model.ts'
import type { ControlPlaneRpcClient } from '../lib/rpc-client.ts'

const JSON_INDENT_SPACES = 2

const INITIAL_SAMPLE_AST: FilterNode = {
  op: 'and',
  children: [
    { op: 'eq', field: 'platform', value: 'onebot' },
    { op: 'in', field: 'guildId', values: ['10086', '10001'] },
  ],
}

/** Props accepted by `FiltersPage`. */
export interface FiltersPageProps {
  /** Strongly typed RPC client wiring `filters.explain` to the Dry-Run panel. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts editing when principal role is `observer`. */
  readonly isReadOnly?: boolean
}

function SerializedAstPreview(props: { readonly astJson: string | null }): JSX.Element | null {
  if (!props.astJson) return null
  return (
    <div className="pt-3 studio-hairline-t space-y-1.5">
      <div className="text-[11px] uppercase tracking-wider text-[var(--studio-ink-muted)]">
        最近序列化输出的纯净 424 FilterNode AST（零 `_uid` / 零 `{}`）
      </div>
      <pre className="p-3 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] overflow-x-auto">
        {props.astJson}
      </pre>
    </div>
  )
}

/**
 * View 3: Visual Filter Rule Studio pairing `RuleBuilder` with `DryRunPanel`.
 *
 * @param props - RPC client and optional read-only role flag.
 * @returns Two-column borderless rule authoring and live explain workspace.
 */
export function FiltersPage(props: FiltersPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const [editorTree, setEditorTree] = useState<FilterEditorGroupNode>(() =>
    hydrateEditorTree(INITIAL_SAMPLE_AST),
  )
  const [explainTree, setExplainTree] = useState<FilterExplainNode | null>(null)
  const [savedAstJson, setSavedAstJson] = useState<string | null>(null)

  const currentValidAst = useMemo(() => {
    const serialized = serializeEditorTreeToAst(editorTree)
    return serialized.isValid ? serialized.ast : null
  }, [editorTree])

  const requestServerExplain = useCallback(
    async (ast: FilterNode, evalInput: FilterEvalInput): Promise<FilterExplainNode> => {
      const response = await rpcClient.call('filters/explain', { ast, input: evalInput })
      return response.tree
    },
    [rpcClient],
  )

  return (
    <div className="grid grid-cols-1 xl:grid-cols-[1fr_380px] min-h-full">
      <div className="p-6 xl:studio-hairline-r space-y-4">
        <RuleBuilder
          tree={editorTree}
          onChange={setEditorTree}
          explainTree={explainTree}
          isReadOnly={isReadOnly}
          onSave={(ast) => setSavedAstJson(JSON.stringify(ast, null, JSON_INDENT_SPACES))}
        />
        <SerializedAstPreview astJson={savedAstJson} />
      </div>
      <div className="p-5 bg-[var(--studio-surface)]">
        <DryRunPanel
          ast={currentValidAst}
          onExplainResult={setExplainTree}
          requestServerExplain={requestServerExplain}
        />
      </div>
    </div>
  )
}
