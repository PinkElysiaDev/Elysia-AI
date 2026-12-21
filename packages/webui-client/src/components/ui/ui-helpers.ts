import type { ComponentType } from 'react'

/** Shared prop signature accepted by Studio icon slots (Lucide icons and custom motifs). */
export type StudioIconComponent = ComponentType<{ readonly className?: string }>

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
