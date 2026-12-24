// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { FilterScopeVennDiagram } from '../src/components/filter/FilterScopeVennDiagram.tsx'
import { RuleExecutionSummary } from '../src/components/filter/RuleExecutionSummary.tsx'
import {
  createDraftLeafNode,
  createEditorGroupNode,
  type FilterEditorGroupNode,
  type FilterEditorLeafNode,
} from '../src/lib/filter-model.ts'
import { buildFilterVennModel, evaluateVennSamplePin } from '../src/lib/filter-venn-engine.ts'

const CLUSTER_LABEL_PLATFORM_BOT = '接入平台与 Bot'
const CLUSTER_LABEL_SCENE_SPACE = '会话场景与空间频道'
const CLUSTER_LABEL_USER_CONTENT = '用户身份权限与内容'
const GUILD_FIELD_LABEL = '空间 / 群组 ID'
const EXPECTED_LEGACY_OVERRIDE_COUNT = 2
const MOCK_SVG_WIDTH = 560
const MOCK_SVG_HEIGHT = 320
const MOCK_CENTER_X = 280
const MOCK_CENTER_Y = 162

function createEqLeaf(
  uid: string,
  field: FilterEditorLeafNode['field'],
  value: string | number | boolean,
): FilterEditorLeafNode {
  return { _uid: uid, op: 'eq', field, value, isDraft: false }
}

function createNeqLeaf(
  uid: string,
  field: FilterEditorLeafNode['field'],
  value: string,
): FilterEditorLeafNode {
  return { _uid: uid, op: 'neq', field, value, isDraft: false }
}

function createInLeaf(
  uid: string,
  field: FilterEditorLeafNode['field'],
  values: readonly string[],
): FilterEditorLeafNode {
  return { _uid: uid, op: 'in', field, values, isDraft: false }
}

function createNinLeaf(
  uid: string,
  field: FilterEditorLeafNode['field'],
  values: readonly string[],
): FilterEditorLeafNode {
  return { _uid: uid, op: 'nin', field, values, isDraft: false }
}

function createGroup(
  op: 'and' | 'or',
  children: readonly FilterEditorLeafNode[],
  isNegated = false,
): FilterEditorGroupNode {
  return {
    _uid: `grp_${op}_${String(children.length)}_${String(isNegated)}`,
    op,
    isNegated,
    children,
  }
}

function buildMaskPassMap(
  regions: readonly { readonly mask: number; readonly isPass: boolean }[],
): ReadonlyMap<number, boolean> {
  return new Map(regions.map((region) => [region.mask, region.isPass]))
}

afterEach(() => {
  cleanup()
})

describe('buildFilterVennModel truth-table engine', () => {
  it('models k = 0 unrestricted as a single passing universe region', () => {
    const emptyTree = createEditorGroupNode('and', [])
    const model = buildFilterVennModel(emptyTree, { isUnrestricted: true })

    expect(model.isUnrestricted).toBe(true)
    expect(model.circleCount).toBe(0)
    expect(model.regions).toHaveLength(1)
    expect(model.regions[0]?.regionKey).toBe('universe')
    expect(model.regions[0]?.isPass).toBe(true)
    expect(model.passRegionCount).toBe(1)
    expect(model.rejectRegionCount).toBe(0)
  })

  it('models k = 1 allowlist vs root-negated blocklist with exact 2 regions', () => {
    const singleLeaf = createEqLeaf('leaf_p', 'platform', 'discord')

    const allowModel = buildFilterVennModel(createGroup('and', [singleLeaf], false), {
      isUnrestricted: false,
    })
    const allowByMask = buildMaskPassMap(allowModel.regions)
    expect(allowModel.circleCount).toBe(1)
    expect(allowModel.regions).toHaveLength(2)
    expect(allowByMask.get(0b0)).toBe(false)
    expect(allowByMask.get(0b1)).toBe(true)

    const blockModel = buildFilterVennModel(createGroup('and', [singleLeaf], true), {
      isUnrestricted: false,
    })
    const blockByMask = buildMaskPassMap(blockModel.regions)
    expect(blockModel.circleCount).toBe(1)
    expect(blockModel.regions).toHaveLength(2)
    expect(blockByMask.get(0b0)).toBe(true)
    expect(blockByMask.get(0b1)).toBe(false)
  })

  it('models k = 2 AND, OR, and De Morgan root negation accurately', () => {
    const clauses = [
      createEqLeaf('leaf_a', 'platform', 'discord'),
      createEqLeaf('leaf_b', 'scene', 'channel'),
    ]

    const andModel = buildFilterVennModel(createGroup('and', clauses, false), {
      isUnrestricted: false,
    })
    expect(andModel.passRegionCount).toBe(1)
    expect(andModel.rejectRegionCount).toBe(3)
    expect(buildMaskPassMap(andModel.regions).get(0b11)).toBe(true)
    expect(buildMaskPassMap(andModel.regions).get(0b01)).toBe(false)
    expect(buildMaskPassMap(andModel.regions).get(0b10)).toBe(false)
    expect(buildMaskPassMap(andModel.regions).get(0b00)).toBe(false)

    const orModel = buildFilterVennModel(createGroup('or', clauses, false), {
      isUnrestricted: false,
    })
    expect(orModel.passRegionCount).toBe(3)
    expect(orModel.rejectRegionCount).toBe(1)
    expect(buildMaskPassMap(orModel.regions).get(0b00)).toBe(false)
    expect(buildMaskPassMap(orModel.regions).get(0b01)).toBe(true)
    expect(buildMaskPassMap(orModel.regions).get(0b10)).toBe(true)
    expect(buildMaskPassMap(orModel.regions).get(0b11)).toBe(true)

    const negatedAndModel = buildFilterVennModel(createGroup('and', clauses, true), {
      isUnrestricted: false,
    })
    expect(negatedAndModel.passRegionCount).toBe(3)
    expect(negatedAndModel.rejectRegionCount).toBe(1)
    expect(buildMaskPassMap(negatedAndModel.regions).get(0b11)).toBe(false)

    const negatedOrModel = buildFilterVennModel(createGroup('or', clauses, true), {
      isUnrestricted: false,
    })
    expect(negatedOrModel.passRegionCount).toBe(1)
    expect(negatedOrModel.rejectRegionCount).toBe(3)
    expect(buildMaskPassMap(negatedOrModel.regions).get(0b00)).toBe(true)
  })

  it('models k = 3 with exact 8-region truth table', () => {
    const clauses = [
      createEqLeaf('c1', 'platform', 'discord'),
      createEqLeaf('c2', 'guildId', '90001'),
      createEqLeaf('c3', 'userId', 'u_1'),
    ]

    const andModel = buildFilterVennModel(createGroup('and', clauses), { isUnrestricted: false })
    expect(andModel.circleCount).toBe(3)
    expect(andModel.regions).toHaveLength(8)
    for (let mask = 0; mask < 8; mask += 1) {
      expect(andModel.regions.find((region) => region.mask === mask)?.isPass).toBe(mask === 0b111)
    }

    const orModel = buildFilterVennModel(createGroup('or', clauses), { isUnrestricted: false })
    expect(orModel.regions).toHaveLength(8)
    for (let mask = 0; mask < 8; mask += 1) {
      expect(orModel.regions.find((region) => region.mask === mask)?.isPass).toBe(mask !== 0b000)
    }
  })

  it('clusters k >= 4 clauses into 3 semantic dimensions, supports custom-slice, evaluates sample pins, and flags strict-null neq/nin', () => {
    const clauses: readonly FilterEditorLeafNode[] = [
      createEqLeaf('f_plat', 'platform', 'discord'),
      createInLeaf('f_guild', 'guildId', ['90001', '90002']),
      createEqLeaf('f_scene', 'scene', 'channel'),
      createNinLeaf('f_thread', 'threadId', ['t-blocked']),
      createNeqLeaf('f_user', 'userId', 'u_banned'),
    ]
    const tree = createGroup('and', [...clauses, createDraftLeafNode()])

    const clusteredModel = buildFilterVennModel(tree, {
      isUnrestricted: false,
      projectionMode: 'orthogonal-clusters',
    })
    expect(clusteredModel.isClustered).toBe(true)
    expect(clusteredModel.circleCount).toBe(3)
    expect(clusteredModel.skippedDraftCount).toBe(1)
    expect(clusteredModel.circles.map((circle) => circle.id)).toEqual([
      'platform-bot',
      'scene-space',
      'user-content',
    ])
    expect(clusteredModel.circles.map((circle) => circle.shortLabel)).toEqual([
      CLUSTER_LABEL_PLATFORM_BOT,
      `${CLUSTER_LABEL_SCENE_SPACE} (3)`,
      CLUSTER_LABEL_USER_CONTENT,
    ])
    expect(clusteredModel.strictNullWarningFields).toContain('子话题')

    // Evaluate a passing sample with explicit threadId matching all 3 semantic clusters.
    const passingPin = evaluateVennSamplePin(clusteredModel, tree, {
      platform: 'discord',
      scene: 'channel',
      guildId: '90001',
      threadId: 't-allowed',
      userId: 'u_alice',
      isDirect: false,
    })
    expect(passingPin).toMatchObject({
      mask: 0b111,
      isPass: true,
      fullAstMatched: true,
    })

    // Strict-null behavior: missing threadId fails `nin`, dropping the scene-space cluster bit.
    const nullThreadPin = evaluateVennSamplePin(clusteredModel, tree, {
      platform: 'discord',
      scene: 'channel',
      guildId: '90001',
      userId: 'u_alice',
      isDirect: false,
    })
    expect(nullThreadPin).toMatchObject({
      mask: 0b101,
      isPass: false,
      fullAstMatched: false,
    })

    // Custom-slice mode projects chosen 2–3 clauses and discloses omitted sibling count.
    const customModel = buildFilterVennModel(tree, {
      isUnrestricted: false,
      projectionMode: 'custom-slice',
      customSelectedUids: ['f_plat', 'f_guild'],
    })
    expect(customModel.isClustered).toBe(false)
    expect(customModel.circleCount).toBe(2)
    expect(customModel.selectedCustomUids).toEqual(['f_plat', 'f_guild'])
    expect(customModel.unselectedSiblingCount).toBe(3)
    expect(customModel.unselectedSiblingHint).toContain('3')
  })
})

describe('<FilterScopeVennDiagram /> and <RuleExecutionSummary /> rendering', () => {
  it('renders SVG regions, updates hover detail strip, and displays strict-null guidance', () => {
    const tree = createGroup('and', [
      createEqLeaf('v_plat', 'platform', 'discord'),
      createNeqLeaf('v_guild', 'guildId', '99999'),
    ])

    render(
      <FilterScopeVennDiagram
        tree={tree}
        isUnrestricted={false}
        sampleInput={{ platform: 'discord', guildId: '10086', isDirect: false }}
      />,
    )

    expect(screen.getByTestId('filter-scope-venn')).toBeTruthy()
    const svgEl = screen.getByRole('img', { name: '规则集合放行与拒绝范围维恩图' })
    expect(svgEl).toBeTruthy()
    expect(document.body.textContent).toContain(`严格空值提示：字段「${GUILD_FIELD_LABEL}」`)
    expect(document.body.textContent).toContain('测试样本落点')

    // Mock SVG bounds so hovering near center hits the intersection region (mask 0b11 -> 放行).
    Object.defineProperty(svgEl, 'getBoundingClientRect', {
      value: () => ({
        left: 0,
        top: 0,
        width: MOCK_SVG_WIDTH,
        height: MOCK_SVG_HEIGHT,
        right: MOCK_SVG_WIDTH,
        bottom: MOCK_SVG_HEIGHT,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    fireEvent.mouseMove(svgEl, { clientX: MOCK_CENTER_X, clientY: MOCK_CENTER_Y })
    expect(screen.getByTestId('filter-scope-venn').textContent).toContain('满足「')
    expect(screen.getByTestId('filter-scope-venn').textContent).toContain('放行')

    // Moving outside the circles hits universe outside region (mask 0b00 -> 拒绝).
    fireEvent.mouseMove(svgEl, { clientX: 30, clientY: 30 })
    expect(screen.getByTestId('filter-scope-venn').textContent).toContain('以上条件均不满足')
  })

  it('renders non-truncated field labels, dirty badge, legacy override count, and negation mode in RuleExecutionSummary', () => {
    const tree = createGroup(
      'and',
      [
        createInLeaf('s_guild', 'guildId', ['10086', '20002']),
        createEqLeaf('s_plat', 'platform', 'onebot'),
      ],
      true,
    )

    render(
      <RuleExecutionSummary
        mode="conditional"
        tree={tree}
        isDirty
        legacyOverrideCount={EXPECTED_LEGACY_OVERRIDE_COUNT}
      />,
    )

    const summaryEl = screen.getByTestId('rule-summary')
    expect(summaryEl.textContent).toContain('黑名单排除')
    expect(summaryEl.textContent).toContain('未保存草稿预览')
    expect(summaryEl.textContent).toContain(
      `叠加 ${String(EXPECTED_LEGACY_OVERRIDE_COUNT)} 条动态规则`,
    )
    expect(summaryEl.textContent).toContain(GUILD_FIELD_LABEL)
    expect(summaryEl.textContent).toContain('10086')
    expect(summaryEl.textContent).toContain('20002')
    expect(summaryEl.textContent).toContain('且 (AND)')
  })
})
