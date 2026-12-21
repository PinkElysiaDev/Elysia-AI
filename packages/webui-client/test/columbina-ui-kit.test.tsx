// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Search } from 'lucide-react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  StudioTextarea,
} from '../src/components/ui/index.ts'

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
  it('preserves native select options and change events', () => {
    const onChange = vi.fn()
    render(
      <StudioSelect
        aria-label="选择模型"
        defaultValue="lunar"
        size="sm"
        isMono
        testId="model-select"
        onChange={onChange}
      >
        <optgroup label="推荐">
          <option value="lunar">lunar-v2</option>
          <option value="seraph">seraph-v3</option>
        </optgroup>
      </StudioSelect>,
    )

    const select = screen.getByLabelText('选择模型') as HTMLSelectElement
    expect(select.value).toBe('lunar')
    expect(select.className).toContain('studio-select')
    expect(select.className).toContain('studio-mono')
    expect(select.className).toContain('h-8')

    fireEvent.change(select, { target: { value: 'seraph' } })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(select.value).toBe('seraph')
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
