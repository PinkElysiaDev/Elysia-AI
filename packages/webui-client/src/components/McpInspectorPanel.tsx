import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Plug,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Wrench,
} from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import {
  extractErrorMessage,
  isOptionalServiceUnavailable,
  requireRpcClient,
  STUDIO_TONE_CLASSES,
} from '../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  invokeClientRawRpc,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import {
  LunarDiamondDot,
  type LunarTone,
  StudioButton,
  StudioCollapse,
  useStudioToast,
} from './ui/index.ts'

const SCHEMA_JSON_INDENT = 2
const EMPTY_DESCRIPTION_FALLBACK = '—'
const RPC_INSPECT_SERVERS = 'mcp/inspectServers'
const RPC_SET_SERVER_ENABLED = 'mcp/setServerEnabled'
const RPC_RELOAD_SERVER = 'mcp/reloadServer'

interface ServerStatusMeta {
  readonly label: string
  readonly tone: LunarTone
  readonly className: string
}

const DISABLED_SERVER_STATUS_META: ServerStatusMeta = {
  label: '已停用',
  tone: 'idle',
  className: STUDIO_TONE_CLASSES.muted,
}

const SERVER_STATE_META: Readonly<Record<McpInspectedServerWire['state'], ServerStatusMeta>> = {
  ready: { label: '运行中', tone: 'ok', className: STUDIO_TONE_CLASSES.ok },
  connecting: { label: '连接中', tone: 'accent', className: STUDIO_TONE_CLASSES.info },
  reconnecting: { label: '重连中', tone: 'warn', className: STUDIO_TONE_CLASSES.warn },
  degraded: { label: '连接异常', tone: 'danger', className: STUDIO_TONE_CLASSES.danger },
  stopped: { label: '已停止', tone: 'idle', className: STUDIO_TONE_CLASSES.muted },
}

const RISK_META_BY_LEVEL: Readonly<
  Record<McpInspectedToolWire['riskLevel'], { readonly label: string; readonly className: string }>
> = {
  high: { label: '高风险', className: STUDIO_TONE_CLASSES.danger },
  medium: { label: '中风险', className: STUDIO_TONE_CLASSES.warn },
  low: { label: '低风险', className: STUDIO_TONE_CLASSES.secondary },
}

/** Browser-safe mirror of `McpInspectedToolParam` from `@elysia-ai/plugin-mcp`. */
interface McpInspectedToolParamWire {
  readonly name: string
  readonly type: string
  readonly required: boolean
  readonly description?: string
  readonly enumValues?: readonly (string | number | boolean | null)[]
  readonly itemsSummary?: string
}

/** Browser-safe mirror of `McpInspectedTool` from `@elysia-ai/plugin-mcp`. */
interface McpInspectedToolWire {
  readonly name: string
  readonly qualifiedName: string
  readonly description: string
  readonly riskLevel: 'low' | 'medium' | 'high'
  readonly isReadOnly: boolean
  readonly isDestructive: boolean
  readonly needsApproval: boolean
  readonly isDeferred: boolean
  readonly parameters: readonly McpInspectedToolParamWire[]
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/** Browser-safe mirror of `McpInspectedServer` from `@elysia-ai/plugin-mcp`. */
interface McpInspectedServerWire {
  readonly id: string
  readonly isEnabled: boolean
  readonly transport: 'stdio' | 'streamable_http'
  readonly targetSummary: string
  readonly isolation: 'workspace' | 'per_session'
  readonly hasDeferredTools: boolean
  readonly timeoutMs?: number
  readonly state: 'stopped' | 'connecting' | 'ready' | 'reconnecting' | 'degraded'
  readonly generation: number
  readonly committedAt?: number
  readonly hasPendingSwap: boolean
  readonly reconnectAttempts: number
  readonly toolCount: number
  readonly lastError?: string
  readonly tools: readonly McpInspectedToolWire[]
}

interface McpInspectServersOutputWire {
  readonly servers: readonly McpInspectedServerWire[]
}

interface McpSwapIssueWire {
  readonly code: string
  readonly toolName: string
  readonly qualifiedName?: string
  readonly reason: string
}

type McpReloadServerOutputWire =
  | {
      readonly ok: true
      readonly serverId: string
      readonly generation: number
      readonly previousGeneration: number
      readonly toolCount: number
    }
  | {
      readonly ok: false
      readonly serverId: string
      readonly attemptedGeneration: number
      readonly activeGeneration: number
      readonly rolledBack: true
      readonly issues: readonly McpSwapIssueWire[]
    }

interface InspectorErrorStateData {
  readonly message: string
  readonly issues?: readonly McpSwapIssueWire[]
}

/** Props accepted by {@link McpInspectorPanel}. */
export interface McpInspectorPanelProps {
  /** Control plane RPC client wired to `mcp/*` inspection and lifecycle endpoints. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables server enable/disable and reload mutations for `observer` principals. */
  readonly isReadOnly?: boolean
  /** Callback switching the parent workbench back to the server connection config tab. */
  readonly onSwitchToConfigTab?: () => void
}

function getServerStatusMeta(server: McpInspectedServerWire): ServerStatusMeta {
  if (!server.isEnabled) return DISABLED_SERVER_STATUS_META
  return SERVER_STATE_META[server.state]
}

function resolveEmptyToolsMessage(server: McpInspectedServerWire, searchQuery: string): string {
  if (server.tools.length > 0) return `未找到匹配「${searchQuery}」的工具。`
  return server.isEnabled
    ? '该服务当前未提供可用工具。'
    : '该服务已停用，启用后将自动获取其工具列表。'
}

function InspectorSummaryHeader(props: {
  readonly totalServers: number
  readonly onlineServers: number
  readonly totalTools: number
  readonly isRefreshing: boolean
  readonly onRefresh: () => void
  readonly onSwitchToConfigTab?: () => void
}): JSX.Element {
  return (
    <header className="px-5 py-3.5 studio-hairline-b bg-[var(--studio-surface)] flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-4 min-w-0">
        <div className="flex items-center gap-2">
          <Plug className="w-4 h-4 text-[var(--studio-accent)]" />
          <h2 className="studio-title text-sm">MCP 服务与工具</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] studio-mono">
          <span className="px-2 py-0.5 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)]">
            服务 {props.totalServers}
          </span>
          <span
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.ok}`}
          >
            <LunarDiamondDot tone="ok" sizePx={5} />
            在线 {props.onlineServers}
          </span>
          <span
            className={`px-2 py-0.5 rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.info}`}
          >
            工具 {props.totalTools}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <StudioButton
          variant="secondary"
          size="xs"
          icon={RefreshCw}
          isLoading={props.isRefreshing}
          onClick={props.onRefresh}
        >
          刷新
        </StudioButton>
        {props.onSwitchToConfigTab && (
          <StudioButton
            variant="secondary"
            size="xs"
            icon={Settings}
            onClick={props.onSwitchToConfigTab}
          >
            连接配置
          </StudioButton>
        )}
      </div>
    </header>
  )
}

function InspectorErrorBanner(props: {
  readonly errorState: InspectorErrorStateData | null
}): JSX.Element | null {
  if (!props.errorState) return null
  return (
    <div
      role="alert"
      data-testid="mcp-inspector-feedback"
      className={`mx-5 mt-3 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border space-y-1.5 ${STUDIO_TONE_CLASSES.danger}`}
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>{props.errorState.message}</span>
      </div>
      {props.errorState.issues && props.errorState.issues.length > 0 && (
        <ul className="pl-5 list-disc space-y-0.5 studio-mono text-[11px]">
          {props.errorState.issues.map((issue, index) => (
            <li key={`${issue.code}:${issue.toolName}:${String(index)}`}>
              [{issue.code}] {issue.toolName}: {issue.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function EnableSwitchButton(props: {
  readonly serverId: string
  readonly isEnabled: boolean
  readonly isDisabled: boolean
  readonly onToggle: () => void
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.isEnabled}
      aria-label={`启用 MCP 服务 ${props.serverId}`}
      title={
        props.isEnabled ? '停用此服务（断开连接并移除工具）' : '启用此服务（建立连接并注册工具）'
      }
      data-testid={`mcp-server-toggle-${props.serverId}`}
      disabled={props.isDisabled}
      onClick={props.onToggle}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
        props.isEnabled
          ? 'bg-[var(--studio-accent-solid)] border-[var(--studio-accent-border)]'
          : 'bg-[var(--studio-surface-active)] border-[var(--studio-hairline-strong)]'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 rounded-full bg-[var(--studio-accent-on-solid)] transition-transform ${
          props.isEnabled ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  )
}

function McpServerCard(props: {
  readonly server: McpInspectedServerWire
  readonly isSelected: boolean
  readonly isReadOnly: boolean
  readonly isBusy: boolean
  readonly onSelect: () => void
  readonly onToggleEnabled: () => void
  readonly onReload: () => void
}): JSX.Element {
  const { server, isSelected, isReadOnly, isBusy } = props
  const statusMeta = getServerStatusMeta(server)
  const protocolLabel = server.transport === 'stdio' ? '本地进程' : 'HTTP'

  return (
    <div
      data-testid={`mcp-server-card-${server.id}`}
      className={`px-4 py-3 space-y-2 transition-colors ${
        isSelected
          ? 'bg-[var(--studio-accent-soft)]'
          : 'bg-[var(--studio-surface)] hover:bg-[var(--studio-surface-hover)]'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          aria-pressed={isSelected}
          onClick={props.onSelect}
          className="flex-1 min-w-0 text-left space-y-1 cursor-pointer"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold studio-mono truncate">{server.id}</span>
            <span className="px-1.5 py-0.5 text-[10px] font-medium rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)]">
              {protocolLabel}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 px-1.5 py-0.5 text-[10px] rounded-[var(--studio-radius-xs)] border ${statusMeta.className}`}
            >
              <LunarDiamondDot tone={statusMeta.tone} sizePx={5} />
              {statusMeta.label}
            </span>
          </div>
          <div className="text-[11px] studio-mono text-[var(--studio-ink-muted)] truncate">
            {server.targetSummary}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-[var(--studio-ink-secondary)]">
            <span>{server.toolCount} 个工具</span>
            {isSelected && (
              <span className="inline-flex items-center gap-0.5 text-[var(--studio-accent-ink)]">
                查看工具
                <ChevronRight className="w-3 h-3" />
              </span>
            )}
          </div>
        </button>
        <div className="flex items-center gap-1.5 shrink-0">
          <StudioButton
            variant="ghost"
            size="xs"
            isIconOnly
            icon={RefreshCw}
            aria-label={`重载 MCP 服务 ${server.id}`}
            title="重新连接并刷新此服务的工具列表"
            disabled={!server.isEnabled || isReadOnly || isBusy}
            onClick={props.onReload}
          />
          <EnableSwitchButton
            serverId={server.id}
            isEnabled={server.isEnabled}
            isDisabled={isReadOnly || isBusy}
            onToggle={props.onToggleEnabled}
          />
        </div>
      </div>

      {server.lastError && (
        <div
          role="alert"
          className={`px-2.5 py-1.5 text-[11px] rounded-[var(--studio-radius-sm)] border studio-mono break-all ${STUDIO_TONE_CLASSES.danger}`}
        >
          {server.lastError}
        </div>
      )}
    </div>
  )
}

function ToolParametersTable(props: {
  readonly parameters: readonly McpInspectedToolParamWire[]
}): JSX.Element {
  if (props.parameters.length === 0) {
    return (
      <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)] bg-[var(--studio-canvas)] rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)]">
        无需传入参数
      </div>
    )
  }

  return (
    <div className="overflow-x-auto border border-[var(--studio-hairline)] rounded-[var(--studio-radius-sm)] bg-[var(--studio-canvas)]">
      <table className="w-full text-left border-collapse text-xs">
        <thead>
          <tr className="studio-hairline-b bg-[var(--studio-surface-subtle)] text-[11px] text-[var(--studio-ink-secondary)]">
            <th className="px-3 py-1.5 font-medium">参数名</th>
            <th className="px-3 py-1.5 font-medium">类型</th>
            <th className="px-3 py-1.5 font-medium">约束</th>
            <th className="px-3 py-1.5 font-medium">说明</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--studio-hairline)]">
          {props.parameters.map((param) => (
            <tr key={param.name} className="align-top">
              <td className="px-3 py-2 studio-mono font-medium text-[var(--studio-ink-primary)] whitespace-nowrap">
                {param.name}
              </td>
              <td className="px-3 py-2 space-y-1">
                <div className="studio-mono text-[var(--studio-accent-ink)]">{param.type}</div>
                {param.enumValues && param.enumValues.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {param.enumValues.map((enumOption, optionIndex) => (
                      <span
                        key={`${param.name}:enum:${String(optionIndex)}`}
                        className="px-1.5 py-0.5 text-[10px] studio-mono rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)]"
                      >
                        {String(enumOption)}
                      </span>
                    ))}
                  </div>
                )}
              </td>
              <td className="px-3 py-2 whitespace-nowrap">
                {param.required ? (
                  <span
                    className={`px-1.5 py-0.5 text-[10px] font-medium rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.danger}`}
                  >
                    必填
                  </span>
                ) : (
                  <span
                    className={`px-1.5 py-0.5 text-[10px] rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.muted}`}
                  >
                    可选
                  </span>
                )}
              </td>
              <td className="px-3 py-2 text-[var(--studio-ink-secondary)]">
                {param.description ?? EMPTY_DESCRIPTION_FALLBACK}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function McpToolCard(props: { readonly tool: McpInspectedToolWire }): JSX.Element {
  const { tool } = props
  const toast = useStudioToast()
  const [isSchemaOpen, setIsSchemaOpen] = useState(false)
  const riskMeta = RISK_META_BY_LEVEL[tool.riskLevel]
  const schemaText = useMemo(
    () => JSON.stringify(tool.inputSchema, null, SCHEMA_JSON_INDENT),
    [tool.inputSchema],
  )

  const handleCopySchema = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(schemaText)
      toast({ tone: 'success', message: `已复制 ${tool.name} 的参数定义` })
    } catch {
      toast({ tone: 'error', message: '复制失败，请检查剪贴板权限' })
    }
  }

  return (
    <article
      data-testid={`mcp-tool-card-${tool.name}`}
      className="p-4 space-y-3 bg-[var(--studio-surface)]"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <Wrench className="w-3.5 h-3.5 text-[var(--studio-accent)] shrink-0" />
            <span className="text-sm font-semibold studio-mono break-all">{tool.name}</span>
          </div>
          <div className="text-[11px] studio-mono text-[var(--studio-ink-muted)] break-all">
            {tool.qualifiedName}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          {tool.isReadOnly && (
            <span
              className={`px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.ok}`}
            >
              只读
            </span>
          )}
          {tool.isDestructive && (
            <span
              className={`px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.danger}`}
            >
              高危变更
            </span>
          )}
          {tool.needsApproval && (
            <span
              className={`px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.warn}`}
            >
              需审批
            </span>
          )}
          {tool.isDeferred && (
            <span
              className={`px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border ${STUDIO_TONE_CLASSES.info}`}
            >
              按需加载
            </span>
          )}
          <span
            className={`px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border ${riskMeta.className}`}
          >
            {riskMeta.label}
          </span>
        </div>
      </div>

      {tool.description && (
        <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)]">
          {tool.description}
        </p>
      )}

      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[var(--studio-ink-muted)]">参数列表</div>
        <ToolParametersTable parameters={tool.parameters} />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <StudioButton
            variant="ghost"
            size="xs"
            icon={isSchemaOpen ? ChevronDown : ChevronRight}
            aria-expanded={isSchemaOpen}
            onClick={() => setIsSchemaOpen((prev) => !prev)}
          >
            查看完整参数定义
          </StudioButton>
          <StudioButton
            variant="ghost"
            size="xs"
            icon={Copy}
            aria-label={`复制 ${tool.name} Schema`}
            onClick={() => void handleCopySchema()}
          >
            复制 Schema
          </StudioButton>
        </div>
        <StudioCollapse isOpen={isSchemaOpen}>
          <pre className="p-2.5 overflow-x-auto rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] studio-mono text-[11px] text-[var(--studio-ink-secondary)]">
            {schemaText}
          </pre>
        </StudioCollapse>
      </div>
    </article>
  )
}

function McpServerToolsInspector(props: {
  readonly server: McpInspectedServerWire | null
}): JSX.Element {
  const [searchQuery, setSearchQuery] = useState('')
  const server = props.server

  const filteredTools = useMemo(() => {
    if (!server) return []
    const needle = searchQuery.trim().toLowerCase()
    if (needle.length === 0) return server.tools
    return server.tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(needle) ||
        tool.qualifiedName.toLowerCase().includes(needle) ||
        tool.description.toLowerCase().includes(needle),
    )
  }, [server, searchQuery])

  if (!server) {
    return (
      <section
        data-testid="mcp-server-tools-inspector"
        className="p-8 text-center text-xs text-[var(--studio-ink-muted)]"
      >
        请在左侧选择一个 MCP 服务以查看其工具列表。
      </section>
    )
  }

  const isolationLabel = server.isolation === 'per_session' ? '独立会话隔离' : '工作区共享'

  return (
    <section
      data-testid="mcp-server-tools-inspector"
      className="flex flex-col min-w-0 bg-[var(--studio-canvas)]"
    >
      <div className="px-5 py-3 studio-hairline-b bg-[var(--studio-surface)] flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-xs font-semibold studio-mono truncate">
            {server.id} · 工具列表 ({server.tools.length})
          </h3>
          <div className="text-[11px] text-[var(--studio-ink-muted)]">{isolationLabel}</div>
        </div>
        <label className="relative flex items-center w-full sm:w-64">
          <Search className="w-3.5 h-3.5 text-[var(--studio-ink-muted)] absolute left-2.5 pointer-events-none" />
          <input
            type="search"
            aria-label="筛选 MCP 工具"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="搜索工具名称或说明…"
            className="studio-input pl-8"
          />
        </label>
      </div>

      {filteredTools.length === 0 ? (
        <div className="p-8 text-center text-xs text-[var(--studio-ink-muted)]">
          {resolveEmptyToolsMessage(server, searchQuery)}
        </div>
      ) : (
        <div className="divide-y divide-[var(--studio-hairline)]">
          {filteredTools.map((tool) => (
            <McpToolCard key={tool.qualifiedName} tool={tool} />
          ))}
        </div>
      )}
    </section>
  )
}

function EmptyServersState(props: { readonly onSwitchToConfigTab?: () => void }): JSX.Element {
  return (
    <div className="p-10 text-center space-y-3 bg-[var(--studio-surface)]">
      <div className="mx-auto w-10 h-10 rounded-full border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] flex items-center justify-center text-[var(--studio-ink-muted)]">
        <Server className="w-5 h-5" />
      </div>
      <div className="space-y-1">
        <h3 className="studio-title text-sm">尚未配置 MCP 服务</h3>
        <p className="text-xs text-[var(--studio-ink-muted)] max-w-md mx-auto leading-relaxed">
          支持接入本地进程或远程 HTTP MCP 服务，连接成功后可在此查看各工具的说明与参数。
        </p>
      </div>
      {props.onSwitchToConfigTab && (
        <StudioButton
          variant="primary"
          size="sm"
          icon={Settings}
          onClick={props.onSwitchToConfigTab}
        >
          配置第一个 MCP 服务
        </StudioButton>
      )}
    </div>
  )
}

function InspectorErrorState(props: {
  readonly error: unknown
  readonly onSwitchToConfigTab?: () => void
}): JSX.Element {
  const isOffline = isOptionalServiceUnavailable(props.error)
  return (
    <div
      role="alert"
      data-testid="mcp-inspector-error"
      className={`m-5 p-4 rounded-[var(--studio-radius-sm)] border text-xs flex flex-wrap items-center justify-between gap-3 ${STUDIO_TONE_CLASSES.danger}`}
    >
      <div className="flex items-start gap-2">
        <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="space-y-0.5">
          <div className="font-semibold">
            {isOffline ? 'MCP 服务当前未启用或正在重启' : '加载 MCP 服务列表失败'}
          </div>
          <div className="text-[11px] opacity-90">
            {isOffline
              ? '请先在连接配置页启用 MCP 服务并添加至少一个服务连接。'
              : extractErrorMessage(props.error, '未知错误')}
          </div>
        </div>
      </div>
      {props.onSwitchToConfigTab && (
        <StudioButton variant="secondary" size="xs" onClick={props.onSwitchToConfigTab}>
          前往连接配置
        </StudioButton>
      )}
    </div>
  )
}

function McpInspectorBody(props: {
  readonly isLoading: boolean
  readonly error: unknown
  readonly servers: readonly McpInspectedServerWire[]
  readonly activeServer: McpInspectedServerWire | null
  readonly isReadOnly: boolean
  readonly isMutating: boolean
  readonly onSelectServer: (serverId: string) => void
  readonly onToggleServer: (serverId: string, isEnabled: boolean) => void
  readonly onReloadServer: (serverId: string) => void
  readonly onSwitchToConfigTab?: () => void
}): JSX.Element {
  if (props.error) {
    return (
      <InspectorErrorState error={props.error} onSwitchToConfigTab={props.onSwitchToConfigTab} />
    )
  }

  if (props.isLoading) {
    return (
      <div className="p-8 text-center text-xs text-[var(--studio-ink-muted)]">
        正在读取 MCP 服务与工具列表…
      </div>
    )
  }

  if (props.servers.length === 0) {
    return <EmptyServersState onSwitchToConfigTab={props.onSwitchToConfigTab} />
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[340px_1fr] flex-1 min-h-0">
      <aside
        aria-label="已配置 MCP 服务列表"
        className="divide-y divide-[var(--studio-hairline)] lg:studio-hairline-r bg-[var(--studio-surface)] overflow-y-auto"
      >
        {props.servers.map((server) => (
          <McpServerCard
            key={server.id}
            server={server}
            isSelected={server.id === props.activeServer?.id}
            isReadOnly={props.isReadOnly}
            isBusy={props.isMutating}
            onSelect={() => props.onSelectServer(server.id)}
            onToggleEnabled={() => props.onToggleServer(server.id, !server.isEnabled)}
            onReload={() => props.onReloadServer(server.id)}
          />
        ))}
      </aside>
      <McpServerToolsInspector server={props.activeServer} />
    </div>
  )
}

function useMcpInspectorMutations(
  rpcClient: ControlPlaneRpcClient | undefined,
  onError: (errorState: InspectorErrorStateData | null) => void,
) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()

  const toggleMutation = useMutation({
    mutationFn: async (payload: { readonly serverId: string; readonly enabled: boolean }) =>
      invokeClientRawRpc(requireRpcClient(rpcClient), RPC_SET_SERVER_ENABLED, payload),
    onSuccess: (_result, payload) => {
      onError(null)
      toast({
        tone: 'success',
        message: `MCP 服务「${payload.serverId}」已${payload.enabled ? '启用' : '停用'}`,
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.mcpInspectedServers })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentTools })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
    },
    onError: (error) => {
      onError({ message: extractErrorMessage(error, '切换 MCP 服务启停状态失败') })
    },
  })

  const reloadMutation = useMutation({
    mutationFn: async (serverId: string) =>
      (await invokeClientRawRpc(requireRpcClient(rpcClient), RPC_RELOAD_SERVER, {
        serverId,
      })) as McpReloadServerOutputWire,
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.mcpInspectedServers })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentTools })
      if (result.ok) {
        onError(null)
        toast({
          tone: 'success',
          message: `已重新加载「${result.serverId}」（共 ${String(result.toolCount)} 个工具）`,
        })
        return
      }
      onError({
        message: `重新加载「${result.serverId}」失败，已恢复原工具列表（发现 ${String(result.issues.length)} 个校验问题）。`,
        issues: result.issues,
      })
    },
    onError: (error) => {
      onError({ message: extractErrorMessage(error, '重载 MCP 服务失败') })
    },
  })

  return { toggleMutation, reloadMutation }
}

/**
 * Dedicated MCP Server & Tool Schema Inspector backed by `mcp/inspectServers`,
 * `mcp/setServerEnabled`, and `mcp/reloadServer`.
 *
 * @param props - Optional RPC client, read-only role flag, and config-tab switcher callback.
 * @returns Responsive master-detail inspector panel with toggles, reload, and schema viewer.
 */
export function McpInspectorPanel(props: McpInspectorPanelProps): JSX.Element {
  const { rpcClient, isReadOnly = false, onSwitchToConfigTab } = props
  const [selectedServerId, setSelectedServerId] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<InspectorErrorStateData | null>(null)

  const inspectQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.mcpInspectedServers,
    enabled: Boolean(rpcClient),
    queryFn: async ({ signal }) =>
      (await invokeClientRawRpc(
        requireRpcClient(rpcClient),
        RPC_INSPECT_SERVERS,
        {},
        signal,
      )) as McpInspectServersOutputWire,
    retry: false,
  })

  const { toggleMutation, reloadMutation } = useMcpInspectorMutations(rpcClient, setErrorState)
  const servers = inspectQuery.data?.servers ?? []
  const onlineCount = servers.filter(
    (server) => server.isEnabled && server.state === 'ready',
  ).length
  const totalTools = servers.reduce((sum, server) => sum + server.toolCount, 0)
  const activeServer =
    servers.find((server) => server.id === selectedServerId) ?? servers[0] ?? null

  return (
    <div
      data-testid="mcp-inspector-panel"
      className="flex flex-col min-h-full bg-[var(--studio-canvas)]"
    >
      <InspectorSummaryHeader
        totalServers={servers.length}
        onlineServers={onlineCount}
        totalTools={totalTools}
        isRefreshing={inspectQuery.isFetching}
        onRefresh={() => void inspectQuery.refetch()}
        onSwitchToConfigTab={onSwitchToConfigTab}
      />
      <InspectorErrorBanner errorState={errorState} />
      {!rpcClient ? (
        <div className="p-8 text-center text-xs text-[var(--studio-ink-muted)]">
          暂未连接服务端，无法读取 MCP 服务状态。
        </div>
      ) : (
        <McpInspectorBody
          isLoading={inspectQuery.isLoading}
          error={inspectQuery.error}
          servers={servers}
          activeServer={activeServer}
          isReadOnly={isReadOnly}
          isMutating={toggleMutation.isPending || reloadMutation.isPending}
          onSelectServer={setSelectedServerId}
          onToggleServer={(serverId, isEnabled) =>
            toggleMutation.mutate({ serverId, enabled: isEnabled })
          }
          onReloadServer={(serverId) => reloadMutation.mutate(serverId)}
          onSwitchToConfigTab={onSwitchToConfigTab}
        />
      )}
    </div>
  )
}
