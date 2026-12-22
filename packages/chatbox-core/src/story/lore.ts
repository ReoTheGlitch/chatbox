import { DEFAULT_LORE_TOKEN_BUDGET, DEFAULT_SCAN_DEPTH, type Lorebook, type LoreEntry } from './types'

export interface LoreSelection {
  constant: LoreEntry[]
  triggered: LoreEntry[]
  overBudget: LoreEntry[]
}

interface Key {
  text: string
  ignoreCase: boolean
  wholeWords: boolean
}

export const SLASH_KEY = /^\/(.*)\/([a-z]*)$/s
const REGEX_SYNTAX = /[\\^$.*+?()[\]{}|]/
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u
// Written without spaces between words, so a key inside a longer run still counts.
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const GRAM = 3
/** Entries can lead to each other this many times; a card with an endless chain must not freeze the app. */
const MAX_RECURSION = 20

function toKey(raw: string, entry: LoreEntry): Key | undefined {
  let text = raw
  let ignoreCase = !entry.caseSensitive
  let wholeWords = !!entry.wholeWords
  if (entry.regex) {
    const slash = SLASH_KEY.exec(raw)
    if (slash) {
      text = slash[1]
      ignoreCase = slash[2].includes('i')
      wholeWords = false
    }
    // Card text never becomes a RegExp: a hostile pattern can freeze the app.
    if (REGEX_SYNTAX.test(text)) return undefined
  }
  if (!text.trim()) return undefined
  return { text: ignoreCase ? text.toLowerCase() : text, ignoreCase, wholeWords }
}

function isSpacedWordChar(codePoint: number | undefined): boolean {
  if (codePoint === undefined) return false
  const char = String.fromCodePoint(codePoint)
  return WORD_CHAR.test(char) && !UNSPACED.test(char)
}

function codePointBefore(text: string, index: number): number | undefined {
  if (index <= 0) return undefined
  const pair = index > 1 ? text.codePointAt(index - 2) : undefined
  return pair !== undefined && pair > 0xffff ? pair : text.codePointAt(index - 1)
}

function isWholeWord(text: string, start: number, key: string): boolean {
  const end = start + key.length
  return !(
    (isSpacedWordChar(key.codePointAt(0)) && isSpacedWordChar(codePointBefore(text, start))) ||
    (isSpacedWordChar(codePointBefore(key, key.length)) && isSpacedWordChar(text.codePointAt(end)))
  )
}

/**
 * Searches one text for many keys. Scanning the text once per key is too slow for
 * thousands of keys, so each key is only tried where its rarest three characters are.
 */
function createSearch(text: string): (key: Key) => boolean {
  const grams = new Map<string, number[]>()
  for (let i = 0; i + GRAM <= text.length; i++) {
    const gram = text.slice(i, i + GRAM)
    const positions = grams.get(gram)
    if (positions) positions.push(i)
    else grams.set(gram, [i])
  }
  return ({ text: key, wholeWords }) => {
    const fits = (start: number) => !wholeWords || isWholeWord(text, start, key)
    if (key.length < GRAM) {
      for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) if (fits(at)) return true
      return false
    }
    let rarest: number[] | undefined
    let offset = 0
    for (let i = 0; i + GRAM <= key.length; i++) {
      const positions = grams.get(key.slice(i, i + GRAM))
      if (!positions) return false
      if (!rarest || positions.length < rarest.length) {
        rarest = positions
        offset = i
      }
    }
    return !!rarest?.some((position) => text.startsWith(key, position - offset) && fits(position - offset))
  }
}

function match(entries: LoreEntry[], texts: readonly string[], seed: LoreEntry[], recursive: boolean): LoreEntry[] {
  const toKeys = (keys: string[], entry: LoreEntry) => keys.flatMap((raw) => toKey(raw, entry) ?? [])
  let pending = entries.map((entry) => ({
    entry,
    keys: toKeys(entry.keys, entry),
    secondary: entry.secondaryKeys?.length ? toKeys(entry.secondaryKeys, entry) : undefined,
    hit: false,
    secondaryHit: false,
  }))
  const found: LoreEntry[] = []
  let text = [...texts, ...(recursive ? seed.map((entry) => entry.content) : [])].join('\n')
  for (let round = 0; round <= MAX_RECURSION && text && pending.length; round++) {
    let exact: ((key: Key) => boolean) | undefined
    let folded: ((key: Key) => boolean) | undefined
    const current = text
    const occurs = (key: Key) => {
      if (key.ignoreCase) {
        folded ??= createSearch(current.toLowerCase())
        return folded(key)
      }
      exact ??= createSearch(current)
      return exact(key)
    }
    const added: LoreEntry[] = []
    pending = pending.filter((candidate) => {
      candidate.hit ||= candidate.keys.some(occurs)
      candidate.secondaryHit ||= !candidate.secondary || candidate.secondary.some(occurs)
      if (!candidate.hit || !candidate.secondaryHit) return true
      added.push(candidate.entry)
      return false
    })
    found.push(...added)
    text = recursive ? added.map((entry) => entry.content).join('\n') : ''
  }
  return found
}

export function selectLore(
  lorebook: Lorebook,
  recentTexts: readonly string[],
  countTokens: (text: string) => number
): LoreSelection {
  const enabled = lorebook.entries.filter((entry) => entry.enabled)
  const constant = enabled.filter((entry) => entry.constant)
  const recent = recentTexts.slice(-(lorebook.scanDepth ?? DEFAULT_SCAN_DEPTH))
  const keyed = enabled.filter((entry) => !entry.constant)
  // A scene's text does not lead to other entries: it names much of the cast and would keep them all in use.
  const found = new Set([
    ...match(
      keyed.filter((entry) => !entry.scene),
      recent,
      constant.filter((entry) => !entry.scene),
      !!lorebook.recursive
    ),
    ...match(
      keyed.filter((entry) => entry.scene),
      recent,
      [],
      false
    ),
  ])
  // Book order, not the order of discovery, settles equal `order` values.
  const triggered = enabled.filter((entry) => found.has(entry))

  const budget = lorebook.tokenBudget ?? DEFAULT_LORE_TOKEN_BUDGET
  const kept = new Set<LoreEntry>()
  const overBudget: LoreEntry[] = []
  const fill = (entries: LoreEntry[], stopWhenFull: boolean) => {
    let used = 0
    let full = false
    for (const entry of entries) {
      const cost = budget > 0 ? countTokens(entry.content) : 0
      if (!full && budget > 0 && used + cost <= budget) {
        used += cost
        kept.add(entry)
      } else {
        overBudget.push(entry)
        // Unless it could never fit, everything older goes too, so the summaries have no gap.
        full ||= stopWhenFull && cost <= budget
      }
    }
  }
  const all = [...constant, ...triggered]
  fill(
    all
      .filter((entry) => !entry.scene)
      .sort(
        (a, b) =>
          Number(!!b.constant) - Number(!!a.constant) || (b.priority ?? 0) - (a.priority ?? 0) || a.order - b.order
      ),
    false
  )
  // Scenes have a budget of their own, so a long story does not push out the rest of the lorebook.
  fill(
    all.filter((entry) => entry.scene).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || b.order - a.order),
    true
  )

  const byOrder = (entries: LoreEntry[]) => entries.sort((a, b) => a.order - b.order)
  return {
    constant: byOrder(constant.filter((entry) => kept.has(entry))),
    triggered: byOrder(triggered.filter((entry) => kept.has(entry))),
    overBudget: byOrder(overBudget),
  }
}
