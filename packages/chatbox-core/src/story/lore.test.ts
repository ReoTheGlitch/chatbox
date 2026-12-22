import { describe, expect, it, vi } from 'vitest'
import { selectLore } from './lore'
import type { Lorebook, LoreEntry } from './types'

const entry = (id: string, extra: Partial<LoreEntry> = {}): LoreEntry => ({
  id,
  keys: [id],
  content: `about ${id}`,
  enabled: true,
  order: 0,
  ...extra,
})
const book = (entries: LoreEntry[], extra: Partial<Lorebook> = {}): Lorebook => ({ entries, ...extra })
const words = (text: string) => text.split(/\s+/).length
const ids = (entries: LoreEntry[]) => entries.map((e) => e.id)
const hits = (keys: string[], text: string, extra: Partial<LoreEntry> = {}) =>
  selectLore(book([entry('e', { keys, ...extra })]), [text], words).triggered.length === 1

describe('selectLore', () => {
  it('matches parts of words and ignores case unless told otherwise', () => {
    expect(hits(['Lamp'], 'the lamplighter')).toBe(true)
    expect(hits(['Lamp'], 'the lamplighter', { caseSensitive: true })).toBe(false)
    expect(hits(['ox'], 'a box')).toBe(true)
    expect(hits(['', '  '], 'anything')).toBe(false)
  })

  it('checks whole words for any script', () => {
    const whole = { wholeWords: true }
    expect(hits(['cat'], 'concatenate', whole)).toBe(false)
    expect(hits(['cat'], 'concatenate, then the cat.', whole)).toBe(true)
    expect(hits(['ox'], 'a box', whole)).toBe(false)
    expect(hits(['ель'], 'метель', whole)).toBe(false)
    expect(hits(['ель'], 'старая ель', whole)).toBe(true)
    expect(hits(['é'], 'café', whole)).toBe(false)
    expect(hits(['灯塔'], '那座灯塔很旧', whole)).toBe(true)
    expect(hits(['แมว'], 'ฉันมีแมวดำ', whole)).toBe(true)
    expect(hits(['Aria'], '我叫Aria啊', whole)).toBe(true)
    expect(hits(['(a)'], 'x(a)y', whole)).toBe(true)
  })

  it('only matches regular expressions that are plain text', () => {
    const regex = { regex: true }
    expect(hits(['/gate/i'], 'the GATE', regex)).toBe(true)
    expect(hits(['/gate/'], 'the GATE', regex)).toBe(false)
    expect(hits(['/ga.e/'], 'gate ga.e /ga.e/', regex)).toBe(false)
    expect(hits(['(a+)+$'], '(a+)+$', regex)).toBe(false)
    expect(hits(['gate'], 'a gate', regex)).toBe(true)
  })

  it('needs a secondary key too, and skips disabled entries', () => {
    const extra = { secondaryKeys: ['night', 'dusk'] }
    expect(hits(['gate'], 'the gate', extra)).toBe(false)
    expect(hits(['gate'], 'the gate at dusk', extra)).toBe(true)
    expect(hits(['gate'], 'gate', { enabled: false })).toBe(false)
    expect(hits(['gate'], 'gate', { secondaryKeys: [''] })).toBe(false)
  })

  it('searches only the latest messages', () => {
    const texts = ['old gate', 'a', 'b', 'c', 'd']
    expect(selectLore(book([entry('gate')]), texts, words).triggered).toEqual([])
    expect(selectLore(book([entry('gate')], { scanDepth: 5 }), texts, words).triggered).toHaveLength(1)
  })

  it('recurses when asked, also from constant entries, and terminates on cycles', () => {
    const entries = [
      entry('a', { content: 'see b' }),
      entry('b', { content: 'see a and c' }),
      entry('c'),
      entry('k', { constant: true, content: 'see d' }),
      entry('d'),
    ]
    expect(ids(selectLore(book(entries), ['a'], words).triggered)).toEqual(['a'])
    expect(ids(selectLore(book(entries, { recursive: true }), ['a'], words).triggered)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('fills the budget with constant, priority, then order, and sorts by order', () => {
    const entries = [
      entry('low', { order: 1, content: 'one two' }),
      entry('high', { order: 3, priority: 5, content: 'one two three' }),
      entry('big', { order: 0, content: 'one two three four five six' }),
      entry('always', { order: 9, constant: true, content: 'one' }),
    ]
    const result = selectLore(book(entries, { tokenBudget: 6 }), ['low high big'], words)
    expect(ids(result.constant)).toEqual(['always'])
    expect(ids(result.triggered)).toEqual(['low', 'high'])
    expect(ids(result.overBudget)).toEqual(['big'])
    const none = selectLore(book(entries, { tokenBudget: 0 }), ['low'], words)
    expect([...none.constant, ...none.triggered]).toEqual([])
  })

  it('stays fast with a full lorebook and long messages', () => {
    const filler = 'the quiet harbour keeps its lanterns burning through the night entry '
    const texts = Array.from({ length: 4 }, (_, i) => `${filler.repeat(300)} entry ${i} of many`)
    const entries = Array.from({ length: 5000 }, (_, i) =>
      entry(String(i), { keys: [`entry ${i} of`, `harbour ${i}`, `the night ${i}`], wholeWords: i % 2 === 0 })
    )
    const count = vi.fn(words)
    selectLore(book(entries), texts, count) // warm up
    count.mockClear()
    const start = performance.now()
    const result = selectLore(book(entries), texts, count)
    const elapsed = performance.now() - start
    expect(ids(result.triggered)).toEqual(['0', '1', '2', '3'])
    expect(count).toHaveBeenCalledTimes(4)
    expect(elapsed).toBeLessThan(250)
  })

  it('stops following a very long chain of entries', () => {
    const entries = Array.from({ length: 100 }, (_, i) => ({
      id: String(i),
      keys: [`link${i}x`],
      content: `see link${i + 1}x`,
      enabled: true,
      order: i,
    }))
    expect(selectLore({ entries, recursive: true }, ['link0x'], () => 1).triggered).toHaveLength(21)
  })
})

describe('selectLore with scenes', () => {
  const countTokens = (text: string) => text.length
  const base = { keys: [], enabled: true, constant: true }
  const sceneAt = (n: number, content = 'xxxx') => ({
    ...base,
    id: `s${n}`,
    content,
    order: 10 + n,
    priority: n,
    scene: { firstMessageId: `a${n}`, lastMessageId: `b${n}` },
  })
  const own = { ...base, id: 'own', content: 'yyyyyyyy', order: 0 }

  it('drops the oldest scenes first and leaves the other entries their budget', () => {
    const result = selectLore({ tokenBudget: 8, entries: [own, sceneAt(1), sceneAt(2), sceneAt(3)] }, [], countTokens)
    expect(result.constant.map((entry) => entry.id)).toEqual(['own', 's2', 's3'])
    expect(result.overBudget.map((entry) => entry.id)).toEqual(['s1'])
  })

  it('leaves no gap between kept scenes', () => {
    const entries = [sceneAt(1, 'x'), sceneAt(2, 'xxxxxx'), sceneAt(3)]
    expect(selectLore({ tokenBudget: 8, entries }, [], countTokens).constant.map((entry) => entry.id)).toEqual(['s3'])
  })

  it('does not let a scene bring up other entries', () => {
    const keyed = { id: 'k', keys: ['lantern'], content: 'k', enabled: true, order: 1 }
    const book = { recursive: true, entries: [sceneAt(1, 'the lantern'), keyed] }
    expect(selectLore(book, [], countTokens).triggered).toEqual([])
  })
})
