import { LORE_LIMITS, type Lorebook, type LoreEntry } from '@chatbox/core/story'
import { v4 as uuidv4 } from 'uuid'

export const newEntry = (entries: readonly LoreEntry[]): LoreEntry => ({
  id: uuidv4(),
  keys: [],
  content: '',
  enabled: true,
  order: entries.reduce((max, entry) => Math.max(max, entry.order), 0) + 1,
})

export const joinKeys = (keys: readonly string[] = []) => keys.join(', ')

/** Text left as it was keeps the stored keys, which may contain commas. */
export function parseKeys(text: string, original: readonly string[] = []): string[] {
  if (text === joinKeys(original)) return [...original]
  return text
    .split(/[,，]/)
    .map((key) => key.trim())
    .filter(Boolean)
}

export const entryTitle = (entry: LoreEntry) => entry.name || joinKeys(entry.keys) || entry.content.slice(0, 60)

export function fitsLimits(entries: readonly LoreEntry[]): boolean {
  if (entries.length > LORE_LIMITS.entries) return false
  let chars = 0
  for (const entry of entries) {
    chars += entry.content.length
    for (const key of entry.keys) chars += key.length
    for (const key of entry.secondaryKeys ?? []) chars += key.length
  }
  return chars <= LORE_LIMITS.chars
}

export function mergeLorebooks(current: Lorebook, imported: Lorebook): Lorebook {
  const last = current.entries.reduce((max, entry) => Math.max(max, entry.order), 0)
  return {
    ...current,
    entries: [
      ...current.entries,
      ...imported.entries.map((entry) => ({ ...entry, id: uuidv4(), order: last + 1 + entry.order })),
    ],
  }
}
