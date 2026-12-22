import type { Message } from '@shared/types'
import { describe, expect, test } from 'vitest'
import { getOpeningMessageIds, getStoryStatus } from './story-rows'

const state = { present: [], relationships: [], openThreads: [] }
const row = (id: string, role: Message['role'], extra: Partial<Message> = {}, parent?: string, threadId = 't') => ({
  threadId,
  messageId: id,
  parentMessageId: parent ?? null,
  message: { id, role, contentParts: [], ...extra } as Message,
})
const status = (rows: ReturnType<typeof row>[], options: { atTail?: boolean; tracking?: boolean } = {}) =>
  Object.fromEntries(getStoryStatus(rows, { activeThreadId: 't', atTail: true, tracking: true, ...options }))
const reply = (id: string, extra: Partial<Message> = {}, threadId?: string) =>
  row(id, 'assistant', { model: 'm', ...extra }, 'u', threadId)

describe('getStoryStatus', () => {
  test('shows only the latest state of the open thread', () => {
    const rows = [reply('a', { storyState: state }), reply('b', { storyState: state })]
    expect(status(rows)).toEqual({ b: 'show' })
    expect(status([reply('old', { storyState: state }, 'other')])).toEqual({})
  })

  test('offers an update on a last reply without state only while tracking', () => {
    const rows = [reply('a', { storyState: state }), reply('b')]
    expect(status(rows)).toEqual({ a: 'show', b: 'offer' })
    expect(status(rows, { tracking: false })).toEqual({ a: 'show' })
  })

  test('offers nothing for a greeting or a user message', () => {
    expect(status([row('g', 'assistant')])).toEqual({})
    expect(status([row('u', 'user')])).toEqual({})
  })

  test('says nothing while newer messages are not loaded', () => {
    expect(status([reply('a', { storyState: state })], { atTail: false })).toEqual({})
  })
})

test('a greeting is a reply without a model that opens its thread', () => {
  const ids = getOpeningMessageIds([
    row('s', 'system'),
    row('greeting', 'assistant', {}, 's'),
    row('u', 'user', {}, 'greeting'),
    row('later', 'assistant', {}, 'u'),
    row('alone', 'assistant'),
    row('model', 'assistant', { model: 'm' }),
    row('cut', 'assistant', {}, 'not-loaded'),
  ])
  expect([...ids]).toEqual(['greeting', 'alone'])
})
