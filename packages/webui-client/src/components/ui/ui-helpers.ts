import type { ComponentType } from 'react'

/** Shared prop signature accepted by Studio icon slots (Lucide icons and custom motifs). */
export type StudioIconComponent = ComponentType<{ readonly className?: string }>

const EXPLICIT_SIZING_CLASS_PATTERN = /\b(?:w-|flex-1|flex-auto|flex-initial|basis-)/

/**
 * Check whether a wrapper class string already declares an explicit width or flex-basis utility,
 * preventing a default `w-full` utility from overriding narrower Tailwind v4 width classes.
 *
 * @param className - Optional caller-supplied wrapper class list.
 * @returns `true` when `w-full` must be omitted.
 */
export function hasExplicitWrapperSizing(className: string | undefined): boolean {
  return className !== undefined && EXPLICIT_SIZING_CLASS_PATTERN.test(className)
}

/**
 * Join conditional Tailwind/CSS class fragments into a single normalized class string.
 *
 * @param classNames - Class strings or falsy sentinels to omit.
 * @returns Space-separated class list with empty/falsy entries stripped.
 */
export function joinClassNames(
  ...classNames: readonly (string | false | null | undefined)[]
): string {
  const activeNames: string[] = []
  for (const name of classNames) {
    if (name !== undefined && name !== null && name !== false && name.length > 0) {
      activeNames.push(name)
    }
  }
  return activeNames.join(' ')
}
