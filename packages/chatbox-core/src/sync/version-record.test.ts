import { describe, expect, it } from 'vitest'
import {
  type ChatState,
  commitVersion,
  compareVersions,
  parseStoredVersionRecord,
  parseVersionRecord,
  planTake,
  planUnite,
  VERSION_RECORD_LIMITS,
  type VersionRecord,
} from './version-record'

const record = (
  heads: string[],
  history: string[] = [],
  hash: string | null = `hash-${heads.join()}`,
  merged: string[] = []
): VersionRecord => ({ format: 1, heads, history, hash, merged })

const chat = (hash: string | null, stored: ChatState['record'] = null, chatId = 'chat-1'): ChatState => ({
  chatId,
  hash,
  record: stored,
})

const ids = () => {
  let n = 0
  return () => `v${++n}`
}

function committed(state: ChatState) {
  const result = commitVersion(state, ids())
  if (result.status === 'absent') throw new Error('absent')
  return result
}

describe('commitVersion', () => {
  it('has nothing to do for a chat that never existed', () => {
    expect(commitVersion(chat(null), ids())).toEqual({ status: 'absent' })
  })

  it('derives the first version id from chat id and content', () => {
    const first = committed(chat('a')).record
    expect(first.heads[0]).toMatch(/^f:[0-9a-f]{32}$/)
    expect(committed(chat('a')).record).toEqual(first)
    expect(committed(chat('b')).record.heads).not.toEqual(first.heads)
    expect(committed(chat('a', null, 'chat-2')).record.heads).not.toEqual(first.heads)
    // the encoding keeps the boundary between chat id and hash
    expect(committed(chat('bc', null, 'a')).record.heads).not.toEqual(committed(chat('c', null, 'ab')).record.heads)
  })

  it('leaves an unchanged chat alone', () => {
    const stored = record(['v0'], [], 'a')
    expect(commitVersion(chat('a', stored), ids())).toEqual({ status: 'unchanged', record: stored })
  })

  it('gives changed content a random version that supersedes the old heads', () => {
    const result = commitVersion(chat('b', record(['x', 'y'], ['w'], 'a', ['m'])), ids())
    expect(result).toMatchObject({
      status: 'new',
      record: { heads: ['v1'], history: ['w', 'x', 'y'], hash: 'b', merged: ['m'] },
      write: { reason: 'commit', content: 'keep', saveRecovery: false, expect: { hash: 'b' } },
    })
  })

  it('keeps a record for a deleted chat', () => {
    const result = committed(chat(null, record(['x'], [], 'a')))
    expect(result.record).toMatchObject({ heads: ['v1'], history: ['x'], hash: null })
  })

  it('starts a new line with a random id after a reset', () => {
    const result = committed(chat('a', { format: 1, reset: true }))
    expect(result.record).toEqual(record(['v1'], [], 'a'))
  })
})

describe('compareVersions', () => {
  it('is ahead when their version is in my history', () => {
    expect(compareVersions(record(['b'], ['a']), record(['a'])).relation).toBe('ahead')
  })

  it('is behind when my version is in their history, or I have none', () => {
    expect(compareVersions(record(['a']), record(['b'], ['a'])).relation).toBe('behind')
    expect(compareVersions(null, record(['b'])).relation).toBe('behind')
  })

  it('is the same on a shared head or equal content', () => {
    expect(compareVersions(record(['a', 'b']), record(['a', 'c'])).relation).toBe('same')
    expect(compareVersions(record(['a'], [], 'h'), record(['b'], [], 'h')).relation).toBe('same')
    expect(compareVersions(record(['a'], [], null), record(['b'], [], null)).relation).toBe('same')
  })

  it('is a clash when neither knows the other', () => {
    expect(compareVersions(record(['b'], ['a']), record(['c'], ['a']))).toEqual({
      relation: 'clash',
      mineOnly: ['b'],
      theirsOnly: ['c'],
    })
  })
})

describe('planTake', () => {
  it('replaces the content, joins histories and keeps the old content for recovery', () => {
    const write = planTake(chat('h-a', record(['a'], ['z'], 'h-a', ['m1'])), record(['b'], ['a'], 'h-b', ['m2']))
    expect(write).toMatchObject({ reason: 'take', content: 'incoming', saveRecovery: true })
    expect(write.record).toEqual(record(['b'], ['a', 'z'], 'h-b', ['m1', 'm2']))
  })

  it('deletes when their version is a deletion', () => {
    const write = planTake(chat('h-a', record(['a'], [], 'h-a')), record(['b'], ['a'], null))
    expect(write).toMatchObject({ content: 'delete', saveRecovery: true })
  })

  it('creates a chat that is new here without a recovery entry', () => {
    expect(planTake(chat(null), record(['b']))).toMatchObject({ content: 'incoming', saveRecovery: false })
  })

  it('drops their heads that my history already supersedes', () => {
    const write = planTake(chat('h', record(['a'], ['old'], 'h')), record(['old', 'b'], ['a'], 'h2'))
    expect(write.record).toMatchObject({ heads: ['b'], history: ['a', 'old'] })
  })
})

describe('planUnite', () => {
  it('unites both heads and both histories and keeps my content', () => {
    const write = planUnite(chat('h', record(['a'], ['x'], 'h')), record(['b'], ['y'], 'h'))
    expect(write).toMatchObject({ reason: 'unite', content: 'keep', saveRecovery: false })
    expect(write.record).toEqual(record(['a', 'b'], ['x', 'y'], 'h'))
  })
})

describe('parseVersionRecord', () => {
  const valid = record(['a'], ['b'], 'h')

  it('accepts a record that survived JSON', () => {
    expect(parseVersionRecord(JSON.parse(JSON.stringify(valid)))).toEqual({ ok: true, record: valid })
    expect(parseVersionRecord({ ...valid, hash: null }).ok).toBe(true)
  })

  it.each([
    ['not an object', 'record'],
    ['a missing field', { format: 1, heads: ['a'], history: [], hash: 'h' }],
    ['an unknown field', { ...valid, extra: 1 }],
    ['an unknown format', { ...valid, format: 2 }],
    ['no heads', { ...valid, heads: [] }],
    ['a repeated head', { ...valid, heads: ['a', 'a'] }],
    ['overlapping heads and history', { ...valid, history: ['a'] }],
    ['a non-string id', { ...valid, history: [1] }],
    ['an empty hash', { ...valid, hash: '' }],
    ['an oversized id', { ...valid, heads: ['a'.repeat(VERSION_RECORD_LIMITS.idLength + 1)] }],
    ['too many heads', { ...valid, heads: Array.from({ length: VERSION_RECORD_LIMITS.heads + 1 }, (_, i) => `h${i}`) }],
    [
      'too much history',
      { ...valid, history: Array.from({ length: VERSION_RECORD_LIMITS.history + 1 }, (_, i) => `h${i}`) },
    ],
    ['a reset record', { format: 1, reset: true }],
  ])('rejects %s', (_name, input) => {
    expect(parseVersionRecord(input).ok).toBe(false)
  })

  it('allows a reset record only from local storage', () => {
    expect(parseStoredVersionRecord({ format: 1, reset: true }).ok).toBe(true)
  })
})
