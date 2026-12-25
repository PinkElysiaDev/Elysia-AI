import type {
  FilterField as ContractFilterField,
  ControlPlaneBotDetail,
  ControlPlaneChannelSummary,
} from '@elysia-ai/webui/contracts'
import { FlaskConical } from 'lucide-react'
import { type JSX, type RefObject, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  applyPlatformChangeToDraft,
  applyRecordedChannelToDraft,
  applySceneChangeToDraft,
  CUSTOM_PLATFORM_OPTION_VALUE,
  formatAdapterOptionLabel,
  hasGuildForScene,
  listScenesForPlatform,
  SIMULATOR_SCENE_LABELS,
  type SimulatorAdapterProfile,
  type SimulatorSampleDraft,
  type SimulatorSceneId,
} from '../../lib/filter-simulator-adapters.ts'
import {
  type FloatingDropdownPosition,
  STUDIO_PORTAL_MENU_PROPS,
  StudioButton,
  StudioCheckbox,
  StudioInput,
  StudioSelect,
  useFloatingAnchorPosition,
} from '../ui/index.ts'

const FIELD_LABEL_CLASS = 'block text-[11px] font-medium text-[var(--studio-ink-secondary)]'
const FIELD_WRAPPER_CLASS = 'space-y-1 min-w-0'
const OPTIONAL_FIELDS_TOGGLE_LABEL_OPEN = '收起更多上下文字段'
const OPTIONAL_FIELDS_TOGGLE_LABEL_CLOSED = '更多上下文字段'
const SIMULATOR_SECTION_TITLE = '模拟命中测试'
const SIMULATOR_TOGGLE_OPEN_LABEL = '关闭模拟测试'
const SIMULATOR_TOGGLE_CLOSED_LABEL = '开启模拟测试'
const BOT_ID_LABEL = '机器人账号 ID (botId)'
const BOT_ID_ARIA_LABEL = '模拟 botId'
const BOT_ID_PLACEHOLDER = '例如 bot-main'
const BOT_ID_LISTBOX_ARIA_LABEL = 'botId 候选账号'
const SUGGESTION_DROPDOWN_OPTIONS = {
  offsetPx: 4,
  flipThresholdPx: 160,
} as const

interface SimulatorFieldMeta {
  readonly label: string
  readonly placeholder: string
}

const CHANNEL_FIELD_META_BY_SCENE: Readonly<Record<SimulatorSceneId, SimulatorFieldMeta>> = {
  webui: { label: '会话标识 (channelId)', placeholder: 'webui:studio' },
  live: { label: '直播间房号 (roomId)', placeholder: '21452505' },
  direct: { label: '私聊对端 / 会话 ID (channelId)', placeholder: 'dm:42' },
  group: { label: '频道 / 会话 ID (channelId)', placeholder: '10086' },
  channel: { label: '子频道 ID (channelId)', placeholder: '90002' },
  thread: { label: '父频道 ID (channelId)', placeholder: '90002' },
}

const GUILD_FIELD_META_BY_SCENE: Readonly<Record<SimulatorSceneId, SimulatorFieldMeta>> = {
  group: { label: '群号 / 群组 ID (guildId)', placeholder: '例如 10086' },
  channel: { label: '服务器 / 频道空间 ID (guildId)', placeholder: '例如 90001' },
  thread: { label: '服务器 / 群组 ID (guildId)', placeholder: '例如 90001' },
  direct: { label: '空间 / 群组 ID (guildId)', placeholder: '私聊默认为空 (null)' },
  live: { label: '空间 / 群组 ID (guildId)', placeholder: '直播间默认为空 (null)' },
  webui: { label: '空间 / 群组 ID (guildId)', placeholder: 'WebUI 会话默认无群组 ID' },
}

type OptionalTextDraftKey = 'text' | 'level' | 'levelId' | 'platformUid' | 'locale'
type OptionalFlagDraftKey = 'isMentionedSelf' | 'isBot' | 'isSelf'

interface OptionalTextFieldSpec {
  readonly filterField: ContractFilterField
  readonly draftKey: OptionalTextDraftKey
  readonly label: string
  readonly ariaLabel: string
  readonly placeholder: string
  readonly inputType?: 'text' | 'number'
}

interface OptionalFlagFieldSpec {
  readonly filterField: ContractFilterField
  readonly draftKey: OptionalFlagDraftKey
  readonly ariaLabel: string
  readonly label: string
}

const OPTIONAL_TEXT_FIELD_SPECS: readonly OptionalTextFieldSpec[] = [
  {
    filterField: 'text',
    draftKey: 'text',
    label: '模拟消息文本 (text)',
    ariaLabel: '模拟 text',
    placeholder: '例如 /help',
  },
  {
    filterField: 'principal.level',
    draftKey: 'level',
    label: '用户权限等级值 (level)',
    ariaLabel: '模拟 level',
    placeholder: '例如 100',
    inputType: 'number',
  },
  {
    filterField: 'principal.levelId',
    draftKey: 'levelId',
    label: '用户权限等级 (levelId)',
    ariaLabel: '模拟 levelId',
    placeholder: '例如 admin',
  },
  {
    filterField: 'platformUid',
    draftKey: 'platformUid',
    label: '平台用户编号 (platformUid)',
    ariaLabel: '模拟 platformUid',
    placeholder: '例如 281930123',
  },
  {
    filterField: 'locale',
    draftKey: 'locale',
    label: '语言区域 (locale)',
    ariaLabel: '模拟 locale',
    placeholder: '例如 zh-CN',
  },
]

const OPTIONAL_FLAG_FIELD_SPECS: readonly OptionalFlagFieldSpec[] = [
  {
    filterField: 'isMentionedSelf',
    draftKey: 'isMentionedSelf',
    ariaLabel: '模拟 isMentionedSelf',
    label: '消息 @提及机器人 (isMentionedSelf)',
  },
  {
    filterField: 'isBot',
    draftKey: 'isBot',
    ariaLabel: '模拟 isBot',
    label: '发送者为机器人 (isBot)',
  },
  {
    filterField: 'isSelf',
    draftKey: 'isSelf',
    ariaLabel: '模拟 isSelf',
    label: '机器人自身消息 (isSelf)',
  },
]

/** Props accepted by {@link SimulatorSectionHeader}. */
export interface SimulatorSectionHeaderProps {
  /** Whether the collapsible simulator panel is currently expanded. */
  readonly isOpen: boolean
  /** Helper subtitle explaining the default-OFF simulator behavior. */
  readonly description: string
  /** Optional heading level (`'h2'` for standalone pages, `'h3'` for embedded panels). */
  readonly headingLevel?: 'h2' | 'h3'
  /** Optional `data-scope-section` anchor identifier for floating outline navigation. */
  readonly scopeSectionId?: string
  /** Callback toggling the simulator panel open or closed. */
  readonly onToggle: () => void
}

/**
 * Shared header bar for default-OFF adapter simulator panels with a consistent toggle control.
 *
 * @param props - Open state, subtitle description, optional heading level, and toggle callback.
 * @returns Responsive header bar containing title, description, and toggle button.
 */
export function SimulatorSectionHeader(props: SimulatorSectionHeaderProps): JSX.Element {
  const HeadingTag = props.headingLevel === 'h3' ? 'h3' : 'h2'
  const headingClass = props.headingLevel === 'h3' ? 'studio-title text-xs' : 'studio-title text-sm'

  return (
    <div
      data-scope-section={props.scopeSectionId}
      className="flex flex-wrap items-center justify-between gap-2"
    >
      <div className="flex items-center gap-2 min-w-0">
        <FlaskConical className="w-4 h-4 text-[var(--studio-ink-muted)] shrink-0" />
        <div className="space-y-0.5">
          <HeadingTag className={headingClass}>{SIMULATOR_SECTION_TITLE}</HeadingTag>
          <p className="text-[11px] text-[var(--studio-ink-muted)]">{props.description}</p>
        </div>
      </div>
      <StudioButton
        variant="secondary"
        size="sm"
        data-testid="filter-simulator-toggle-btn"
        onClick={props.onToggle}
      >
        {props.isOpen ? SIMULATOR_TOGGLE_OPEN_LABEL : SIMULATOR_TOGGLE_CLOSED_LABEL}
      </StudioButton>
    </div>
  )
}

/** Props accepted by {@link AdapterSimulatorFields}. */
export interface AdapterSimulatorFieldsProps {
  /** Controlled simulator draft state. */
  readonly draft: SimulatorSampleDraft
  /** Callback invoked on every draft field change. */
  readonly onChangeDraft: (nextDraft: SimulatorSampleDraft) => void
  /** Mounted, live, and AST-referenced adapter profiles. */
  readonly profiles: readonly SimulatorAdapterProfile[]
  /** Live connected bot accounts used to populate the `botId` datalist. */
  readonly bots: readonly ControlPlaneBotDetail[]
  /** Recent recorded conversations offered via quick-fill select when non-empty. */
  readonly recentChannels: readonly ControlPlaneChannelSummary[]
  /** Set of fields referenced in the current rule AST so relevant inputs appear automatically. */
  readonly referencedFields: ReadonlySet<ContractFilterField>
}

function LabeledSimulatorTextField(props: {
  readonly label: string
  readonly ariaLabel: string
  readonly value: string
  readonly placeholder: string
  readonly inputType?: 'text' | 'number'
  readonly isDisabled?: boolean
  readonly onChange: (nextValue: string) => void
}): JSX.Element {
  const inputId = useId()
  return (
    <div className={FIELD_WRAPPER_CLASS}>
      <label htmlFor={inputId} className={FIELD_LABEL_CLASS}>
        {props.label}
      </label>
      <StudioInput
        id={inputId}
        type={props.inputType}
        size="sm"
        isMono
        disabled={props.isDisabled}
        aria-label={props.ariaLabel}
        value={props.value}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </div>
  )
}

function BotIdSuggestionPopover(props: {
  readonly menuRef: RefObject<HTMLDivElement | null>
  readonly position: FloatingDropdownPosition
  readonly suggestions: readonly ControlPlaneBotDetail[]
  readonly onSelectBot: (botId: string) => void
}): JSX.Element | null {
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={props.menuRef}
      {...STUDIO_PORTAL_MENU_PROPS}
      role="listbox"
      aria-label={BOT_ID_LISTBOX_ARIA_LABEL}
      style={{
        position: 'fixed',
        pointerEvents: 'auto',
        left: props.position.left,
        minWidth: props.position.width,
        ...(props.position.isFlipped
          ? { bottom: props.position.bottom }
          : { top: props.position.top }),
      }}
      className="studio-glass-elevated z-[70] max-h-48 overflow-y-auto rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] p-1 shadow-[var(--studio-shadow-float)]"
    >
      {props.suggestions.map((bot) => (
        <button
          key={bot.botId}
          type="button"
          role="option"
          aria-selected={false}
          data-value={bot.botId}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => props.onSelectBot(bot.botId)}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--studio-radius-xs)] px-2.5 py-1.5 text-left text-xs text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]"
        >
          <span className="studio-mono truncate">{bot.botId}</span>
          {bot.selfName !== undefined && bot.selfName !== bot.botId && (
            <span className="truncate text-[11px] text-[var(--studio-ink-muted)]">
              {bot.selfName}
            </span>
          )}
        </button>
      ))}
    </div>,
    document.body,
  )
}

function BotIdField(props: {
  readonly value: string
  readonly platformBots: readonly ControlPlaneBotDetail[]
  readonly onChange: (nextBotId: string) => void
}): JSX.Element {
  const inputId = useId()
  const anchorRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [isFocused, setIsFocused] = useState(false)

  const normalizedQuery = props.value.trim().toLowerCase()
  const matchingSuggestions = props.platformBots.filter((bot) => {
    const botIdLower = bot.botId.toLowerCase()
    const selfNameLower = (bot.selfName ?? '').toLowerCase()
    if (botIdLower === normalizedQuery) return false
    if (normalizedQuery.length === 0) return true
    return botIdLower.includes(normalizedQuery) || selfNameLower.includes(normalizedQuery)
  })
  const shouldShowSuggestions = isFocused && matchingSuggestions.length > 0

  const { position: menuPosition } = useFloatingAnchorPosition({
    isOpen: shouldShowSuggestions,
    anchorRef,
    menuRef,
    options: SUGGESTION_DROPDOWN_OPTIONS,
  })

  useEffect(() => {
    if (!shouldShowSuggestions) return
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setIsFocused(false)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [shouldShowSuggestions])

  return (
    <div className={FIELD_WRAPPER_CLASS}>
      <label htmlFor={inputId} className={FIELD_LABEL_CLASS}>
        {BOT_ID_LABEL}
      </label>
      <div ref={anchorRef}>
        <StudioInput
          id={inputId}
          size="sm"
          isMono
          autoComplete="off"
          aria-label={BOT_ID_ARIA_LABEL}
          value={props.value}
          placeholder={BOT_ID_PLACEHOLDER}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setIsFocused(false)
          }}
          onChange={(event) => props.onChange(event.target.value)}
        />
      </div>
      {shouldShowSuggestions && menuPosition !== null && (
        <BotIdSuggestionPopover
          menuRef={menuRef}
          position={menuPosition}
          suggestions={matchingSuggestions}
          onSelectBot={(botId) => {
            props.onChange(botId)
            setIsFocused(false)
          }}
        />
      )}
    </div>
  )
}

function formatRecentChannelKey(channel: ControlPlaneChannelSummary): string {
  return `${channel.platform}:${channel.channelId}`
}

function RecentChannelQuickFillSelect(props: {
  readonly recentChannels: readonly ControlPlaneChannelSummary[]
  readonly draft: SimulatorSampleDraft
  readonly onChangeDraft: (nextDraft: SimulatorSampleDraft) => void
}): JSX.Element | null {
  const selectId = useId()
  if (props.recentChannels.length === 0) return null

  const handleSelectChannel = (encodedKey: string): void => {
    if (!encodedKey) return
    const matched = props.recentChannels.find(
      (channel) => formatRecentChannelKey(channel) === encodedKey,
    )
    if (!matched) return
    props.onChangeDraft(applyRecordedChannelToDraft(props.draft, matched))
  }

  return (
    <div className="flex justify-end">
      <div className="relative flex items-center gap-2 min-w-0">
        <label htmlFor={selectId} className="sr-only">
          套用近期真实会话
        </label>
        <StudioSelect
          id={selectId}
          size="xs"
          aria-label="套用近期真实会话"
          value=""
          onChange={(event) => handleSelectChannel(event.target.value)}
          wrapperClassName="w-auto max-w-[240px]"
        >
          <option value="">套用近期真实会话...</option>
          {props.recentChannels.map((channel) => {
            const key = formatRecentChannelKey(channel)
            const displayName = channel.name || channel.channelId
            return (
              <option key={key} value={key}>
                [{channel.platform}] {displayName}
              </option>
            )
          })}
        </StudioSelect>
      </div>
    </div>
  )
}

function OptionalContextFields(props: {
  readonly draft: SimulatorSampleDraft
  readonly onChangeDraft: (nextDraft: SimulatorSampleDraft) => void
  readonly bots: readonly ControlPlaneBotDetail[]
  readonly referencedFields: ReadonlySet<ContractFilterField>
  readonly shouldShowAll: boolean
}): JSX.Element | null {
  const { draft, onChangeDraft, bots, referencedFields, shouldShowAll } = props
  const shouldShowBotId = shouldShowAll || referencedFields.has('botId')
  const visibleTextSpecs = OPTIONAL_TEXT_FIELD_SPECS.filter(
    (spec) => shouldShowAll || referencedFields.has(spec.filterField),
  )
  const visibleFlagSpecs = OPTIONAL_FLAG_FIELD_SPECS.filter(
    (spec) => shouldShowAll || referencedFields.has(spec.filterField),
  )

  const hasAnyVisibleField =
    shouldShowBotId || visibleTextSpecs.length > 0 || visibleFlagSpecs.length > 0
  if (!hasAnyVisibleField) return null

  const platformBots = bots.filter((bot) => bot.platform === draft.platform)

  return (
    <div className="space-y-2.5 pt-2 studio-hairline-t">
      {(shouldShowBotId || visibleTextSpecs.length > 0) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {shouldShowBotId && (
            <BotIdField
              value={draft.botId}
              platformBots={platformBots}
              onChange={(botId) => onChangeDraft({ ...draft, botId })}
            />
          )}
          {visibleTextSpecs.map((spec) => (
            <LabeledSimulatorTextField
              key={spec.draftKey}
              label={spec.label}
              ariaLabel={spec.ariaLabel}
              inputType={spec.inputType}
              value={draft[spec.draftKey]}
              placeholder={spec.placeholder}
              onChange={(nextValue) => onChangeDraft({ ...draft, [spec.draftKey]: nextValue })}
            />
          ))}
        </div>
      )}
      {visibleFlagSpecs.length > 0 && (
        <div className="flex flex-wrap items-center gap-4 text-xs">
          {visibleFlagSpecs.map((spec) => (
            <StudioCheckbox
              key={spec.draftKey}
              isChecked={draft[spec.draftKey]}
              ariaLabel={spec.ariaLabel}
              label={spec.label}
              onCheckedChange={(isChecked) =>
                onChangeDraft({ ...draft, [spec.draftKey]: isChecked })
              }
            />
          ))}
        </div>
      )}
    </div>
  )
}

function CoreSimulatorFieldsGrid(props: {
  readonly draft: SimulatorSampleDraft
  readonly onChangeDraft: (nextDraft: SimulatorSampleDraft) => void
  readonly profiles: readonly SimulatorAdapterProfile[]
  readonly bots: readonly ControlPlaneBotDetail[]
  readonly referencedFields: ReadonlySet<ContractFilterField>
}): JSX.Element {
  const { draft, onChangeDraft, profiles, bots, referencedFields } = props
  const platformSelectId = useId()
  const sceneSelectId = useId()

  const validScenes = listScenesForPlatform(
    draft.isCustomPlatform ? CUSTOM_PLATFORM_OPTION_VALUE : draft.platform,
    profiles,
  )
  const selectedPlatformValue = draft.isCustomPlatform
    ? CUSTOM_PLATFORM_OPTION_VALUE
    : draft.platform
  const isDirectScene = draft.scene === 'direct'
  const shouldShowGuildField = hasGuildForScene(draft.scene) || referencedFields.has('guildId')
  const shouldShowChannelField = draft.scene !== 'group' || referencedFields.has('channelId')
  const shouldShowThreadField = draft.scene === 'thread' || referencedFields.has('threadId')
  const guildFieldMeta = GUILD_FIELD_META_BY_SCENE[draft.scene]
  const channelFieldMeta = CHANNEL_FIELD_META_BY_SCENE[draft.scene]

  const handleGuildIdChange = (nextGuildId: string): void => {
    const shouldSyncChannel = draft.scene === 'group' && !referencedFields.has('channelId')
    onChangeDraft({
      ...draft,
      guildId: nextGuildId,
      channelId: shouldSyncChannel ? nextGuildId : draft.channelId,
    })
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
      <div className={FIELD_WRAPPER_CLASS}>
        <label htmlFor={platformSelectId} className={FIELD_LABEL_CLASS}>
          接入平台
        </label>
        <StudioSelect
          id={platformSelectId}
          size="sm"
          aria-label={draft.isCustomPlatform ? '选择接入平台' : '模拟 platform'}
          value={selectedPlatformValue}
          onChange={(event) => {
            const nextValue = event.target.value
            if (nextValue === CUSTOM_PLATFORM_OPTION_VALUE) {
              onChangeDraft({ ...draft, isCustomPlatform: true })
              return
            }
            onChangeDraft(applyPlatformChangeToDraft(draft, nextValue, profiles, bots))
          }}
        >
          {profiles.map((profile) => (
            <option key={profile.platform} value={profile.platform}>
              {formatAdapterOptionLabel(profile)}
            </option>
          ))}
          <option value={CUSTOM_PLATFORM_OPTION_VALUE}>自定义平台标识...</option>
        </StudioSelect>
      </div>

      {draft.isCustomPlatform && (
        <LabeledSimulatorTextField
          label="自定义平台 ID"
          ariaLabel="模拟 platform"
          value={draft.platform}
          placeholder="例如 matrix"
          onChange={(platform) => onChangeDraft({ ...draft, platform })}
        />
      )}

      <div className={FIELD_WRAPPER_CLASS}>
        <label htmlFor={sceneSelectId} className={FIELD_LABEL_CLASS}>
          会话场景
        </label>
        <StudioSelect
          id={sceneSelectId}
          size="sm"
          aria-label="模拟 scene"
          value={draft.scene}
          onChange={(event) =>
            onChangeDraft(applySceneChangeToDraft(draft, event.target.value as SimulatorSceneId))
          }
        >
          {validScenes.map((scene) => (
            <option key={scene} value={scene}>
              {SIMULATOR_SCENE_LABELS[scene]}
            </option>
          ))}
        </StudioSelect>
      </div>

      {shouldShowGuildField && (
        <LabeledSimulatorTextField
          label={guildFieldMeta.label}
          ariaLabel="模拟 guildId"
          isDisabled={isDirectScene}
          value={isDirectScene ? '' : draft.guildId}
          placeholder={guildFieldMeta.placeholder}
          onChange={handleGuildIdChange}
        />
      )}

      {shouldShowChannelField && (
        <LabeledSimulatorTextField
          label={channelFieldMeta.label}
          ariaLabel="模拟 channelId"
          value={draft.channelId}
          placeholder={channelFieldMeta.placeholder}
          onChange={(channelId) => onChangeDraft({ ...draft, channelId })}
        />
      )}

      {shouldShowThreadField && (
        <LabeledSimulatorTextField
          label="子话题 / 帖子 ID (threadId)"
          ariaLabel="模拟 threadId"
          value={draft.threadId}
          placeholder="例如 thread_01"
          onChange={(threadId) => onChangeDraft({ ...draft, threadId })}
        />
      )}

      <LabeledSimulatorTextField
        label="触发用户 ID (userId)"
        ariaLabel="模拟 userId"
        value={draft.userId}
        placeholder="例如 u_1001"
        onChange={(userId) => onChangeDraft({ ...draft, userId })}
      />
    </div>
  )
}

/**
 * Shared adapter-driven simulator form with visible Chinese labels, valid per-platform scenes,
 * automatic rule-referenced field disclosure, and optional real recorded conversation quick-fill.
 *
 * @param props - Controlled draft, mounted adapter profiles, live bots, and referenced fields.
 * @returns Responsive labeled simulator input grid.
 */
export function AdapterSimulatorFields(props: AdapterSimulatorFieldsProps): JSX.Element {
  const { draft, onChangeDraft, profiles, bots, recentChannels, referencedFields } = props
  const [isShowingAllFields, setIsShowingAllFields] = useState(false)

  return (
    <div className="space-y-3">
      <RecentChannelQuickFillSelect
        recentChannels={recentChannels}
        draft={draft}
        onChangeDraft={onChangeDraft}
      />

      <CoreSimulatorFieldsGrid
        draft={draft}
        onChangeDraft={onChangeDraft}
        profiles={profiles}
        bots={bots}
        referencedFields={referencedFields}
      />

      <OptionalContextFields
        draft={draft}
        onChangeDraft={onChangeDraft}
        bots={bots}
        referencedFields={referencedFields}
        shouldShowAll={isShowingAllFields}
      />

      <div className="flex justify-start">
        <StudioButton
          variant="ghost"
          size="xs"
          onClick={() => setIsShowingAllFields((prev) => !prev)}
        >
          {isShowingAllFields
            ? OPTIONAL_FIELDS_TOGGLE_LABEL_OPEN
            : OPTIONAL_FIELDS_TOGGLE_LABEL_CLOSED}
        </StudioButton>
      </div>
    </div>
  )
}
