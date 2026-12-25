// @vitest-environment jsdom

import type { ControlPlaneProjectedConfigSchema } from '@elysia-ai/webui/contracts'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JsoncEditor } from '../src/components/JsoncEditor.tsx'
import {
  extractSchemaOutlineSections,
  SchemaForm,
  type SchemaFormLocateRequest,
} from '../src/components/schema-form/index.ts'
import { UnsavedDraftLeaveDialog } from '../src/components/UnsavedDraftLeaveDialog.tsx'
import { StudioFloatingDock } from '../src/components/ui/index.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import { createStudioStore, useStudioStore } from '../src/lib/store.ts'
import { setNestedPathValue } from '../src/lib/ui-condition.ts'
import {
  arePluginConfigsSemanticallyEqual,
  computeSchemaDraftChanges,
  highlightAndScrollElement,
  useUnsavedDraftRegistration,
} from '../src/lib/unsaved-draft-diff.ts'
import { selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const TEST_SECRET_TOKEN_OLD = '$' + '{secret:llm.old_key}'
const TEST_SECRET_TOKEN_NEW = '$' + '{secret:llm.new_key}'
const TEST_QQ_SECRET_KEY_ONE = 'qq_app_secret_1'
const TEST_QQ_SECRET_KEY_TWO = 'qq_app_secret_2'
const TEST_QQ_ENV_KEY = 'QQ_BOT_SECRET'
const TEST_QQ_SECRET_REF_ONE = `${'$'}{secret:${TEST_QQ_SECRET_KEY_ONE}}`
const TEST_QQ_SECRET_REF_TWO = `${'$'}{secret:${TEST_QQ_SECRET_KEY_TWO}}`
const TEST_QQ_ENV_REF = `${'$'}{env:${TEST_QQ_ENV_KEY}}`
const TEST_QQ_MASKED_SECRET_ONE = {
  masked: true,
  source: 'secret',
  ref: TEST_QQ_SECRET_KEY_ONE,
  value: '***',
}
const TEST_QQ_MASKED_ENV = {
  masked: true,
  source: 'env',
  ref: TEST_QQ_ENV_KEY,
  value: '***',
}
const LOCATE_TIMER_ADVANCE_MS = 360
const LONG_FORM_ESTIMATED_FIELD_COUNT = 20
const JSONC_SOURCE_ID = 'jsonc-editor'
const INITIAL_LOCATE_NONCE = 1
const OUTLINE_LOCATE_NONCE = 42
const MOCK_OBSERVER_THRESHOLD = 0.1
const MOCK_MAIN_CLIENT_HEIGHT_PX = 600
const MOCK_MAIN_SCROLL_HEIGHT_PX = 2400
const MOCK_MAIN_INITIAL_SCROLL_TOP_PX = 100
const MOCK_SECTION_TOP_PX = 1400
const MOCK_SECTION_HEIGHT_PX = 300
const MOCK_FIELD_TOP_PX = 500
const MOCK_FIELD_HEIGHT_PX = 80
const EXPECTED_SECTION_SCROLL_TOP_PX = 1476
const EXPECTED_FIELD_SCROLL_TOP_PX = 340

const SAMPLE_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      enabledFlag: {
        type: 'boolean',
        title: '自动重连',
        default: false,
        group: 'general',
        order: 1,
      },
      endpoint: {
        type: 'string',
        title: '服务地址',
        default: 'https://example.com',
        group: 'general',
        order: 2,
      },
      apiKey: {
        type: 'string',
        title: 'API 密钥',
        secret: true,
        group: 'general',
        order: 3,
      },
      tags: {
        type: 'array',
        title: '白名单标签',
        items: { type: 'string' },
        group: 'general',
        order: 4,
      },
      advancedTuning: {
        type: 'object',
        title: '高级调优',
        group: 'tuning',
        advanced: true,
        properties: {
          timeoutMs: {
            type: 'integer',
            title: '请求超时 (ms)',
            default: 5000,
          },
        },
      },
    },
  },
  secretPaths: ['apiKey'],
  reloadTiers: { endpoint: 'L1', 'advancedTuning.timeoutMs': 'L0' },
  uiGroups: [
    { id: 'general', title: '常规设置', order: 1 },
    { id: 'tuning', title: '性能调优', order: 2, advanced: true },
  ],
  uiActions: [],
  uiPresets: [],
}

const STUB_RPC_CLIENT: ControlPlaneRpcClient = {
  call: async (rpcKey) => {
    if (rpcKey === 'secrets/listKeys') {
      return { keys: [] } as never
    }
    return {} as never
  },
  getAuthStatus: async () => ({
    authMode: 'both',
    isBootstrapPending: false,
    isAuthenticated: true,
    principal: { id: 'u-1', username: 'owner', role: 'owner', authMode: 'cookie' },
  }),
  login: async () => ({
    principal: { id: 'u-1', username: 'owner', role: 'owner', authMode: 'cookie' },
  }),
  logout: async () => undefined,
  getManifest: async () => ({
    apiVersion: 1,
    serverEpoch: 'e-1',
    clientBuildHash: 'h-1',
    principalRole: 'owner',
    methods: [],
    slots: [],
    mcpApps: [],
  }),
}

interface MockObserverInstance {
  readonly callback: IntersectionObserverCallback
  readonly elements: Element[]
}

function installMockIntersectionObserver(): MockObserverInstance[] {
  const instances: MockObserverInstance[] = []
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null
    readonly rootMargin = '0px'
    readonly thresholds = [MOCK_OBSERVER_THRESHOLD]
    readonly elements: Element[] = []
    constructor(callback: IntersectionObserverCallback) {
      instances.push({ callback, elements: this.elements })
    }
    observe(element: Element): void {
      this.elements.push(element)
    }
    unobserve(): void {
      // No-op in unit test double.
    }
    disconnect(): void {
      // No-op in unit test double.
    }
    takeRecords(): IntersectionObserverEntry[] {
      return []
    }
  }
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
  return instances
}

function JumpDialogHarness() {
  const [isOpen, setIsOpen] = useState(true)
  const [isDiscarded, setIsDiscarded] = useState(false)
  const [value, setValue] = useState<Record<string, unknown>>({
    advancedTuning: { timeoutMs: 8000 },
  })
  const [locateRequest, setLocateRequest] = useState<SchemaFormLocateRequest | null>(null)
  const changes = computeSchemaDraftChanges({
    baseline: { advancedTuning: { timeoutMs: 5000 } },
    draft: value,
    projectedSchema: SAMPLE_SCHEMA,
    onLocateField: (target) => {
      setLocateRequest({
        nonce: INITIAL_LOCATE_NONCE,
        kind: 'field',
        targetId: target.dottedPath,
        groupId: target.groupId,
        isAdvanced: target.isAdvanced,
      })
    },
  })

  return (
    <div>
      <span data-testid="discard-state">{String(isDiscarded)}</span>
      <SchemaForm
        projectedSchema={SAMPLE_SCHEMA}
        value={value}
        onChange={setValue}
        rpcClient={STUB_RPC_CLIENT}
        locateRequest={locateRequest}
      />
      <UnsavedDraftLeaveDialog
        isOpen={isOpen}
        fallbackLabel="测试插件"
        drafts={{
          'plugin-config:demo': {
            sourceId: 'plugin-config:demo',
            label: '测试插件',
            changes,
          },
        }}
        onCancel={() => setIsOpen(false)}
        onConfirm={() => {
          setIsDiscarded(true)
          setIsOpen(false)
        }}
      />
    </div>
  )
}

function DirtyRegistrationProbe(props: { readonly sourceId: string; readonly label: string }) {
  useUnsavedDraftRegistration({
    sourceId: props.sourceId,
    label: props.label,
    isDirty: true,
    changes: [{ id: `${props.sourceId}-f1`, label: '字段' }],
  })
  return null
}

function DockHarness(props: { readonly onSave: () => void; readonly onPreview: () => void }) {
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const [value, setValue] = useState<Record<string, unknown>>({})
  const [locateRequest, setLocateRequest] = useState<SchemaFormLocateRequest | null>(null)
  const sections = extractSchemaOutlineSections(SAMPLE_SCHEMA)
  return (
    <main>
      <div ref={toolbarRef} data-testid="top-toolbar" />
      <SchemaForm
        projectedSchema={SAMPLE_SCHEMA}
        value={value}
        onChange={setValue}
        rpcClient={STUB_RPC_CLIENT}
        locateRequest={locateRequest}
      />
      <StudioFloatingDock
        toolbarAnchorRef={toolbarRef}
        isDirty
        onSave={props.onSave}
        onPreview={props.onPreview}
        impactResult={{
          isApplied: false,
          level: 'L1',
          isRestartRequired: false,
          changedPointers: ['/endpoint'],
        }}
        sections={sections}
        estimatedFieldCount={LONG_FORM_ESTIMATED_FIELD_COUNT}
        onSelectSection={(section) => {
          setLocateRequest({
            nonce: OUTLINE_LOCATE_NONCE,
            kind: 'section',
            targetId: section.id,
            isAdvanced: section.isAdvanced,
          })
        }}
      />
    </main>
  )
}

afterEach(() => {
  cleanup()
  useStudioStore.getState().clearAllUnsavedDrafts()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Unsaved-draft diff & single-click jump', () => {
  it('computes schema-aware diffs with boolean labels, secret masking, nested fields, extra keys, and JSON errors', () => {
    const locateField = vi.fn()
    const locateJson = vi.fn()

    const changes = computeSchemaDraftChanges({
      baseline: {
        enabledFlag: false,
        endpoint: 'https://a.io',
        apiKey: TEST_SECRET_TOKEN_OLD,
        tags: ['one'],
        advancedTuning: { timeoutMs: 5000 },
      },
      draft: {
        enabledFlag: true,
        endpoint: 'https://b.io',
        apiKey: TEST_SECRET_TOKEN_NEW,
        tags: ['one', 'two'],
        advancedTuning: { timeoutMs: 8000 },
        extraRawKey: 'custom',
      },
      projectedSchema: SAMPLE_SCHEMA,
      jsonParseError: 'Unexpected token }',
      onLocateField: locateField,
      onLocateJson: locateJson,
    })

    const byId = new Map(changes.map((item) => [item.id, item]))
    expect(byId.get('__json_error__')?.summary).toBe('存在语法错误，尚未解析')
    expect(byId.get('enabledFlag')?.summary).toBe('已关闭 → 已开启')
    expect(byId.get('endpoint')?.summary).toBe('https://a.io → https://b.io')
    expect(byId.get('apiKey')?.summary).toBe('密钥配置已变更')
    expect(byId.get('tags')?.summary).toBe('共 2 项（已修改）')
    expect(byId.get('advancedTuning.timeoutMs')).toMatchObject({
      label: '请求超时 (ms)',
      sectionTitle: '性能调优',
      summary: '5000 → 8000',
    })
    expect(byId.get('extraRawKey')?.label).toBe('extraRawKey')

    byId.get('advancedTuning.timeoutMs')?.onLocate?.()
    expect(locateField).toHaveBeenCalledWith({
      dottedPath: 'advancedTuning.timeoutMs',
      groupId: 'tuning',
      isAdvanced: true,
    })
    byId.get('__json_error__')?.onLocate?.()
    byId.get('extraRawKey')?.onLocate?.()
    expect(locateJson).toHaveBeenCalledTimes(2)
  })

  it('closes UnsavedDraftLeaveDialog without discarding and auto-expands advanced SchemaForm field on single click', async () => {
    vi.useFakeTimers()
    const scrollIntoViewMock = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoViewMock

    const { container } = render(<JumpDialogHarness />)
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    expect(screen.getByTestId('unsaved-draft-change-list')).toBeTruthy()

    const advancedItem = screen.getByTestId('unsaved-change-item-advancedTuning.timeoutMs')
    fireEvent.click(advancedItem)

    // Dialog closes without discarding.
    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()
    expect(screen.getByTestId('discard-state').textContent).toBe('false')

    await act(async () => {
      vi.advanceTimersByTime(LOCATE_TIMER_ADVANCE_MS)
    })

    // Advanced section auto-expanded and input focused.
    const timeoutWrapper = container.querySelector('[data-field-path="advancedTuning.timeoutMs"]')
    const timeoutInput = timeoutWrapper?.querySelector('input') as HTMLInputElement | null
    expect(timeoutWrapper?.classList.contains('studio-locate-pulse')).toBe(true)
    expect(document.activeElement).toBe(timeoutInput)
    expect(scrollIntoViewMock).toHaveBeenCalled()
  })

  it('isolates keyed unsavedDrafts per source on unmount and clears all on clearAllUnsavedDrafts / setUnsavedDraft(false)', () => {
    const store = createStudioStore()
    store.getState().upsertUnsavedDraft({
      sourceId: 'tab-a',
      label: '插件 A',
      changes: [{ id: 'a1', label: '字段 A' }],
    })
    store.getState().upsertUnsavedDraft({
      sourceId: 'tab-b',
      label: '插件 B',
      changes: [{ id: 'b1', label: '字段 B' }],
    })

    expect(store.getState().hasUnsavedDraft).toBe(true)
    expect(Object.keys(store.getState().unsavedDrafts)).toEqual(['tab-a', 'tab-b'])

    store.getState().removeUnsavedDraft('tab-b')
    expect(store.getState().hasUnsavedDraft).toBe(true)
    expect(store.getState().unsavedDraftLabel).toBe('插件 A')

    store.getState().setUnsavedDraft(true, '旧编辑器')
    expect(store.getState().unsavedDrafts.__legacy__?.label).toBe('旧编辑器')

    store.getState().clearAllUnsavedDrafts()
    expect(store.getState().hasUnsavedDraft).toBe(false)
    expect(store.getState().unsavedDrafts).toEqual({})

    // Verify unmount cleanup via hook removes only its own sourceId.
    const firstMount = render(<DirtyRegistrationProbe sourceId="mount-1" label="源 1" />)
    const secondMount = render(<DirtyRegistrationProbe sourceId="mount-2" label="源 2" />)
    expect(Object.keys(useStudioStore.getState().unsavedDrafts)).toEqual(['mount-1', 'mount-2'])

    secondMount.unmount()
    expect(Object.keys(useStudioStore.getState().unsavedDrafts)).toEqual(['mount-1'])

    useStudioStore.getState().setUnsavedDraft(false)
    expect(useStudioStore.getState().hasUnsavedDraft).toBe(false)
    firstMount.unmount()
  })
})

describe('StudioFloatingDock', () => {
  it('reveals Save & Preview when top toolbar leaves view, opens popover on the right, and jumps to advanced outline section', async () => {
    vi.useFakeTimers()
    const observerInstances = installMockIntersectionObserver()
    const onSave = vi.fn()
    const onPreview = vi.fn()
    Element.prototype.scrollIntoView = vi.fn()

    const { container } = render(<DockHarness onSave={onSave} onPreview={onPreview} />)

    // Before toolbar leaves view, Save/Preview buttons are hidden while Outline is visible (long form).
    expect(screen.queryByTestId('floating-dock-save')).toBeNull()
    expect(screen.getByTestId('floating-dock-outline')).toBeTruthy()

    // Trigger IntersectionObserver: top toolbar scrolled out of view.
    await act(async () => {
      for (const instance of observerInstances) {
        instance.callback(
          [{ isIntersecting: false } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        )
      }
    })

    const saveButton = screen.getByTestId('floating-dock-save')
    const previewButton = screen.getByTestId('floating-dock-preview')
    expect(saveButton).toBeTruthy()
    expect(previewButton).toBeTruthy()

    // Clicking Preview invokes onPreview and renders the animated message card as the RIGHT sibling.
    fireEvent.click(previewButton)
    expect(onPreview).toHaveBeenCalledTimes(1)
    const popover = screen.getByTestId('floating-dock-popover')
    const dockRoot = screen.getByTestId('floating-dock')
    expect(dockRoot.children.length).toBe(2)
    expect(dockRoot.children[1]).toBe(popover)
    expect(popover.textContent).toContain('L1')

    // Clicking Save invokes onSave.
    fireEvent.click(saveButton)
    expect(onSave).toHaveBeenCalledTimes(1)

    // Clicking Outline lists sections including the advanced section card, and clicking jumps to it.
    fireEvent.click(screen.getByTestId('floating-dock-outline'))
    const advancedSectionButton = screen.getByTestId('floating-outline-item-tuning-adv')
    expect(advancedSectionButton.textContent).toContain('高级')
    fireEvent.click(advancedSectionButton)

    await act(async () => {
      vi.advanceTimersByTime(LOCATE_TIMER_ADVANCE_MS)
    })

    const advancedSectionElement = container.querySelector('[data-schema-section="tuning-adv"]')
    expect(advancedSectionElement?.classList.contains('studio-locate-pulse')).toBe(true)

    const findActivePopover = (): HTMLElement | null =>
      document.querySelector('[data-testid="floating-dock-popover"]:not([inert])')

    // Persistent 分区目录: remains open after selecting a section and ignores outside mousedown.
    expect(findActivePopover()?.textContent).toContain('分区目录')
    fireEvent.mouseDown(document.body)
    expect(findActivePopover()?.textContent).toContain('分区目录')

    // Explicit close button dismisses the outline popover.
    const activeOutlinePopover = findActivePopover()
    if (!activeOutlinePopover) throw new Error('Expected active outline popover')
    fireEvent.click(within(activeOutlinePopover).getByTestId('floating-dock-popover-close'))
    expect(findActivePopover()).toBeNull()

    // Re-open outline popover and verify Escape key dismisses it cleanly.
    fireEvent.click(screen.getByTestId('floating-dock-outline'))
    expect(findActivePopover()?.textContent).toContain('分区目录')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(findActivePopover()).toBeNull()
  })

  it('treats sparse defaults, pruned nested clears, empty optional strings, and reordered keys as semantically clean', () => {
    const sparseBaseline: Record<string, unknown> = {}
    const defaultMaterializedDraft: Record<string, unknown> = {
      endpoint: 'https://example.com',
      enabledFlag: false,
      advancedTuning: { timeoutMs: 5000 },
    }
    expect(
      computeSchemaDraftChanges({
        baseline: sparseBaseline,
        draft: defaultMaterializedDraft,
        projectedSchema: SAMPLE_SCHEMA,
      }),
    ).toEqual([])
    expect(
      arePluginConfigsSemanticallyEqual({
        baseline: sparseBaseline,
        draft: defaultMaterializedDraft,
        projectedSchema: SAMPLE_SCHEMA,
      }),
    ).toBe(true)

    // Nested optional field set & cleared prunes empty parent object shell.
    const optionalNestedSchema: ControlPlaneProjectedConfigSchema = {
      jsonSchema: {
        type: 'object',
        properties: {
          optionalNote: { type: 'string', title: '备注' },
          advancedTuning: {
            type: 'object',
            title: '高级调优',
            properties: {
              customFlag: { type: 'string', title: '自定义标识' },
            },
          },
        },
      },
      secretPaths: [],
      reloadTiers: {},
      uiGroups: [],
      uiActions: [],
      uiPresets: [],
    }
    const withNested = setNestedPathValue({}, ['advancedTuning', 'customFlag'], 'alpha')
    const afterNestedClear = setNestedPathValue(
      withNested,
      ['advancedTuning', 'customFlag'],
      undefined,
    )
    expect(afterNestedClear).toEqual({})
    expect(
      arePluginConfigsSemanticallyEqual({
        baseline: {},
        draft: afterNestedClear,
        projectedSchema: optionalNestedSchema,
      }),
    ).toBe(true)

    // Optional empty string (undefined vs "") and key-order-permuted objects produce 0 diffs.
    expect(
      computeSchemaDraftChanges({
        baseline: { optionalNote: undefined, meta: { a: 1, b: 2 } },
        draft: { optionalNote: '', meta: { b: 2, a: 1 } },
        projectedSchema: optionalNestedSchema,
      }),
    ).toEqual([])
    expect(
      arePluginConfigsSemanticallyEqual({
        baseline: { optionalNote: undefined, meta: { a: 1, b: 2 } },
        draft: { optionalNote: '', meta: { b: 2, a: 1 } },
        projectedSchema: optionalNestedSchema,
      }),
    ).toBe(true)
  })

  it('treats masked secret and env descriptors as semantically equal to their reference tokens', () => {
    const nestedDraft = {
      apiKey: TEST_QQ_SECRET_REF_ONE,
      nested: { token: TEST_QQ_SECRET_REF_ONE },
      items: [TEST_QQ_SECRET_REF_ONE],
    }
    const nestedMaskedBaseline = {
      apiKey: TEST_QQ_MASKED_SECRET_ONE,
      nested: { token: TEST_QQ_MASKED_SECRET_ONE },
      items: [TEST_QQ_MASKED_SECRET_ONE],
    }
    expect(
      computeSchemaDraftChanges({
        baseline: nestedMaskedBaseline,
        draft: nestedDraft,
        projectedSchema: SAMPLE_SCHEMA,
      }),
    ).toEqual([])
    expect(
      arePluginConfigsSemanticallyEqual({
        baseline: nestedMaskedBaseline,
        draft: nestedDraft,
        projectedSchema: SAMPLE_SCHEMA,
      }),
    ).toBe(true)

    expect(
      computeSchemaDraftChanges({
        baseline: { apiKey: TEST_QQ_MASKED_ENV, extra: { envSecret: TEST_QQ_MASKED_ENV } },
        draft: { apiKey: TEST_QQ_ENV_REF, extra: { envSecret: TEST_QQ_ENV_REF } },
        projectedSchema: SAMPLE_SCHEMA,
      }),
    ).toEqual([])

    const rotatedSecretDiff = computeSchemaDraftChanges({
      baseline: { apiKey: TEST_QQ_MASKED_SECRET_ONE },
      draft: { apiKey: TEST_QQ_SECRET_REF_TWO },
      projectedSchema: SAMPLE_SCHEMA,
    })
    expect(rotatedSecretDiff).toHaveLength(1)
    expect(rotatedSecretDiff[0]?.summary).toBe('密钥配置已变更')
  })

  it('clears JsoncEditor dirty state on A -> B -> A revert and keeps summary-only edits clean', async () => {
    render(
      <JsoncEditor
        snapshot={{
          rev: 1,
          snapshotHash: 'snap-1',
          rawJsonc: '{\n  "runtime": { "log": { "level": "info" } }\n}',
          data: { runtime: { log: { level: 'info' } } },
          secretKeys: [],
        }}
      />,
    )

    // Summary-only note edit never marks the editor dirty.
    const summaryInput = screen.getByLabelText('修订摘要')
    fireEvent.change(summaryInput, { target: { value: '只是改一下修改说明' } })
    expect(screen.queryByText('未保存草稿')).toBeNull()
    expect(useStudioStore.getState().unsavedDrafts[JSONC_SOURCE_ID]).toBeUndefined()

    // Form edit A -> B marks dirty; reverting B -> A clears dirty indicator and registry entry.
    const logSelect = screen.getByLabelText('runtime.log.level')
    selectStudioOption(logSelect, 'debug')
    expect(screen.getByText('未保存草稿')).toBeTruthy()
    expect(useStudioStore.getState().unsavedDrafts[JSONC_SOURCE_ID]).toBeDefined()

    selectStudioOption(logSelect, 'info')
    expect(screen.queryByText('未保存草稿')).toBeNull()
    expect(useStudioStore.getState().unsavedDrafts[JSONC_SOURCE_ID]).toBeUndefined()
  })
})

function createMockDomRect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height } as DOMRect
}

function createScrollContainerFixture() {
  const outerWrapper = document.createElement('div')
  outerWrapper.style.overflowY = 'hidden'
  outerWrapper.scrollTop = 0

  const mainRoot = document.createElement('main')
  mainRoot.style.overflowY = 'auto'
  Object.defineProperty(mainRoot, 'clientHeight', {
    configurable: true,
    value: MOCK_MAIN_CLIENT_HEIGHT_PX,
  })
  Object.defineProperty(mainRoot, 'scrollHeight', {
    configurable: true,
    value: MOCK_MAIN_SCROLL_HEIGHT_PX,
  })
  mainRoot.scrollTop = MOCK_MAIN_INITIAL_SCROLL_TOP_PX
  const scrollToMock = vi.fn((options?: ScrollToOptions) => {
    if (typeof options?.top === 'number') mainRoot.scrollTop = options.top
  })
  Object.defineProperty(mainRoot, 'scrollTo', {
    configurable: true,
    value: scrollToMock,
  })
  mainRoot.getBoundingClientRect = () => createMockDomRect(0, MOCK_MAIN_CLIENT_HEIGHT_PX)

  const sectionElement = document.createElement('div')
  sectionElement.getBoundingClientRect = () =>
    createMockDomRect(MOCK_SECTION_TOP_PX, MOCK_SECTION_HEIGHT_PX)

  const fieldElement = document.createElement('div')
  fieldElement.getBoundingClientRect = () =>
    createMockDomRect(MOCK_FIELD_TOP_PX, MOCK_FIELD_HEIGHT_PX)

  mainRoot.append(sectionElement, fieldElement)
  outerWrapper.append(mainRoot)
  document.body.append(outerWrapper)
  return { outerWrapper, mainRoot, sectionElement, fieldElement, scrollToMock }
}

describe('highlightAndScrollElement scroll isolation', () => {
  it('scrolls only the nearest explicit scroll root (<main>) and leaves outer wrapper scrollTop at 0', () => {
    vi.useFakeTimers()
    const scrollIntoViewMock = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoViewMock
    const { outerWrapper, mainRoot, sectionElement, fieldElement, scrollToMock } =
      createScrollContainerFixture()

    try {
      highlightAndScrollElement(sectionElement, { shouldFocus: false, align: 'start' })
      expect(scrollIntoViewMock).not.toHaveBeenCalled()
      expect(scrollToMock).toHaveBeenLastCalledWith({
        top: EXPECTED_SECTION_SCROLL_TOP_PX,
        behavior: 'smooth',
      })
      expect(mainRoot.scrollTop).toBe(EXPECTED_SECTION_SCROLL_TOP_PX)
      expect(outerWrapper.scrollTop).toBe(0)

      mainRoot.scrollTop = MOCK_MAIN_INITIAL_SCROLL_TOP_PX
      highlightAndScrollElement(fieldElement, { shouldFocus: false, align: 'center' })
      expect(scrollIntoViewMock).not.toHaveBeenCalled()
      expect(scrollToMock).toHaveBeenLastCalledWith({
        top: EXPECTED_FIELD_SCROLL_TOP_PX,
        behavior: 'smooth',
      })
      expect(mainRoot.scrollTop).toBe(EXPECTED_FIELD_SCROLL_TOP_PX)
      expect(outerWrapper.scrollTop).toBe(0)
    } finally {
      outerWrapper.remove()
    }
  })
})
