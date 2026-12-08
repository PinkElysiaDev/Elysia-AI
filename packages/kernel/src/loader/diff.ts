import { isJsonValueEqual } from '../config/diff-tier.ts'
import type { ConfigEntry } from '../config/types.ts'

/** Strategy describing how an already-mounted entry should apply an update. */
export const EntryUpdateMode = {
  CONFIG_ONLY: 'config-only',
  REMOUNT: 'remount',
} as const

/** Union of valid {@link EntryUpdateMode} strategies. */
export type EntryUpdateMode = (typeof EntryUpdateMode)[keyof typeof EntryUpdateMode]

/** Planned update for an existing mounted entry ID. */
export interface EntryUpdatePlanItem {
  readonly entry: ConfigEntry
  readonly mode: EntryUpdateMode
}

/** Minimal four-way diff plan computed between current and desired active entries. */
export interface EntryDiffPlan {
  readonly added: readonly ConfigEntry[]
  readonly updated: readonly EntryUpdatePlanItem[]
  readonly removed: readonly string[]
  readonly unchanged: readonly string[]
}

function classifyExistingEntryChange(
  current: ConfigEntry,
  desired: ConfigEntry,
): EntryUpdateMode | null {
  if (current.plugin !== desired.plugin || !isJsonValueEqual(current.filter, desired.filter)) {
    return EntryUpdateMode.REMOUNT
  }
  if (!isJsonValueEqual(current.config, desired.config)) {
    return EntryUpdateMode.CONFIG_ONLY
  }
  return null
}

/**
 * Compute a minimal diff plan keyed by stable `entry.id` so untouched entries
 * experience zero Fiber churn during L1 configuration reconciliation.
 *
 * - Entries only in `desiredEntries` -> `added`
 * - Entries only in `currentEntries` -> `removed`
 * - Entries in both with changed `plugin` or `filter` -> `updated` (`remount`)
 * - Entries in both with only `config` changed -> `updated` (`config-only`)
 * - Structurally identical entries -> `unchanged`
 *
 * @param currentEntries - Currently mounted entries keyed by `entry.id`.
 * @param desiredEntries - Target effective entries keyed by `entry.id`.
 * @returns Deterministic {@link EntryDiffPlan}.
 */
export function computeEntryDiffPlan(
  currentEntries: ReadonlyMap<string, ConfigEntry>,
  desiredEntries: ReadonlyMap<string, ConfigEntry>,
): EntryDiffPlan {
  const added: ConfigEntry[] = []
  const updated: EntryUpdatePlanItem[] = []
  const removed: string[] = []
  const unchanged: string[] = []

  for (const currentId of currentEntries.keys()) {
    if (!desiredEntries.has(currentId)) {
      removed.push(currentId)
    }
  }

  for (const [desiredId, desiredEntry] of desiredEntries) {
    const currentEntry = currentEntries.get(desiredId)
    if (currentEntry === undefined) {
      added.push(desiredEntry)
      continue
    }

    const updateMode = classifyExistingEntryChange(currentEntry, desiredEntry)
    if (updateMode === null) {
      unchanged.push(desiredId)
      continue
    }
    updated.push({ entry: desiredEntry, mode: updateMode })
  }

  return Object.freeze({
    added: Object.freeze(added),
    updated: Object.freeze(updated),
    removed: Object.freeze(removed),
    unchanged: Object.freeze(unchanged),
  })
}
