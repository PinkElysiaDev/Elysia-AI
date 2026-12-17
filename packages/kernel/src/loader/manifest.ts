import { z } from 'zod'

const MIN_NON_EMPTY_LENGTH = 1
const OFFICIAL_SCOPE_PREFIX = '@elysia-ai/'

/** Canonical package prefix for official/built-in Elysia plugins (`@elysia-ai/plugin-*`). */
export const OFFICIAL_PLUGIN_PACKAGE_PREFIX = '@elysia-ai/plugin-' as const

/** Canonical package prefix for community Elysia plugins (`elysia-ai-plugin-*`). */
export const COMMUNITY_PLUGIN_PACKAGE_PREFIX = 'elysia-ai-plugin-' as const

const OFFICIAL_PLUGIN_NAME_PATTERN = /^@elysia-ai\/plugin-[a-z0-9][a-z0-9-]*$/
const COMMUNITY_PLUGIN_NAME_PATTERN = /^(?:@[a-z0-9._-]+\/)?elysia-ai-plugin-[a-z0-9][a-z0-9-]*$/
const SHORTHAND_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** System built-in plugin package names protected against accidental disable/uninstall from WebUI. */
export const PROTECTED_CORE_PLUGIN_PACKAGES: ReadonlySet<string> = new Set([
  '@elysia-ai/plugin-webui',
  '@elysia-ai/plugin-database',
  '@elysia-ai/plugin-runtime',
])

/** Official plugin kind taxonomy declared in `package.json#elysia.kind`. */
export const PluginKind = {
  SYSTEM: 'system',
  ADAPTER: 'adapter',
  PROVIDER: 'provider',
  TOOL: 'tool',
  EXTENSION: 'extension',
  SERVICE: 'service',
} as const

/** Union of all valid {@link PluginKind} string values. */
export type PluginKind = (typeof PluginKind)[keyof typeof PluginKind]

/** Top-level UI classification category tabs displayed in WebUI Plugins Hub. */
export const PluginCategory = {
  SYSTEM: 'system',
  LLM: 'llm',
  AGENT: 'agent',
  TOOLS: 'tools',
  ADAPTER: 'adapter',
  MEDIA: 'media',
  STREAMING: 'streaming',
  OTHER: 'other',
} as const

/** Union of all valid {@link PluginCategory} string values. */
export type PluginCategory = (typeof PluginCategory)[keyof typeof PluginCategory]

/** Boot & teardown lifecycle stage controlling P2/P3/P4 resilience order. */
export const PluginBootStage = {
  CONTROL_PLANE: 'control-plane',
  DATABASE: 'database',
  BUSINESS: 'business',
} as const

/** Union of all valid {@link PluginBootStage} string values. */
export type PluginBootStage = (typeof PluginBootStage)[keyof typeof PluginBootStage]

/** Author-selectable UI rendering mode for a plugin's configuration & workbench pages. */
export const PluginUiMode = {
  SCHEMA: 'schema',
  CUSTOM: 'custom',
  HYBRID: 'hybrid',
} as const

/** Union of valid {@link PluginUiMode} strings. */
export type PluginUiMode = (typeof PluginUiMode)[keyof typeof PluginUiMode]

/** Execution sandbox strategy for custom plugin frontends. */
export const PluginUiSandbox = {
  INLINE_ESM: 'inline-esm',
  IFRAME_MCP: 'iframe-mcp',
} as const

/** Union of valid {@link PluginUiSandbox} strings. */
export type PluginUiSandbox = (typeof PluginUiSandbox)[keyof typeof PluginUiSandbox]

/** Declarative sidebar navigation page contributed by a plugin. */
export interface PluginNavPageManifest {
  readonly id: string
  readonly title: string
  readonly icon: string
  readonly order?: number
  readonly path?: string
}

/** Declarative UI surface manifest inside `package.json#elysia.ui`. */
export interface ElysiaPluginUiManifest {
  readonly mode: PluginUiMode
  readonly entry?: string
  readonly styles?: string
  readonly sandbox: PluginUiSandbox
  readonly surfaces?: {
    readonly configPage?: boolean
    readonly navPages?: readonly PluginNavPageManifest[]
    readonly dashboardWidgets?: boolean
  }
}

/** Declarative service wiring declared in `package.json#elysia.services`. */
export interface ElysiaPluginServicesManifest {
  readonly provide: readonly string[]
  readonly inject: readonly string[]
  readonly optional: readonly string[]
}

/** Authoritative manifest metadata published in a plugin package's `package.json#elysia`. */
export interface ElysiaPluginManifest {
  readonly manifestVersion: 1
  readonly name: string
  readonly version: string
  readonly kind: PluginKind
  readonly category: PluginCategory
  readonly displayName: string
  readonly description: string
  readonly icon?: string
  readonly bootStage: PluginBootStage
  readonly protected: boolean
  readonly reusable: boolean
  readonly minEngineVersion?: string
  readonly ownedTables: readonly string[]
  readonly services: ElysiaPluginServicesManifest
  readonly ui: ElysiaPluginUiManifest
  /** Legacy compatibility fields preserved for existing consumers. */
  readonly inject?: readonly string[]
  readonly permissions?: readonly string[]
}

/** Code-free metadata record for a locally installed plugin discovered on disk. */
export interface InstalledPluginRecord {
  readonly packageName: string
  readonly version: string
  readonly packageDir: string
  readonly isWorkspaceLink: boolean
  readonly isOfficial: boolean
  readonly isProtected: boolean
  readonly manifest: ElysiaPluginManifest
  readonly iconDataUrl?: string
  readonly homepage?: string
  readonly repositoryUrl?: string
  readonly diagnostic?: string
}

const PluginNavPageManifestSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    title: z.string().min(MIN_NON_EMPTY_LENGTH),
    icon: z.string().min(MIN_NON_EMPTY_LENGTH),
    order: z.number().optional(),
    path: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const PluginUiManifestSchema = z
  .object({
    mode: z
      .enum([PluginUiMode.SCHEMA, PluginUiMode.CUSTOM, PluginUiMode.HYBRID])
      .default(PluginUiMode.SCHEMA),
    entry: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    styles: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    sandbox: z
      .enum([PluginUiSandbox.INLINE_ESM, PluginUiSandbox.IFRAME_MCP])
      .default(PluginUiSandbox.INLINE_ESM),
    surfaces: z
      .object({
        configPage: z.boolean().optional(),
        navPages: z.array(PluginNavPageManifestSchema).optional(),
        dashboardWidgets: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

const PluginServicesManifestSchema = z
  .object({
    provide: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default([]),
    inject: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default([]),
    optional: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default([]),
  })
  .strict()

const RawElysiaFieldSchema = z
  .object({
    manifestVersion: z.literal(1).default(1),
    kind: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    category: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    displayName: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    description: z.string().optional(),
    icon: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    bootStage: z
      .enum([PluginBootStage.CONTROL_PLANE, PluginBootStage.DATABASE, PluginBootStage.BUSINESS])
      .default(PluginBootStage.BUSINESS),
    protected: z.boolean().default(false),
    reusable: z.boolean().default(false),
    minEngineVersion: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    ownedTables: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).default([]),
    services: PluginServicesManifestSchema.prefault({}),
    ui: PluginUiManifestSchema.prefault({}),
    permissions: z.array(z.string().min(MIN_NON_EMPTY_LENGTH)).optional(),
  })
  .passthrough()

const CATEGORY_ALIASES: Readonly<Record<string, PluginCategory>> = {
  system: PluginCategory.SYSTEM,
  llm: PluginCategory.LLM,
  model: PluginCategory.LLM,
  provider: PluginCategory.LLM,
  agent: PluginCategory.AGENT,
  tools: PluginCategory.TOOLS,
  tool: PluginCategory.TOOLS,
  utility: PluginCategory.TOOLS,
  adapter: PluginCategory.ADAPTER,
  media: PluginCategory.MEDIA,
  avatar: PluginCategory.MEDIA,
  streaming: PluginCategory.STREAMING,
  other: PluginCategory.OTHER,
}

const VALID_KINDS: ReadonlySet<string> = new Set(Object.values(PluginKind))

function normalizePluginKind(rawKind: string | undefined): PluginKind {
  if (rawKind !== undefined && VALID_KINDS.has(rawKind)) {
    return rawKind as PluginKind
  }
  return PluginKind.SERVICE
}

function normalizePluginCategory(
  rawCategory: string | undefined,
  kind: PluginKind,
): PluginCategory {
  if (rawCategory !== undefined) {
    const mapped = CATEGORY_ALIASES[rawCategory.toLowerCase()]
    if (mapped !== undefined) return mapped
  }
  if (kind === PluginKind.SYSTEM) return PluginCategory.SYSTEM
  if (kind === PluginKind.PROVIDER) return PluginCategory.LLM
  if (kind === PluginKind.ADAPTER) return PluginCategory.ADAPTER
  if (kind === PluginKind.TOOL) return PluginCategory.TOOLS
  return PluginCategory.OTHER
}

/** Return `true` when `packageName` matches official `@elysia-ai/plugin-*` naming. */
export function isOfficialPluginPackageName(packageName: string): boolean {
  return OFFICIAL_PLUGIN_NAME_PATTERN.test(packageName)
}

/** Return `true` when `packageName` matches official `@elysia-ai/plugin-*` or community `elysia-ai-plugin-*` naming. */
export function isElysiaPluginPackageName(packageName: string): boolean {
  return (
    OFFICIAL_PLUGIN_NAME_PATTERN.test(packageName) ||
    COMMUNITY_PLUGIN_NAME_PATTERN.test(packageName)
  )
}

/** Return `true` when the plugin package is protected against WebUI disable or uninstall. */
export function isProtectedPluginPackage(
  packageName: string,
  manifest?: Pick<ElysiaPluginManifest, 'protected'>,
): boolean {
  return PROTECTED_CORE_PLUGIN_PACKAGES.has(packageName) || manifest?.protected === true
}

/**
 * Expand a short plugin alias (for example `"memory"` or `"webui"`) into ordered candidate
 * package names: `@elysia-ai/plugin-<slug>`, `elysia-ai-plugin-<slug>`, then the raw input.
 *
 * Full package names (starting with `@`, containing `/`, or starting with `elysia-ai-plugin-`)
 * are returned unchanged as a single-element array.
 *
 * @param specifier - Raw plugin specifier from `entries[i].plugin` or CLI input.
 * @returns Ordered candidate package specifiers to resolve.
 */
export function expandPluginShorthandCandidates(specifier: string): readonly string[] {
  if (
    specifier.startsWith(OFFICIAL_SCOPE_PREFIX) ||
    specifier.startsWith(COMMUNITY_PLUGIN_PACKAGE_PREFIX) ||
    specifier.includes('/') ||
    specifier.includes('\\') ||
    !SHORTHAND_SLUG_PATTERN.test(specifier)
  ) {
    return [specifier]
  }
  return [
    `${OFFICIAL_PLUGIN_PACKAGE_PREFIX}${specifier}`,
    `${COMMUNITY_PLUGIN_PACKAGE_PREFIX}${specifier}`,
    specifier,
  ]
}

/**
 * Parse and normalize a plugin package's `package.json` into a validated {@link ElysiaPluginManifest}
 * without importing or executing any JavaScript from the plugin package.
 *
 * @param rawPackageJson - Parsed `package.json` object.
 * @returns Normalized {@link ElysiaPluginManifest}, or `null` if the package is not a plugin.
 */
export function parseElysiaPluginManifest(
  rawPackageJson: Readonly<Record<string, unknown>>,
): ElysiaPluginManifest | null {
  const pkgName = typeof rawPackageJson.name === 'string' ? rawPackageJson.name.trim() : ''
  if (pkgName.length === 0) return null

  const rawElysia = rawPackageJson.elysia
  const hasExplicitManifest =
    rawElysia !== null && typeof rawElysia === 'object' && !Array.isArray(rawElysia)
  if (!hasExplicitManifest && !isElysiaPluginPackageName(pkgName)) {
    return null
  }

  const parsed = RawElysiaFieldSchema.safeParse(hasExplicitManifest ? rawElysia : {})
  const data = parsed.success ? parsed.data : RawElysiaFieldSchema.parse({})
  const pkgVersion = typeof rawPackageJson.version === 'string' ? rawPackageJson.version : '0.0.0'
  const pkgDescription =
    typeof rawPackageJson.description === 'string' ? rawPackageJson.description : ''
  const kind = normalizePluginKind(data.kind)
  const category = normalizePluginCategory(data.category, kind)

  return Object.freeze({
    manifestVersion: 1,
    name: pkgName,
    version: pkgVersion,
    kind,
    category,
    displayName: data.displayName ?? pkgName,
    description: data.description ?? pkgDescription,
    icon: data.icon,
    bootStage: data.bootStage,
    protected: isProtectedPluginPackage(pkgName, { protected: data.protected }),
    reusable: data.reusable,
    minEngineVersion: data.minEngineVersion,
    ownedTables: Object.freeze([...data.ownedTables]),
    services: Object.freeze({
      provide: Object.freeze([...data.services.provide]),
      inject: Object.freeze([...data.services.inject]),
      optional: Object.freeze([...data.services.optional]),
    }),
    ui: Object.freeze({
      mode: data.ui.mode,
      entry: data.ui.entry,
      styles: data.ui.styles,
      sandbox: data.ui.sandbox,
      surfaces: data.ui.surfaces ? Object.freeze({ ...data.ui.surfaces }) : undefined,
    }),
    inject: Object.freeze([...data.services.inject]),
    permissions: data.permissions ? Object.freeze([...data.permissions]) : undefined,
  })
}
