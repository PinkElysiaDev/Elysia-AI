// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Search } from 'lucide-react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandPalette } from '../src/components/CommandPalette.tsx'
import { ConfirmDialog } from '../src/components/ConfirmDialog.tsx'
import {
  CelestialFiligreeDivider,
  CelestialStarIcon,
  CrossedLatticeWatermark,
  SeraphimWatermark,
  STUDIO_PAGE_MAX_WIDTH_CLASS,
  StudioBadge,
  StudioButton,
  StudioCheckbox,
  StudioInput,
  StudioModal,
  StudioPageContainer,
  StudioPageHeader,
  StudioSectionCard,
  StudioSelect,
  StudioSettingRow,
  StudioSlider,
  StudioSwitch,
  StudioTable,
  StudioTableBody,
  StudioTableCell,
  StudioTableHead,
  StudioTableHeaderCell,
  StudioTableRow,
  StudioTabStrip,
  StudioTextarea,
} from '../src/components/ui/index.ts'
import { PluginStatusLogo, resolvePluginIcon } from '../src/lib/plugin-icons.tsx'
import { selectStudioOption } from './_helpers/studio-select-test-utils.ts'

const NOOP = (): void => undefined

function expectOverlayBackdropClasses(
  dialogElement: HTMLElement,
  expectedClasses: readonly string[],
  forbiddenClasses: readonly string[] = [],
): void {
  const backdropClassName = dialogElement.parentElement?.className ?? ''
  for (const expectedClass of expectedClasses) {
    expect(backdropClassName).toContain(expectedClass)
  }
  for (const forbiddenClass of forbiddenClasses) {
    expect(backdropClassName).not.toContain(forbiddenClass)
  }
}

afterEach(() => {
  cleanup()
})

describe('Columbina motifs & watermarks', () => {
  it('renders CelestialStarIcon with requested pixel dimensions', () => {
    const { container } = render(<CelestialStarIcon sizePx={16} className="extra-star" />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('width')).toBe('16')
    expect(svg?.getAttribute('height')).toBe('16')
    expect(svg?.classList.contains('extra-star')).toBe(true)
  })

  it('renders CelestialFiligreeDivider with and without centered lunar star', () => {
    const { container: withStar } = render(<CelestialFiligreeDivider />)
    expect(withStar.querySelector('svg')).not.toBeNull()

    const { container: withoutStar } = render(<CelestialFiligreeDivider hasStar={false} />)
    expect(withoutStar.querySelector('svg')).toBeNull()
    expect(withoutStar.querySelector('.studio-filigree-rule')).not.toBeNull()
  })

  it('renders SeraphimWatermark in center and header variants without pointer interception', () => {
    const { container: center } = render(<SeraphimWatermark />)
    expect(center.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
    expect(center.firstElementChild?.className).toContain('pointer-events-none')
    expect(center.querySelector('svg')).not.toBeNull()

    const { container: header } = render(<SeraphimWatermark variant="header" />)
    expect(header.firstElementChild?.className).toContain('-right-8')
    expect(header.querySelector('svg')).not.toBeNull()
  })

  it('weaves SeraphimWatermark into CrossedLatticeWatermark by default', () => {
    const { container: withSeraphim } = render(<CrossedLatticeWatermark hasAura />)
    expect(withSeraphim.querySelector('.studio-aura')).not.toBeNull()
    expect(withSeraphim.querySelector('.studio-lattice')).not.toBeNull()
    expect(withSeraphim.querySelector('svg')).not.toBeNull()

    const { container: withoutSeraphim } = render(<CrossedLatticeWatermark hasSeraphim={false} />)
    expect(withoutSeraphim.querySelector('.studio-lattice')).not.toBeNull()
    expect(withoutSeraphim.querySelector('svg')).toBeNull()
  })
})

function SwitchHarness() {
  const [isEnabled, setIsEnabled] = useState(false)
  return (
    <StudioSwitch
      isChecked={isEnabled}
      onCheckedChange={setIsEnabled}
      ariaLabel="启用夜咏模式"
      testId="night-switch"
    />
  )
}

function CheckboxHarness() {
  const [isChecked, setIsChecked] = useState(false)
  return (
    <StudioCheckbox
      isChecked={isChecked}
      onCheckedChange={setIsChecked}
      label="同步霜月缓存"
      description="在启动时预先加载本地配置"
    />
  )
}

function SliderHarness() {
  const [value, setValue] = useState(50)
  return (
    <StudioSlider
      value={value}
      min={10}
      max={100}
      step={5}
      unit="%"
      ariaLabel="亮度"
      testId="brightness-slider"
      onChange={setValue}
    />
  )
}

describe('StudioSwitch', () => {
  it('toggles checked state and exposes role=switch semantics', () => {
    render(<SwitchHarness />)
    const toggle = screen.getByRole('switch', { name: '启用夜咏模式' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.getAttribute('data-state')).toBe('unchecked')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.getAttribute('data-state')).toBe('checked')
  })

  it('ignores clicks when disabled', () => {
    const onCheckedChange = vi.fn()
    render(
      <StudioSwitch
        isChecked
        disabled
        size="sm"
        ariaLabel="禁用开关"
        onCheckedChange={onCheckedChange}
      />,
    )
    fireEvent.click(screen.getByRole('switch', { name: '禁用开关' }))
    expect(onCheckedChange).not.toHaveBeenCalled()
  })
})

describe('StudioCheckbox', () => {
  it('renders native accessible checkbox with label and description', () => {
    render(<CheckboxHarness />)
    const checkbox = screen.getByRole('checkbox', { name: /同步霜月缓存/ }) as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    expect(screen.getByText('在启动时预先加载本地配置')).toBeTruthy()

    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)
  })
})

describe('StudioSelect', () => {
  it('renders a custom Columbina combobox with portaled listbox, optgroup headers, and zero native select', async () => {
    const onChange = vi.fn()
    const onValueChange = vi.fn()
    render(
      <StudioSelect
        aria-label="选择模型"
        defaultValue="lunar"
        size="sm"
        isMono
        testId="model-select"
        onChange={onChange}
        onValueChange={onValueChange}
      >
        <optgroup label="推荐">
          <option value="lunar">lunar-v2</option>
          <option value="seraph">seraph-v3</option>
        </optgroup>
      </StudioSelect>,
    )

    expect(document.querySelector('select')).toBeNull()
    const trigger = screen.getByLabelText('选择模型') as HTMLButtonElement
    expect(trigger.getAttribute('role')).toBe('combobox')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.value).toBe('lunar')
    expect(trigger.textContent).toContain('lunar-v2')
    expect(trigger.className).toContain('studio-select')
    expect(trigger.className).toContain('studio-mono')
    expect(trigger.className).toContain('h-8')

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const listbox = await screen.findByRole('listbox')
    expect(listbox.textContent).toContain('推荐')
    expect(listbox.querySelector('[role="presentation"]')?.textContent).toBe('推荐')

    selectStudioOption(trigger, 'seraph')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onValueChange).toHaveBeenCalledWith('seraph')
    expect(trigger.value).toBe('seraph')
    expect(trigger.textContent).toContain('seraph-v3')
  })

  it('supports keyboard ArrowDown + Enter navigation and Escape dismissal', async () => {
    const onValueChange = vi.fn()
    render(
      <StudioSelect aria-label="键盘选择" defaultValue="alpha" onValueChange={onValueChange}>
        <option value="alpha">Alpha</option>
        <option value="beta">Beta</option>
        <option value="gamma">Gamma</option>
      </StudioSelect>,
    )

    const trigger = screen.getByLabelText('键盘选择') as HTMLButtonElement
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    expect(onValueChange).toHaveBeenCalledWith('beta')
    expect(trigger.value).toBe('beta')

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
  })

  it('renders an inline search input when option count exceeds 10 and filters matches', async () => {
    const manyOptions = Array.from({ length: 12 }, (_, index) => ({
      value: `opt-${String(index + 1)}`,
      label: index === 10 ? 'Columbina Special' : `选项 ${String(index + 1)}`,
      badge: index === 10 ? 'VIP' : undefined,
    }))
    const onValueChange = vi.fn()
    render(
      <StudioSelect
        aria-label="大量选项"
        options={manyOptions}
        defaultValue="opt-1"
        onValueChange={onValueChange}
      />,
    )

    const trigger = screen.getByLabelText('大量选项') as HTMLButtonElement
    fireEvent.click(trigger)
    const searchInput = await screen.findByLabelText('筛选下拉选项')
    fireEvent.change(searchInput, { target: { value: 'columbina' } })
    await waitFor(() => {
      const renderedOptions = screen.getAllByRole('option')
      expect(renderedOptions).toHaveLength(1)
      expect(renderedOptions[0]?.getAttribute('data-value')).toBe('opt-11')
    })

    fireEvent.keyDown(searchInput, { key: 'Enter' })
    expect(onValueChange).toHaveBeenCalledWith('opt-11')
    expect(trigger.value).toBe('opt-11')
  })
})

describe('StudioSlider', () => {
  it('syncs range slider and number readout while clamping bounds', () => {
    render(<SliderHarness />)
    const slider = screen.getByRole('slider', { name: '亮度' }) as HTMLInputElement
    const numberInput = screen.getByRole('spinbutton', { name: '亮度 数值' }) as HTMLInputElement

    expect(slider.value).toBe('50')
    expect(numberInput.value).toBe('50')
    expect(screen.getByText('%')).toBeTruthy()
    expect(slider.style.getPropertyValue('--studio-range-pct')).toBe('44.44%')

    fireEvent.change(slider, { target: { value: '80' } })
    expect(numberInput.value).toBe('80')

    fireEvent.change(numberInput, { target: { value: '999' } })
    expect(slider.value).toBe('100')
    expect(numberInput.value).toBe('100')

    fireEvent.change(numberInput, { target: { value: '-50' } })
    expect(slider.value).toBe('10')

    fireEvent.change(numberInput, { target: { value: 'abc' } })
    expect(slider.value).toBe('10')
  })
})

describe('StudioInput, StudioTextarea, StudioBadge & StudioButton', () => {
  it('renders StudioInput with icon and trailing slot and StudioTextarea', () => {
    render(
      <>
        <StudioInput
          icon={Search}
          trailing={<span>⌘K</span>}
          aria-label="搜索"
          placeholder="检索插件"
        />
        <StudioTextarea aria-label="备注" isMono defaultValue="nocturne" />
      </>,
    )

    const input = screen.getByLabelText('搜索')
    expect(input.className).toContain('pl-9')
    expect(input.className).toContain('pr-9')
    expect(screen.getByText('⌘K')).toBeTruthy()

    const textarea = screen.getByLabelText('备注') as HTMLTextAreaElement
    expect(textarea.value).toBe('nocturne')
    expect(textarea.className).toContain('studio-mono')
  })

  it('renders StudioBadge tones and StudioButton crest variant', () => {
    const { container } = render(
      <>
        <StudioBadge tone="gilt" hasStar>
          典藏
        </StudioBadge>
        <StudioBadge tone="ok" hasDot isBreathing>
          在线
        </StudioBadge>
        <StudioButton variant="crest">连接控制台</StudioButton>
      </>,
    )

    expect(screen.getByText('典藏').getAttribute('data-tone')).toBe('gilt')
    expect(container.querySelector('svg')).not.toBeNull()
    expect(screen.getByText('在线').querySelector('[data-tone="ok"]')).not.toBeNull()
    const button = screen.getByRole('button', { name: '连接控制台' })
    expect(button.className).toContain('--studio-crest-solid')
  })
})

describe('StudioPageLayout & StudioTable', () => {
  it('renders centered page container, header, section card and inline/stacked rows', () => {
    render(
      <StudioPageContainer hasWatermark testId="page-root">
        <StudioPageHeader
          title="空月配置"
          subtitle="统一调控参数"
          badge={<StudioBadge tone="accent">v2</StudioBadge>}
          actions={<StudioButton>保存</StudioButton>}
        />
        <StudioSectionCard title="外观" isDivided>
          <StudioSettingRow label="主题" htmlFor="theme-select" description="切换昼夜色调">
            <StudioSelect id="theme-select" defaultValue="dark">
              <option value="dark">空月夜咏</option>
              <option value="light">霜月白羽</option>
            </StudioSelect>
          </StudioSettingRow>
          <StudioSettingRow label="自定义脚本" layout="stacked" description="全宽编辑区">
            <StudioTextarea aria-label="自定义脚本" />
          </StudioSettingRow>
        </StudioSectionCard>
      </StudioPageContainer>,
    )

    const root = screen.getByTestId('page-root')
    expect(root.className).toContain(STUDIO_PAGE_MAX_WIDTH_CLASS)
    expect(screen.getByRole('heading', { level: 1, name: '空月配置' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2, name: '外观' })).toBeTruthy()
    expect(screen.getByLabelText('主题')).toBeTruthy()
    expect(screen.getByLabelText('自定义脚本')).toBeTruthy()
  })

  it('renders StudioTable structure cleanly', () => {
    render(
      <StudioTable aria-label="插件列表">
        <StudioTableHead>
          <StudioTableRow>
            <StudioTableHeaderCell>名称</StudioTableHeaderCell>
            <StudioTableHeaderCell>状态</StudioTableHeaderCell>
          </StudioTableRow>
        </StudioTableHead>
        <StudioTableBody>
          <StudioTableRow isInteractive>
            <StudioTableCell>columbina-core</StudioTableCell>
            <StudioTableCell>就绪</StudioTableCell>
          </StudioTableRow>
        </StudioTableBody>
      </StudioTable>,
    )

    expect(screen.getByRole('table', { name: '插件列表' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '名称' })).toBeTruthy()
    expect(screen.getByRole('cell', { name: 'columbina-core' })).toBeTruthy()
  })
})

describe('UI kit geometry fixes', () => {
  it('prevents spurious vertical scrollbars on StudioTabStrip and anchors underline at bottom-0', () => {
    render(
      <StudioTabStrip
        ariaLabel="工作台标签"
        layoutGroupId="test-strip"
        activeId="overview"
        onSelect={NOOP}
        items={[
          { id: 'overview', label: '概览' },
          { id: 'logs', label: '日志' },
        ]}
      />,
    )

    const tabList = screen.getByRole('tablist', { name: '工作台标签' })
    expect(tabList.className).toContain('overflow-x-auto')
    expect(tabList.className).toContain('overflow-y-hidden')
    expect(tabList.className).toContain('studio-scrollbar-none')

    const activeTab = screen.getByRole('tab', { name: '概览' })
    const underline = activeTab.querySelector('span')
    expect(underline).not.toBeNull()
    expect(underline?.className).toContain('bottom-0')
    expect(underline?.className).not.toContain('-bottom-px')
  })

  it('centers StudioModal with harmonized optical-horizon padding and omits empty body wrapper on ConfirmDialog', () => {
    const { rerender } = render(
      <ConfirmDialog
        isOpen
        title="卸载插件"
        description="确认移除当前配置实例？"
        onCancel={NOOP}
        onConfirm={NOOP}
      />,
    )

    const dialog = screen.getByTestId('studio-confirm-dialog')
    expect(dialog.className).toContain('my-auto')
    expectOverlayBackdropClasses(
      dialog,
      ['items-center', 'pb-[18vh]', 'sm:pb-[20vh]'],
      ['pt-[10vh]'],
    )
    expect(dialog.querySelector('.max-h-\\[68vh\\]')).toBeNull()

    rerender(
      <StudioModal isOpen title="详情弹窗" testId="modal-with-body" onClose={NOOP}>
        <p>正文内容</p>
      </StudioModal>,
    )

    const modalWithBody = screen.getByTestId('modal-with-body')
    expectOverlayBackdropClasses(modalWithBody, ['pb-[18vh]', 'sm:pb-[20vh]'])
    expect(modalWithBody.querySelector('.max-h-\\[68vh\\]')).not.toBeNull()
    expect(screen.getByText('正文内容')).toBeTruthy()

    rerender(
      <StudioModal isOpen size="lg" title="大型表单" testId="modal-large" onClose={NOOP}>
        <p>表单内容</p>
      </StudioModal>,
    )

    const largeModal = screen.getByTestId('modal-large')
    expectOverlayBackdropClasses(
      largeModal,
      ['items-center', 'pb-[6vh]', 'sm:pb-[8vh]'],
      ['pb-[18vh]'],
    )
    expect(largeModal.className).toContain('my-auto')
  })

  it('aligns CommandPalette overlay top edge at the upper-center optical horizon', () => {
    render(
      <CommandPalette
        isOpen
        onOpenChange={NOOP}
        actions={[{ id: 'home', label: '返回首页', section: '导航', onSelect: NOOP }]}
      />,
    )

    const paletteDialog = screen.getByRole('dialog', { name: '全局命令面板' })
    expectOverlayBackdropClasses(
      paletteDialog,
      ['items-start', 'overflow-y-auto', 'pt-[25vh]'],
      ['pt-[14vh]'],
    )
  })
})

describe('Plugin semantic icon & status logo system', () => {
  it('assigns distinct closed-silhouette icons across official plugins', () => {
    const officialPackages = [
      '@elysia-ai/plugin-runtime',
      '@elysia-ai/plugin-database',
      '@elysia-ai/plugin-webui',
      '@elysia-ai/plugin-llm',
      '@elysia-ai/plugin-memory',
      '@elysia-ai/plugin-agent',
      '@elysia-ai/plugin-bot-agent',
      '@elysia-ai/plugin-tools-core',
      '@elysia-ai/plugin-mcp',
      '@elysia-ai/plugin-adapter-qq',
      '@elysia-ai/plugin-adapter-onebot',
      '@elysia-ai/plugin-adapter-discord',
      '@elysia-ai/plugin-adapter-telegram',
      '@elysia-ai/plugin-adapter-lark',
      '@elysia-ai/plugin-adapter-satori',
      '@elysia-ai/plugin-adapter-bililive',
      '@elysia-ai/plugin-live2d',
      '@elysia-ai/plugin-tts',
      '@elysia-ai/plugin-audio',
      '@elysia-ai/plugin-jukebox',
      '@elysia-ai/plugin-live-studio',
    ]

    const resolvedIcons = officialPackages.map((packageName) => resolvePluginIcon(packageName))
    expect(new Set(resolvedIcons).size).toBe(officialPackages.length)

    expect(resolvePluginIcon('elysia-ai-plugin-discord-extra')).toBe(
      resolvePluginIcon('@elysia-ai/plugin-adapter-discord'),
    )
    expect(resolvePluginIcon('custom-unknown-pkg', 'streaming')).toBeTruthy()
  })

  it('switches PluginStatusLogo between hollow idle and emerald-filled ok states', () => {
    const { container, rerender } = render(
      <PluginStatusLogo packageName="@elysia-ai/plugin-database" tone="idle" />,
    )
    const idleLogo = container.querySelector('[data-logo-state]')
    expect(idleLogo?.getAttribute('data-logo-state')).toBe('hollow')
    expect(idleLogo?.querySelector('svg')).not.toBeNull()

    rerender(<PluginStatusLogo packageName="@elysia-ai/plugin-database" tone="ok" />)
    const okLogo = container.querySelector('[data-logo-state]')
    expect(okLogo?.getAttribute('data-logo-state')).toBe('filled-ok')

    rerender(<PluginStatusLogo packageName="@elysia-ai/plugin-database" tone="warn" />)
    expect(container.querySelector('[data-logo-state]')?.getAttribute('data-logo-state')).toBe(
      'filled-warn',
    )

    rerender(<PluginStatusLogo packageName="@elysia-ai/plugin-database" tone="danger" />)
    expect(container.querySelector('[data-logo-state]')?.getAttribute('data-logo-state')).toBe(
      'filled-danger',
    )

    rerender(
      <PluginStatusLogo
        packageName="@elysia-ai/plugin-database"
        iconDataUrl="data:image/png;base64,AAAA"
        tone="idle"
      />,
    )
    const idleImage = container.querySelector('img')
    expect(idleImage?.getAttribute('data-logo-state')).toBe('hollow')
    expect(idleImage?.className).toContain('grayscale')

    rerender(
      <PluginStatusLogo
        packageName="@elysia-ai/plugin-database"
        iconDataUrl="data:image/png;base64,AAAA"
        tone="ok"
      />,
    )
    const okImage = container.querySelector('img')
    expect(okImage?.getAttribute('data-logo-state')).toBe('filled-ok')
    expect(okImage?.className).toContain('ring-emerald-500/70')
  })
})
