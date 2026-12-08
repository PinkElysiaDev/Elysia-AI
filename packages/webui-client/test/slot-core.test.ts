// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement, type JSX, useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildDeterministicSlotId,
  createSlotRegistry,
  type SlotContext,
  SlotHost,
  SlotKind,
  type SlotRenderProps,
  SlotScope,
} from '../src/slots/index.ts'

const L1_RELOAD_ITERATIONS = 10
const EXPECTED_DRAFT_TEXT =
  '这是一段写了五十个字尚未提交的重要聊天草稿内容，审批浮层覆盖后绝对不能丢失！1234567890'

interface LifecycleCounters {
  mountCount: number
  unmountCount: number
  isCrashEnabled: boolean
}

function StaticLabelSlot(props: SlotRenderProps<{ readonly label: string }>): JSX.Element {
  return createElement('div', { 'data-testid': `slot-${props.payload.label}` }, props.payload.label)
}

function ComposerBaseSlot(props: SlotRenderProps<LifecycleCounters>): JSX.Element {
  const [draftText, setDraftText] = useState('')
  const counters = props.payload
  useEffect(() => {
    return () => {
      counters.unmountCount += 1
    }
  }, [counters])
  return createElement('textarea', {
    'aria-label': 'chat-draft-input',
    value: draftText,
    onChange: (event: { target: { value: string } }) => setDraftText(event.target.value),
  })
}

function ApprovalOverlaySlot(props: SlotRenderProps): JSX.Element {
  return createElement(
    'div',
    { 'data-testid': 'approval-overlay' },
    createElement(
      'button',
      { type: 'button', onClick: () => props.abdicate('approved') },
      '批准执行',
    ),
  )
}

function StatefulReloadSlot(props: SlotRenderProps<LifecycleCounters>): JSX.Element {
  const [counter, setCounter] = useState(0)
  const counters = props.payload
  useEffect(() => {
    counters.mountCount += 1
    return () => {
      counters.unmountCount += 1
    }
  }, [counters])
  return createElement(
    'button',
    { type: 'button', onClick: () => setCounter((prev) => prev + 1) },
    `count:${counter}`,
  )
}

function FlakyPluginSlot(props: SlotRenderProps<LifecycleCounters>): JSX.Element {
  if (props.payload.isCrashEnabled) {
    throw new Error('Synthetic plugin render failure')
  }
  return createElement('div', { 'data-testid': 'recovered-widget' }, 'healthy-now')
}

function HealthyFallbackSlot(): JSX.Element {
  return createElement('div', { 'data-testid': 'slot-healthy-fallback' }, 'healthy-fallback')
}

function HealthySiblingSlot(): JSX.Element {
  return createElement('div', { 'data-testid': 'slot-healthy-sibling' }, 'healthy-sibling')
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SlotCore (4 SlotKind x 3 SlotScope + Deterministic ID + ErrorBoundary abdicate)', () => {
  it('resolves all 4 SlotKinds across 3 Bot-Aware SlotScopes with when() predicates', () => {
    const registry = createSlotRegistry()
    const rootCtx: SlotContext = { scope: SlotScope.ROOT }
    const onebotChannelCtx: SlotContext = {
      scope: SlotScope.CHANNEL,
      platform: 'onebot',
      guildId: 'g-100',
      channelId: 'c-100',
    }
    const discordChannelCtx: SlotContext = {
      scope: SlotScope.CHANNEL,
      platform: 'discord',
      channelId: 'c-200',
    }
    const sessionCtx: SlotContext = {
      scope: SlotScope.SESSION,
      platform: 'onebot',
      channelId: 'c-100',
      sessionId: 'sess-42',
    }

    registry.register({
      pluginId: 'core',
      slotId: 'brand-default',
      assetHash: 'h1',
      targetSlot: 'brand.header',
      kind: SlotKind.SINGLE,
      scope: SlotScope.ROOT,
      priority: 10,
      component: StaticLabelSlot,
    })
    registry.register({
      pluginId: 'custom',
      slotId: 'brand-override',
      assetHash: 'h2',
      targetSlot: 'brand.header',
      kind: SlotKind.SINGLE,
      scope: SlotScope.ROOT,
      priority: 50,
      component: StaticLabelSlot,
    })

    registry.register({
      pluginId: 'qq-tools',
      slotId: 'second',
      assetHash: 'h1',
      targetSlot: 'channel.widgets',
      kind: SlotKind.LIST,
      scope: SlotScope.CHANNEL,
      order: 20,
      when: (ctx) => ctx.platform === 'onebot',
      component: StaticLabelSlot,
    })
    registry.register({
      pluginId: 'qq-tools',
      slotId: 'first',
      assetHash: 'h1',
      targetSlot: 'channel.widgets',
      kind: SlotKind.LIST,
      scope: SlotScope.CHANNEL,
      order: 10,
      when: (ctx) => ctx.platform === 'onebot',
      component: StaticLabelSlot,
    })

    registry.register({
      pluginId: 'core',
      slotId: 'badge-default',
      assetHash: 'h1',
      targetSlot: 'platform.badge',
      kind: SlotKind.KEYED,
      scope: SlotScope.CHANNEL,
      matchKey: 'default',
      component: StaticLabelSlot,
    })
    registry.register({
      pluginId: 'onebot',
      slotId: 'badge-onebot',
      assetHash: 'h1',
      targetSlot: 'platform.badge',
      kind: SlotKind.KEYED,
      scope: SlotScope.CHANNEL,
      matchKey: 'onebot',
      component: StaticLabelSlot,
    })

    registry.register({
      pluginId: 'core',
      slotId: 'composer-base',
      assetHash: 'h1',
      targetSlot: 'chat.composer',
      kind: SlotKind.CHAIN,
      scope: SlotScope.SESSION,
      priority: 1,
      component: StaticLabelSlot,
    })
    registry.register({
      pluginId: 'approvals',
      slotId: 'approval-bar',
      assetHash: 'h1',
      targetSlot: 'chat.composer',
      kind: SlotKind.CHAIN,
      scope: SlotScope.SESSION,
      priority: 100,
      overlay: true,
      component: StaticLabelSlot,
    })

    const singleResult = registry.resolve('brand.header', SlotKind.SINGLE, rootCtx)
    expect(singleResult.map((entry) => entry.id)).toEqual(['custom:brand-override:h2'])
    expect(registry.resolve('brand.header', SlotKind.SINGLE, sessionCtx)).toEqual([])

    const onebotList = registry.resolve('channel.widgets', SlotKind.LIST, onebotChannelCtx)
    expect(onebotList.map((entry) => entry.slotId)).toEqual(['first', 'second'])
    expect(registry.resolve('channel.widgets', SlotKind.LIST, discordChannelCtx)).toEqual([])

    const keyedExact = registry.resolve(
      'platform.badge',
      SlotKind.KEYED,
      onebotChannelCtx,
      'onebot',
    )
    expect(keyedExact.map((entry) => entry.slotId)).toEqual(['badge-onebot'])
    const keyedFallback = registry.resolve(
      'platform.badge',
      SlotKind.KEYED,
      discordChannelCtx,
      'discord',
    )
    expect(keyedFallback.map((entry) => entry.slotId)).toEqual(['badge-default'])

    const chainLayers = registry.resolve('chat.composer', SlotKind.CHAIN, sessionCtx)
    expect(chainLayers.map((entry) => entry.slotId)).toEqual(['approval-bar', 'composer-base'])
  })

  it('preserves base composer draft with zero unmounts during chain overlay:true takeover', () => {
    const registry = createSlotRegistry()
    const sessionCtx: SlotContext = { scope: SlotScope.SESSION, sessionId: 'sess-draft-1' }
    const counters: LifecycleCounters = { mountCount: 0, unmountCount: 0, isCrashEnabled: false }

    registry.register({
      pluginId: 'chat',
      slotId: 'composer',
      assetHash: 'v1',
      targetSlot: 'chat.composer',
      kind: SlotKind.CHAIN,
      scope: SlotScope.SESSION,
      priority: 1,
      component: ComposerBaseSlot,
    })

    render(
      createElement(SlotHost, {
        registry,
        targetSlot: 'chat.composer',
        kind: SlotKind.CHAIN,
        context: sessionCtx,
        payload: counters,
      }),
    )

    const textarea = screen.getByLabelText('chat-draft-input') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: EXPECTED_DRAFT_TEXT } })
    expect(textarea.value).toBe(EXPECTED_DRAFT_TEXT)

    act(() => {
      registry.register({
        pluginId: 'approvals',
        slotId: 'confirm',
        assetHash: 'v1',
        targetSlot: 'chat.composer',
        kind: SlotKind.CHAIN,
        scope: SlotScope.SESSION,
        priority: 100,
        overlay: true,
        component: ApprovalOverlaySlot,
      })
    })

    expect(screen.getByTestId('approval-overlay')).toBeTruthy()
    expect(counters.unmountCount).toBe(0)

    fireEvent.click(screen.getByText('批准执行'))

    expect(screen.queryByTestId('approval-overlay')).toBeNull()
    expect(counters.unmountCount).toBe(0)
    expect((screen.getByLabelText('chat-draft-input') as HTMLTextAreaElement).value).toBe(
      EXPECTED_DRAFT_TEXT,
    )
  })

  it('causes zero unmounts across 10 simulated L1 reloads when pluginId:slotId:assetHash is unchanged', () => {
    const registry = createSlotRegistry()
    const rootCtx: SlotContext = { scope: SlotScope.ROOT }
    const counters: LifecycleCounters = { mountCount: 0, unmountCount: 0, isCrashEnabled: false }

    const expectedId = buildDeterministicSlotId('adapter-onebot', 'status-card', 'sha256-stable')
    let disposeCurrent = registry.register({
      pluginId: 'adapter-onebot',
      slotId: 'status-card',
      assetHash: 'sha256-stable',
      targetSlot: 'dashboard.widgets',
      kind: SlotKind.LIST,
      scope: SlotScope.ROOT,
      component: StatefulReloadSlot,
    })

    render(
      createElement(SlotHost, {
        registry,
        targetSlot: 'dashboard.widgets',
        kind: SlotKind.LIST,
        context: rootCtx,
        payload: counters,
      }),
    )

    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('button').textContent).toBe('count:1')
    expect(registry.resolve('dashboard.widgets', SlotKind.LIST, rootCtx)[0]?.id).toBe(expectedId)

    for (let reloadIdx = 0; reloadIdx < L1_RELOAD_ITERATIONS; reloadIdx += 1) {
      act(() => {
        const nextDispose = registry.register({
          pluginId: 'adapter-onebot',
          slotId: 'status-card',
          assetHash: 'sha256-stable',
          targetSlot: 'dashboard.widgets',
          kind: SlotKind.LIST,
          scope: SlotScope.ROOT,
          component: StatefulReloadSlot,
        })
        disposeCurrent()
        disposeCurrent = nextDispose
      })
    }

    expect(counters.mountCount).toBe(1)
    expect(counters.unmountCount).toBe(0)
    expect(screen.getByRole('button').textContent).toBe('count:1')
    disposeCurrent()
  })

  it('abdicates crashing extensions via SlotErrorBoundary, degrades single slots, and recovers list items on retry', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const registry = createSlotRegistry()
    const rootCtx: SlotContext = { scope: SlotScope.ROOT }
    const counters: LifecycleCounters = { mountCount: 0, unmountCount: 0, isCrashEnabled: true }

    registry.register({
      pluginId: 'broken-plugin',
      slotId: 'primary-view',
      assetHash: 'v1',
      targetSlot: 'single.target',
      kind: SlotKind.SINGLE,
      scope: SlotScope.ROOT,
      priority: 100,
      component: FlakyPluginSlot,
    })
    registry.register({
      pluginId: 'core',
      slotId: 'fallback-view',
      assetHash: 'v1',
      targetSlot: 'single.target',
      kind: SlotKind.SINGLE,
      scope: SlotScope.ROOT,
      priority: 10,
      component: HealthyFallbackSlot,
    })

    registry.register({
      pluginId: 'flaky-list-plugin',
      slotId: 'card-a',
      assetHash: 'v1',
      targetSlot: 'list.target',
      kind: SlotKind.LIST,
      scope: SlotScope.ROOT,
      order: 1,
      component: FlakyPluginSlot,
    })
    registry.register({
      pluginId: 'stable-plugin',
      slotId: 'card-b',
      assetHash: 'v1',
      targetSlot: 'list.target',
      kind: SlotKind.LIST,
      scope: SlotScope.ROOT,
      order: 2,
      component: HealthySiblingSlot,
    })

    render(
      createElement(
        'div',
        null,
        createElement(SlotHost, {
          registry,
          targetSlot: 'single.target',
          kind: SlotKind.SINGLE,
          context: rootCtx,
          payload: counters,
        }),
        createElement(SlotHost, {
          registry,
          targetSlot: 'list.target',
          kind: SlotKind.LIST,
          context: rootCtx,
          payload: counters,
        }),
      ),
    )

    expect(screen.getByTestId('slot-healthy-fallback')).toBeTruthy()
    expect(registry.isAbdicated('broken-plugin:primary-view:v1')).toBe(true)

    expect(screen.getByTestId('slot-healthy-sibling')).toBeTruthy()
    expect(registry.isAbdicated('flaky-list-plugin:card-a:v1')).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('Synthetic plugin render failure')

    counters.isCrashEnabled = false
    fireEvent.click(screen.getByText('重试渲染'))

    expect(registry.isAbdicated('flaky-list-plugin:card-a:v1')).toBe(false)
    expect(screen.getByTestId('recovered-widget')).toBeTruthy()
  })
})
