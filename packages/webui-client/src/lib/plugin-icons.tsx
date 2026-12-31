import type { ControlPlanePluginCategory } from '@elysia-ai/webui/contracts'
import {
  Blocks,
  Bot,
  Brain,
  Briefcase,
  Clapperboard,
  Compass,
  Cpu,
  Database,
  Disc3,
  Gamepad2,
  LayoutDashboard,
  MessageCircle,
  MessageSquare,
  MessagesSquare,
  Mic,
  Orbit,
  Search,
  Send,
  Smile,
  Sparkles,
  Terminal,
  Tv,
  Volume2,
  Wrench,
} from 'lucide-react'
import type { JSX } from 'react'
import { joinClassNames, type StudioIconComponent } from '../components/ui/ui-helpers.ts'
import { getPluginCategoryMeta } from './plugin-categories.ts'

/** Status tone supported by {@link PluginStatusLogo}. */
export type PluginStatusTone = 'ok' | 'warn' | 'danger' | 'idle'

const DEFAULT_FALLBACK_CATEGORY: ControlPlanePluginCategory = 'other'
const OFFICIAL_PACKAGE_PREFIX = '@elysia-ai/plugin-'
const PACKAGE_PREFIX_PATTERN = /^(?:@elysia-ai\/(?:plugin-)?|plugin-)/
const DEFAULT_LOGO_SIZE_CLASS = 'w-4 h-4'

const LOGO_STATE_BY_TONE: Readonly<Record<PluginStatusTone, string>> = {
  ok: 'filled-ok',
  warn: 'filled-warn',
  danger: 'filled-danger',
  idle: 'hollow',
}

const IMAGE_TONE_CLASS_BY_TONE: Readonly<Record<PluginStatusTone, string>> = {
  ok: 'ring-1 ring-emerald-500/70 shadow-[0_0_6px_rgba(16,185,129,0.45)]',
  warn: 'ring-1 ring-amber-500/70',
  danger: 'ring-1 ring-rose-500/70',
  idle: 'grayscale opacity-45',
}

/** Closed-silhouette icons assigned to every official `@elysia-ai/plugin-*` package. */
const OFFICIAL_PLUGIN_ICONS: Readonly<Record<string, StudioIconComponent>> = {
  '@elysia-ai/plugin-runtime': Cpu,
  '@elysia-ai/plugin-database': Database,
  '@elysia-ai/plugin-webui': LayoutDashboard,
  '@elysia-ai/plugin-llm': Sparkles,
  '@elysia-ai/plugin-memory': Brain,
  '@elysia-ai/plugin-agent': Bot,
  '@elysia-ai/plugin-harness': Terminal,
  '@elysia-ai/plugin-super-agent': Orbit,
  '@elysia-ai/plugin-bot-agent': MessagesSquare,
  '@elysia-ai/plugin-tools-core': Wrench,
  '@elysia-ai/plugin-mcp': Blocks,
  '@elysia-ai/plugin-adapter-qq': MessageCircle,
  '@elysia-ai/plugin-adapter-onebot': MessageSquare,
  '@elysia-ai/plugin-adapter-discord': Gamepad2,
  '@elysia-ai/plugin-adapter-telegram': Send,
  '@elysia-ai/plugin-adapter-lark': Briefcase,
  '@elysia-ai/plugin-adapter-satori': Compass,
  '@elysia-ai/plugin-adapter-bililive': Tv,
  '@elysia-ai/plugin-live2d': Smile,
  '@elysia-ai/plugin-tts': Mic,
  '@elysia-ai/plugin-audio': Volume2,
  '@elysia-ai/plugin-jukebox': Disc3,
  '@elysia-ai/plugin-live-studio': Clapperboard,
}

/** Semantic keyword fallbacks ordered from most specific to most general for third-party plugins. */
const KEYWORD_PLUGIN_ICONS: readonly (readonly [string, StudioIconComponent])[] = [
  ['discord', Gamepad2],
  ['telegram', Send],
  ['onebot', MessageSquare],
  ['qq', MessageCircle],
  ['lark', Briefcase],
  ['feishu', Briefcase],
  ['bili', Tv],
  ['satori', Compass],
  ['live-studio', Clapperboard],
  ['live2d', Smile],
  ['tts', Mic],
  ['voice', Mic],
  ['audio', Volume2],
  ['jukebox', Disc3],
  ['music', Disc3],
  ['memory', Brain],
  ['mcp', Blocks],
  ['database', Database],
  ['db', Database],
  ['search', Search],
  ['bot-agent', MessagesSquare],
  ['super-agent', Orbit],
  ['harness', Terminal],
  ['agent', Bot],
  ['runtime', Cpu],
  ['webui', LayoutDashboard],
  ['llm', Sparkles],
  ['tools', Wrench],
]

/**
 * Resolve a distinct closed-silhouette icon component for an official or third-party plugin.
 * Falls back to keyword matching and then the canonical plugin category icon.
 *
 * @param packageName - Scoped package name or short plugin identifier.
 * @param category - Optional canonical plugin category for fallback resolution.
 * @returns Icon component representing the plugin.
 */
export function resolvePluginIcon(packageName: string, category?: string): StudioIconComponent {
  const normalized = packageName.trim().toLowerCase()
  const exactMatch = OFFICIAL_PLUGIN_ICONS[normalized]
  if (exactMatch !== undefined) return exactMatch

  const shortName = normalized.replace(PACKAGE_PREFIX_PATTERN, '')
  const canonicalMatch = OFFICIAL_PLUGIN_ICONS[`${OFFICIAL_PACKAGE_PREFIX}${shortName}`]
  if (canonicalMatch !== undefined) return canonicalMatch

  for (const [keyword, icon] of KEYWORD_PLUGIN_ICONS) {
    if (normalized.includes(keyword)) return icon
  }

  return getPluginCategoryMeta(
    (category ?? DEFAULT_FALLBACK_CATEGORY) as ControlPlanePluginCategory,
  ).icon
}

/** Props accepted by {@link PluginStatusLogo}. */
export interface PluginStatusLogoProps {
  /** Plugin package name used to resolve its semantic icon silhouette. */
  readonly packageName: string
  /** Optional plugin category used as icon fallback. */
  readonly category?: string
  /** Optional custom plugin logo data URL overriding the Lucide icon. */
  readonly iconDataUrl?: string
  /** Runtime status tone driving hollow vs. solid tinted fill rendering. */
  readonly tone: PluginStatusTone
  /** Optional sizing/layout classes applied to the logo container. */
  readonly className?: string
}

/**
 * Render a plugin's semantic logo with hollow outlined styling when inactive (`idle`)
 * and vivid tinted fill styling when active (`ok`), pending (`warn`), or failed (`danger`).
 *
 * @param props - Plugin identity, optional custom icon data URL, and status tone.
 * @returns Accessible decorative plugin logo element annotated with `data-logo-state`.
 */
export function PluginStatusLogo(props: PluginStatusLogoProps): JSX.Element {
  const logoState = LOGO_STATE_BY_TONE[props.tone]
  const sizeClass = props.className ?? DEFAULT_LOGO_SIZE_CLASS

  if (props.iconDataUrl) {
    return (
      <img
        src={props.iconDataUrl}
        alt=""
        aria-hidden="true"
        data-logo-state={logoState}
        className={joinClassNames(
          'object-contain shrink-0 rounded-[var(--studio-radius-xs)]',
          IMAGE_TONE_CLASS_BY_TONE[props.tone],
          sizeClass,
        )}
      />
    )
  }

  const Icon = resolvePluginIcon(props.packageName, props.category)
  return (
    <span
      aria-hidden="true"
      data-logo-state={logoState}
      className={joinClassNames(
        'studio-plugin-logo inline-flex items-center justify-center shrink-0',
        sizeClass,
      )}
    >
      <Icon className="w-full h-full" />
    </span>
  )
}
