import type { FilterEvalInput } from '@elysia-ai/webui/contracts'
import { type JSX, type MouseEvent, useId, useMemo, useState } from 'react'
import type { FilterEditorGroupNode } from '../../lib/filter-model.ts'
import {
  buildFilterVennModel,
  evaluateVennSamplePin,
  type VennCircleSpec,
  type VennModel,
  type VennProjectionMode,
  type VennRegionSpec,
} from '../../lib/filter-venn-engine.ts'
import { StudioBadge, StudioSegmentedControl } from '../ui/index.ts'

const SVG_WIDTH = 560
const SVG_HEIGHT = 320
const SVG_VIEWBOX = `0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`

const UNIVERSE_RECT = {
  x: 16,
  y: 16,
  width: 528,
  height: 288,
  rx: 12,
} as const

interface CircleGeometry {
  readonly bitIndex: number
  readonly cx: number
  readonly cy: number
  readonly r: number
}

interface AnchorPoint {
  readonly x: number
  readonly y: number
}

const VENN_GEOMETRIES: Readonly<Record<0 | 1 | 2 | 3, readonly CircleGeometry[]>> = {
  0: [],
  1: [{ bitIndex: 0, cx: 280, cy: 162, r: 96 }],
  2: [
    { bitIndex: 0, cx: 222, cy: 162, r: 92 },
    { bitIndex: 1, cx: 338, cy: 162, r: 92 },
  ],
  3: [
    { bitIndex: 0, cx: 280, cy: 114, r: 74 },
    { bitIndex: 1, cx: 226, cy: 190, r: 74 },
    { bitIndex: 2, cx: 334, cy: 190, r: 74 },
  ],
}

const VENN_REGION_ANCHORS: Readonly<Record<0 | 1 | 2 | 3, Readonly<Record<number, AnchorPoint>>>> =
  {
    0: { 0: { x: 280, y: 160 } },
    1: {
      0: { x: 96, y: 162 },
      1: { x: 280, y: 162 },
    },
    2: {
      0: { x: 76, y: 162 },
      1: { x: 184, y: 162 },
      2: { x: 376, y: 162 },
      3: { x: 280, y: 162 },
    },
    3: {
      0: { x: 76, y: 80 },
      1: { x: 280, y: 78 },
      2: { x: 188, y: 218 },
      3: { x: 230, y: 144 },
      4: { x: 372, y: 218 },
      5: { x: 330, y: 144 },
      6: { x: 280, y: 224 },
      7: { x: 280, y: 170 },
    },
  }

const CIRCLE_LABEL_POSITIONS: Readonly<
  Record<
    0 | 1 | 2 | 3,
    readonly {
      readonly x: number
      readonly y: number
      readonly anchor: 'middle' | 'end' | 'start'
    }[]
  >
> = {
  0: [],
  1: [{ x: 280, y: 52, anchor: 'middle' }],
  2: [
    { x: 180, y: 54, anchor: 'middle' },
    { x: 380, y: 54, anchor: 'middle' },
  ],
  3: [
    { x: 280, y: 32, anchor: 'middle' },
    { x: 186, y: 286, anchor: 'middle' },
    { x: 374, y: 286, anchor: 'middle' },
  ],
}

const CLUSTER_PROJECTION_THRESHOLD = 4

const PASS_FILL_IDLE = 'rgba(16, 185, 129, 0.20)'
const PASS_FILL_HOVER = 'rgba(16, 185, 129, 0.36)'
const REJECT_FILL_IDLE = 'rgba(225, 29, 72, 0.06)'
const REJECT_FILL_HOVER = 'rgba(225, 29, 72, 0.16)'
const MAX_CUSTOM_PICK_COUNT = 3
const MIN_CUSTOM_PICK_COUNT = 2
const SAMPLE_DIAMOND_SIZE = 7
const REGION_INDICATOR_FONT_SIZE = 11
const HATCH_PATTERN_SIZE = 10
const REGION_GLYPH_OFFSET_Y = 4
const PIN_HALO_RADIUS = 14
const PIN_LABEL_OFFSET_Y = 22
const UNIVERSE_LABEL_OFFSET_X = 12
const UNIVERSE_LABEL_OFFSET_Y = 18

const PROJECTION_MODE_OPTIONS: readonly {
  readonly value: VennProjectionMode
  readonly label: string
}[] = [
  { value: 'orthogonal-clusters', label: '按语义维度聚合' },
  { value: 'custom-slice', label: '自选条件切片' },
]

/** Props accepted by {@link FilterScopeVennDiagram}. */
export interface FilterScopeVennDiagramProps {
  /** Controlled root editor tree. */
  readonly tree: FilterEditorGroupNode
  /** Whether the policy is unrestricted (`filter: null`). */
  readonly isUnrestricted: boolean
  /** Optional live Dry-Run input plotted directly onto the matching Venn region. */
  readonly sampleInput?: FilterEvalInput | null
  /** Optional element `data-testid`. */
  readonly testId?: string
}

function sanitizeSvgId(rawId: string): string {
  return rawId.replace(/[^a-zA-Z0-9_-]/g, '-')
}

function clientPointToSvgCoords(event: MouseEvent<SVGSVGElement>): AnchorPoint | null {
  const rect = event.currentTarget.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const scaleX = rect.width / SVG_WIDTH
  const scaleY = rect.height / SVG_HEIGHT
  const scale = Math.min(scaleX, scaleY)
  const renderedWidth = SVG_WIDTH * scale
  const renderedHeight = SVG_HEIGHT * scale
  const offsetX = (rect.width - renderedWidth) / 2
  const offsetY = (rect.height - renderedHeight) / 2
  return {
    x: (event.clientX - rect.left - offsetX) / scale,
    y: (event.clientY - rect.top - offsetY) / scale,
  }
}

function hitTestRegionMask(
  point: AnchorPoint,
  geometries: readonly CircleGeometry[],
): number | null {
  const isInsideUniverse =
    point.x >= UNIVERSE_RECT.x &&
    point.x <= UNIVERSE_RECT.x + UNIVERSE_RECT.width &&
    point.y >= UNIVERSE_RECT.y &&
    point.y <= UNIVERSE_RECT.y + UNIVERSE_RECT.height
  if (!isInsideUniverse) return null
  let mask = 0
  for (let index = 0; index < geometries.length; index += 1) {
    const circle = geometries[index]
    if (!circle) continue
    if (Math.hypot(point.x - circle.cx, point.y - circle.cy) <= circle.r) {
      mask |= 1 << index
    }
  }
  return mask
}

function renderClippedRegionRect(params: {
  readonly svgPrefix: string
  readonly circleCount: 0 | 1 | 2 | 3
  readonly region: VennRegionSpec
  readonly isHovered: boolean
}): JSX.Element {
  const { svgPrefix, circleCount, region, isHovered } = params
  const fill = region.isPass
    ? isHovered
      ? PASS_FILL_HOVER
      : PASS_FILL_IDLE
    : isHovered
      ? REJECT_FILL_HOVER
      : REJECT_FILL_IDLE

  let content: JSX.Element = (
    <g>
      <rect
        x={UNIVERSE_RECT.x}
        y={UNIVERSE_RECT.y}
        width={UNIVERSE_RECT.width}
        height={UNIVERSE_RECT.height}
        rx={UNIVERSE_RECT.rx}
        fill={fill}
        className="transition-[fill] duration-150"
      />
      {!region.isPass && (
        <rect
          x={UNIVERSE_RECT.x}
          y={UNIVERSE_RECT.y}
          width={UNIVERSE_RECT.width}
          height={UNIVERSE_RECT.height}
          rx={UNIVERSE_RECT.rx}
          fill={`url(#${svgPrefix}-hatch)`}
        />
      )}
    </g>
  )

  // Nest included-circle <clipPath> groups to form their exact intersection, then apply
  // the region <mask> to subtract all excluded circles for a disjoint Boolean set atom.
  for (let bit = 0; bit < circleCount; bit += 1) {
    if ((region.mask & (1 << bit)) !== 0) {
      content = <g clipPath={`url(#${svgPrefix}-clip-${bit})`}>{content}</g>
    }
  }

  return (
    <g key={region.regionKey} mask={`url(#${svgPrefix}-mask-${region.mask})`}>
      {content}
    </g>
  )
}

function VennDefs(props: {
  readonly svgPrefix: string
  readonly geometries: readonly CircleGeometry[]
  readonly regions: readonly VennRegionSpec[]
}): JSX.Element {
  const { svgPrefix, geometries, regions } = props
  return (
    <defs>
      <pattern
        id={`${svgPrefix}-hatch`}
        width={HATCH_PATTERN_SIZE}
        height={HATCH_PATTERN_SIZE}
        patternTransform="rotate(45 0 0)"
        patternUnits="userSpaceOnUse"
      >
        <line
          x1="0"
          y1="0"
          x2="0"
          y2={HATCH_PATTERN_SIZE}
          stroke="var(--studio-danger)"
          strokeOpacity="0.18"
          strokeWidth="1.5"
        />
      </pattern>
      <clipPath id={`${svgPrefix}-universe`}>
        <rect
          x={UNIVERSE_RECT.x}
          y={UNIVERSE_RECT.y}
          width={UNIVERSE_RECT.width}
          height={UNIVERSE_RECT.height}
          rx={UNIVERSE_RECT.rx}
        />
      </clipPath>
      {geometries.map((circle) => (
        <clipPath key={`clip-${circle.bitIndex}`} id={`${svgPrefix}-clip-${circle.bitIndex}`}>
          <circle cx={circle.cx} cy={circle.cy} r={circle.r} />
        </clipPath>
      ))}
      {regions.map((region) => (
        <mask key={`mask-${region.mask}`} id={`${svgPrefix}-mask-${region.mask}`}>
          <rect x="0" y="0" width={SVG_WIDTH} height={SVG_HEIGHT} fill="white" />
          {geometries.map((circle) =>
            (region.mask & (1 << circle.bitIndex)) === 0 ? (
              <circle
                key={`cut-${region.mask}-${circle.bitIndex}`}
                cx={circle.cx}
                cy={circle.cy}
                r={circle.r}
                fill="black"
              />
            ) : null,
          )}
        </mask>
      ))}
    </defs>
  )
}

function VennCircleOutlinesAndLabels(props: {
  readonly circleCount: 0 | 1 | 2 | 3
  readonly geometries: readonly CircleGeometry[]
  readonly circles: readonly VennCircleSpec[]
}): JSX.Element {
  const { circleCount, geometries, circles } = props
  const labelPositions = CIRCLE_LABEL_POSITIONS[circleCount]
  return (
    <g pointerEvents="none">
      {geometries.map((circle) => {
        const spec = circles[circle.bitIndex]
        return (
          <circle
            key={spec?.id ?? circle.bitIndex}
            cx={circle.cx}
            cy={circle.cy}
            r={circle.r}
            fill="none"
            stroke={spec?.strokeColorVar ?? 'var(--studio-accent)'}
            strokeWidth="1.75"
            strokeOpacity="0.82"
          />
        )
      })}
      {circles.map((spec, index) => {
        const position = labelPositions[index]
        if (!position) return null
        return (
          <text
            key={`label-${spec.id}`}
            x={position.x}
            y={position.y}
            textAnchor={position.anchor}
            fontSize="11"
            fontWeight="600"
            fill="var(--studio-ink-primary)"
          >
            {spec.shortLabel}
          </text>
        )
      })}
    </g>
  )
}

function VennRegionGlyphsAndPin(props: {
  readonly circleCount: 0 | 1 | 2 | 3
  readonly regions: readonly VennRegionSpec[]
  readonly hoveredMask: number | null
  readonly samplePinMask: number | null
  readonly isSamplePinPass: boolean
}): JSX.Element {
  const { circleCount, regions, hoveredMask, samplePinMask, isSamplePinPass } = props
  const anchors = VENN_REGION_ANCHORS[circleCount]
  const pinAnchor = samplePinMask !== null ? anchors[samplePinMask] : undefined

  return (
    <g pointerEvents="none">
      {regions.map((region) => {
        const point = anchors[region.mask]
        if (!point || samplePinMask === region.mask) return null
        const isHovered = hoveredMask === region.mask
        return (
          <text
            key={`glyph-${region.regionKey}`}
            x={point.x}
            y={point.y + REGION_GLYPH_OFFSET_Y}
            textAnchor="middle"
            fontSize={REGION_INDICATOR_FONT_SIZE}
            fontWeight={isHovered ? '700' : '600'}
            fill={region.isPass ? 'var(--studio-ok)' : 'var(--studio-danger)'}
            opacity={isHovered ? 1 : 0.72}
          >
            {region.isPass ? '✓' : '×'}
          </text>
        )
      })}
      {pinAnchor && (
        <g transform={`translate(${pinAnchor.x}, ${pinAnchor.y})`}>
          <circle
            r={PIN_HALO_RADIUS}
            fill={isSamplePinPass ? 'var(--studio-ok)' : 'var(--studio-danger)'}
            opacity="0.22"
            className="animate-pulse"
          />
          <polygon
            points={`0,${-SAMPLE_DIAMOND_SIZE} ${SAMPLE_DIAMOND_SIZE},0 0,${SAMPLE_DIAMOND_SIZE} ${-SAMPLE_DIAMOND_SIZE},0`}
            fill={isSamplePinPass ? 'var(--studio-ok)' : 'var(--studio-danger)'}
            stroke="var(--studio-surface)"
            strokeWidth="1.5"
          />
          <text
            y={PIN_LABEL_OFFSET_Y}
            textAnchor="middle"
            fontSize="10"
            fontWeight="600"
            fill="var(--studio-ink-primary)"
          >
            测试样本落点
          </text>
        </g>
      )}
    </g>
  )
}

function CustomSlicePicker(props: {
  readonly model: VennModel
  readonly onToggleUid: (uid: string) => void
}): JSX.Element | null {
  if (
    props.model.validTopLevelCount < CLUSTER_PROJECTION_THRESHOLD ||
    props.model.projectionMode !== 'custom-slice'
  ) {
    return null
  }
  const selectedSet = new Set(props.model.selectedCustomUids)
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
      <span className="text-[var(--studio-ink-muted)]">选择 2–3 条条件投影：</span>
      {props.model.allTopLevelOptions.map((option) => {
        const isSelected = selectedSet.has(option.uid)
        return (
          <button
            key={option.uid}
            type="button"
            aria-pressed={isSelected}
            onClick={() => props.onToggleUid(option.uid)}
            className={`px-2 py-0.5 rounded-[var(--studio-radius-xs)] border cursor-pointer transition-colors ${
              isSelected
                ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] border-[var(--studio-accent-border)] font-medium'
                : 'bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)]'
            }`}
          >
            #{option.index + 1} {option.label}
          </button>
        )
      })}
    </div>
  )
}

function VennDetailStrip(props: {
  readonly activeRegion: VennRegionSpec | null
  readonly samplePin: ReturnType<typeof evaluateVennSamplePin>
  readonly model: VennModel
}): JSX.Element {
  const { activeRegion, samplePin, model } = props
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/50 text-xs">
        {activeRegion ? (
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <StudioBadge size="xs" tone={activeRegion.isPass ? 'ok' : 'danger'} hasDot>
              {activeRegion.isPass ? '放行' : '拒绝'}
            </StudioBadge>
            <span className="text-[var(--studio-ink-primary)] break-words">
              {activeRegion.humanFormula}
            </span>
          </div>
        ) : (
          <span className="text-[var(--studio-ink-muted)]">
            将鼠标悬停在图内任意区域，查看该组合下的条件满足明细与最终判定。
          </span>
        )}
        {samplePin && (
          <span className="text-[11px] text-[var(--studio-ink-secondary)] shrink-0">
            测试样本：
            <strong
              className={
                samplePin.fullAstMatched ? 'text-[var(--studio-ok)]' : 'text-[var(--studio-danger)]'
              }
            >
              {samplePin.fullAstMatched ? '放行' : '拦截'}
            </strong>
          </span>
        )}
      </div>

      {model.unselectedSiblingHint && (
        <div className="text-[11px] text-[var(--studio-ink-muted)] px-1">
          投影说明：{model.unselectedSiblingHint}。
        </div>
      )}
      {model.skippedDraftCount > 0 && (
        <div className="text-[11px] text-[var(--studio-warn)] px-1">
          已忽略 {model.skippedDraftCount} 条尚未填写完整的草稿条件。
        </div>
      )}
      {model.strictNullWarningFields.length > 0 && (
        <div className="text-[11px] text-[var(--studio-ink-muted)] px-1">
          严格空值提示：字段「{model.strictNullWarningFields.join('、')}」使用不等于 /
          不在列表中时，缺失（null）的事件也会严格判定为 false（拒绝）。
        </div>
      )}
    </div>
  )
}

/**
 * Interactive Boolean set Venn diagram rendered with pixel-exact SVG `<clipPath>` and
 * `<mask>` geometry, diagonal hatch fills for reject regions, hover region inspection,
 * semantic clustering for 4+ clauses, and live Dry-Run sample pin placement.
 *
 * @param props - Controlled editor tree, unrestricted toggle, and optional live sample input.
 * @returns Interactive Venn visualization panel.
 */
export function FilterScopeVennDiagram(props: FilterScopeVennDiagramProps): JSX.Element {
  const { tree, isUnrestricted, sampleInput = null, testId = 'filter-scope-venn' } = props
  const rawId = useId()
  const svgPrefix = sanitizeSvgId(`venn-${rawId}`)

  const [projectionMode, setProjectionMode] = useState<VennProjectionMode>('orthogonal-clusters')
  const [customUids, setCustomUids] = useState<readonly string[]>([])
  const [hoveredMask, setHoveredMask] = useState<number | null>(null)

  const model = useMemo(
    () =>
      buildFilterVennModel(tree, {
        isUnrestricted,
        projectionMode,
        customSelectedUids: customUids,
      }),
    [tree, isUnrestricted, projectionMode, customUids],
  )

  const samplePin = useMemo(
    () => evaluateVennSamplePin(model, tree, sampleInput),
    [model, tree, sampleInput],
  )

  const geometries = VENN_GEOMETRIES[model.circleCount]
  const activeMask = hoveredMask ?? samplePin?.mask ?? null
  const activeRegion =
    activeMask !== null
      ? (model.regions.find((region) => region.mask === activeMask) ?? null)
      : null

  const handleSvgMouseMove = (event: MouseEvent<SVGSVGElement>): void => {
    const point = clientPointToSvgCoords(event)
    if (!point) {
      setHoveredMask(null)
      return
    }
    setHoveredMask(hitTestRegionMask(point, geometries))
  }

  const handleToggleCustomUid = (uid: string): void => {
    const current = model.selectedCustomUids
    if (current.includes(uid)) {
      if (current.length <= MIN_CUSTOM_PICK_COUNT) return
      setCustomUids(current.filter((item) => item !== uid))
      return
    }
    if (current.length >= MAX_CUSTOM_PICK_COUNT) {
      setCustomUids([...current.slice(1), uid])
      return
    }
    setCustomUids([...current, uid])
  }

  return (
    <section data-testid={testId} aria-label="放行与拒绝范围维恩图" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="studio-title text-xs">放行 / 拒绝范围维恩图</h3>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--studio-ink-muted)]">
            <span className="inline-flex items-center gap-1">
              <span className="inline-block w-2.5 h-2.5 rounded-[2px] bg-[rgba(16,185,129,0.28)] border border-[var(--studio-ok)]" />
              放行区域 {model.passRegionCount} / {model.regions.length}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block w-2.5 h-2.5 rounded-[2px] bg-[rgba(225,29,72,0.12)] border border-[var(--studio-danger)]" />
              拒绝区域 {model.rejectRegionCount} / {model.regions.length}
            </span>
            {model.isClustered && (
              <StudioBadge size="xs" tone="accent">
                已按 3 大语义维度精确聚合
              </StudioBadge>
            )}
          </div>
        </div>
        {model.validTopLevelCount >= CLUSTER_PROJECTION_THRESHOLD && (
          <StudioSegmentedControl
            size="xs"
            layoutGroupId={`${svgPrefix}-proj`}
            ariaLabel="维恩图条件投影方式"
            options={PROJECTION_MODE_OPTIONS}
            value={projectionMode}
            onChange={setProjectionMode}
          />
        )}
      </div>

      <CustomSlicePicker model={model} onToggleUid={handleToggleCustomUid} />

      <div className="rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] p-2 overflow-hidden">
        <svg
          role="img"
          aria-label="规则集合放行与拒绝范围维恩图"
          viewBox={SVG_VIEWBOX}
          className="w-full max-w-[640px] mx-auto block select-none"
          onMouseMove={handleSvgMouseMove}
          onMouseLeave={() => setHoveredMask(null)}
        >
          <VennDefs svgPrefix={svgPrefix} geometries={geometries} regions={model.regions} />
          <rect
            x={UNIVERSE_RECT.x}
            y={UNIVERSE_RECT.y}
            width={UNIVERSE_RECT.width}
            height={UNIVERSE_RECT.height}
            rx={UNIVERSE_RECT.rx}
            fill="var(--studio-surface)"
            stroke="var(--studio-hairline-strong)"
            strokeWidth="1"
          />
          <g clipPath={`url(#${svgPrefix}-universe)`}>
            {model.regions.map((region) =>
              renderClippedRegionRect({
                svgPrefix,
                circleCount: model.circleCount,
                region,
                isHovered: hoveredMask === region.mask,
              }),
            )}
          </g>
          <text
            x={UNIVERSE_RECT.x + UNIVERSE_LABEL_OFFSET_X}
            y={UNIVERSE_RECT.y + UNIVERSE_LABEL_OFFSET_Y}
            fontSize="10"
            fill="var(--studio-ink-muted)"
          >
            U · 全量入站事件 / 会话全集
          </text>
          <VennCircleOutlinesAndLabels
            circleCount={model.circleCount}
            geometries={geometries}
            circles={model.circles}
          />
          <VennRegionGlyphsAndPin
            circleCount={model.circleCount}
            regions={model.regions}
            hoveredMask={hoveredMask}
            samplePinMask={samplePin?.mask ?? null}
            isSamplePinPass={samplePin?.isPass ?? false}
          />
        </svg>
      </div>

      <VennDetailStrip activeRegion={activeRegion} samplePin={samplePin} model={model} />
    </section>
  )
}
