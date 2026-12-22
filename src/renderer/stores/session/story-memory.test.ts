import { InMemorySessionRepository } from '@chatbox/core/testing'
import type { Message, Session } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { chatMock, sessions, holder, contextWindow } = vi.hoisted(() => ({
  chatMock: vi.fn(),
  sessions: {} as Record<string, unknown>,
  holder: {} as { repository?: unknown },
  contextWindow: { value: undefined as number | undefined },
}))

vi.mock('@/app/renderer-application', () => ({ rendererApplication: { sessions } }))
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ warn: vi.fn(), error: vi.fn() }) }))
vi.mock('@/adapters', () => ({
  createModel: vi.fn(async () => ({ isSupportSystemMessage: () => true, chat: chatMock })),
}))
vi.mock('@/packages/model-calls/message-utils', () => ({
  convertToModelMessages: vi.fn(async (messages: Message[]) => messages),
}))
vi.mock('@/packages/context-management/summary-generator', () => ({
  pickSummaryModelSettings: (_global: unknown, session: unknown) => session,
}))
vi.mock('@/packages/context-management/context-pressure', () => ({
  getEffectiveContextWindow: () => contextWindow.value,
}))
vi.mock('../settingsStore', () => ({ settingsStore: { getState: () => ({ getSettings: () => ({}) }) } }))
vi.mock('./session-settings', () => {
  const header = async (id: string) =>
    (await (holder.repository as InMemorySessionRepository).getSessionHeader(id))?.header ?? null
  return {
    getSessionHeader: header,
    getSessionSettings: async (id: string) => (await header(id))?.settings ?? {},
  }
})

import {
  draftScene,
  saveScene,
  setStoryState,
  updateStoryState,
  updateStoryStateAfterReply,
  useStoryStateActivity,
} from './story-memory'
import { resolveStoryForRequest } from './story-request'

const msg = (id: string, role: Message['role'], text = id, extra: Partial<Message> = {}): Message => ({
  id,
  role,
  contentParts: [{ type: 'text', text }],
  ...extra,
})
const state = (place: string) => ({ place, present: [], relationships: [], openThreads: [] })
const answer = (text: string) => ({ contentParts: [{ type: 'text', text }] })
const stateAnswer = (place: string) => answer(JSON.stringify(state(place)))
const sceneEntry = (last: string, extra = {}) => ({
  id: last,
  keys: [],
  content: `up to ${last}`,
  enabled: true,
  constant: true,
  order: 1,
  scene: { firstMessageId: 'u1', lastMessageId: last },
  ...extra,
})
/** The user text of the latest model request. */
const asked = () => (chatMock.mock.calls.at(-1)?.[0] as Message[]).at(-1)?.contentParts[0] as { text: string }

let repository: InMemorySessionRepository
let nextId = 0
let id: string

async function seed(extra: Partial<Session> = {}) {
  const session: Session = {
    id,
    name: 'Story',
    type: 'chat',
    settings: { provider: 'openai', modelId: 'm', story: { characterName: 'Vell', trackState: true } },
    messages: [msg('u1', 'user'), msg('a1', 'assistant'), msg('u2', 'user'), msg('a2', 'assistant')],
    ...extra,
  }
  await repository.seedSession(session)
  return session
}
const read = async (messageId: string) =>
  (await repository.readSessionMessages({ sessionId: id, messageIds: [messageId] }))?.messages[0]
const story = async () => (await repository.getSessionHeader(id))?.header.settings?.story

beforeEach(() => {
  chatMock.mockReset()
  contextWindow.value = undefined
  repository = new InMemorySessionRepository()
  holder.repository = repository
  id = `session-${++nextId}`
  for (const name of [
    'readSessionMessages',
    'readSessionTranscriptWindow',
    'readSessionSearchCandidates',
    'readSessionConversationState',
  ] as const) {
    sessions[name] = (request: never) => repository[name](request)
  }
  sessions.updateMessage = (sessionId: string, messageId: string, updater: (message: Message) => Message) =>
    repository.executeSessionCommand(sessionId, { type: 'update', messageId, updater: updater as never })
  sessions.updateSessionHeader = (sessionId: string, updater: never) =>
    repository.executeSessionCommand(sessionId, { type: 'header', updater })
})

describe('story state', () => {
  it('stores a state made from the previous one and the messages since', async () => {
    await seed({
      messages: [
        msg('u1', 'user', 'long ago'),
        msg('a1', 'assistant', 'also long ago', { storyState: state('the mill') }),
        msg('u2', 'user', 'walk north'),
        msg('a2', 'assistant', 'we arrive'),
      ],
    })
    chatMock.mockResolvedValue(stateAnswer('the gate'))

    expect(await updateStoryState(id, 'a2')).toBe('stored')

    expect((await read('a2'))?.storyState).toEqual(state('the gate'))
    expect(asked().text).toContain('the mill')
    expect(asked().text).toContain('walk north')
    expect(asked().text).not.toContain('long ago')
    expect(useStoryStateActivity.getState().pending).toEqual({})
  })

  it.each([
    ['an unusable answer', async () => answer('I cannot say.')],
    ['a failing model', () => Promise.reject(new Error('down'))],
  ])('stores nothing after %s', async (_name, chat) => {
    await seed()
    chatMock.mockImplementation(chat)
    expect(await updateStoryState(id, 'a2')).toBe('failed')
    expect((await read('a2'))?.storyState).toBeUndefined()
  })

  it('drops the result when the reply changed or the user wrote the state meanwhile', async () => {
    await seed()
    chatMock.mockImplementationOnce(async () => {
      await (sessions.updateMessage as CallableFunction)(id, 'a2', (m: Message) => msg(m.id, m.role, 'rewritten'))
      return stateAnswer('the gate')
    })
    expect(await updateStoryState(id, 'a2')).toBe('failed')
    expect((await read('a2'))?.storyState).toBeUndefined()

    chatMock.mockImplementationOnce(async () => {
      await setStoryState(id, 'a2', state('mine'))
      return stateAnswer('the gate')
    })
    expect(await updateStoryState(id, 'a2')).toBe('failed')
    expect((await read('a2'))?.storyState).toEqual(state('mine'))
  })

  it('runs one update at a time and replaces a waiting older one', async () => {
    await seed({
      messages: ['u1', 'a1', 'a2', 'a3'].map((name, i) => msg(name, i ? 'assistant' : 'user')),
    })
    let release = () => {}
    chatMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(stateAnswer('one'))
        })
    )
    chatMock.mockResolvedValue(stateAnswer('three'))

    const first = updateStoryState(id, 'a1')
    const second = updateStoryState(id, 'a2')
    const third = updateStoryState(id, 'a3')
    expect(await second).toBe('replaced')
    expect(Object.keys(useStoryStateActivity.getState().pending)).toEqual(['a1', 'a3'])
    await vi.waitFor(() => expect(chatMock).toHaveBeenCalledTimes(1))
    release()

    expect(await Promise.all([first, third])).toEqual(['stored', 'stored'])
    expect(chatMock).toHaveBeenCalledTimes(2)
    expect((await read('a2'))?.storyState).toBeUndefined()
  })

  it('runs after a reply only when the chat tracks it, in Chat Mode', async () => {
    chatMock.mockResolvedValue(stateAnswer('x'))
    for (const settings of [
      { story: { characterName: 'Vell' } },
      {
        story: { characterName: 'Vell', trackState: true },
        agentMode: { value: 'on' as const, locked: true, lockReason: 'message_sent' as const },
      },
    ]) {
      id = `session-${++nextId}`
      await seed({ settings })
      updateStoryStateAfterReply(id, msg('a2', 'assistant'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(chatMock).not.toHaveBeenCalled()

    id = `session-${++nextId}`
    await seed()
    updateStoryStateAfterReply(id, msg('a2', 'assistant'))
    await vi.waitFor(async () => expect((await read('a2'))?.storyState).toEqual(state('x')))
  })
})

describe('request', () => {
  // Branch `b` was left: the chosen path is u1, a1, u2, a2. An older thread holds `old`.
  const branched = {
    threads: [{ id: 'old-thread', name: 'Before', createdAt: 1, messages: [msg('old', 'assistant')] }],
    messageForksHash: {
      u2: {
        position: 0,
        createdAt: 1,
        lists: [
          { id: 'l1', messages: [] },
          { id: 'l2', messages: [msg('b', 'assistant', 'b', { storyState: state('wrong branch') })] },
        ],
      },
    },
  }

  it('leaves out only the scenes of branches not taken', async () => {
    const session = await seed(branched)
    const entries = ['a1', 'b', 'old', 'deleted'].map((last) => sceneEntry(last))
    const result = await resolveStoryForRequest(session.id, { characterName: 'Vell', lorebook: { entries } }, [], 'a2')
    expect(result.story.lorebook?.entries.map((entry) => entry.id)).toEqual(['a1', 'old', 'deleted'])
  })

  it('takes the latest state of the real path before the reply, not only of the request', async () => {
    await seed({
      ...branched,
      messages: [
        msg('u1', 'user'),
        msg('a1', 'assistant', 'a1', { storyState: state('the mill') }),
        ...Array.from({ length: 60 }, (_, i) => msg(`u${i + 2}`, 'user')),
        msg('a2', 'assistant', 'a2', { storyState: state('its own') }),
      ],
      messageForksHash: undefined,
    })
    const tracked = { characterName: 'Vell', trackState: true }
    expect((await resolveStoryForRequest(id, tracked, [msg('u61', 'user')], 'a2')).state).toEqual(state('the mill'))
    expect((await resolveStoryForRequest(id, { characterName: 'Vell' }, [], 'a2')).state).toBeUndefined()
  })
})

describe('scenes', () => {
  it('drafts from the messages after the last scene on the path, then saves', async () => {
    await seed({
      settings: {
        provider: 'openai',
        modelId: 'm',
        story: { characterName: 'Vell', lorebook: { entries: [sceneEntry('a1', { priority: 1 })] } },
      },
    })
    chatMock.mockResolvedValue(answer('The walk\n\nThey walked.'))

    const draft = await draftScene(id, { signal: new AbortController().signal })

    expect(draft).toEqual({
      range: { firstMessageId: 'u2', lastMessageId: 'a2', messageCount: 2 },
      name: 'The walk',
      content: 'They walked.',
      tailMessageIds: ['u2'],
    })
    expect(asked().text).toContain('up to a1')
    expect(asked().text).not.toContain('User: u1')
    expect((await story())?.lorebook?.entries).toHaveLength(1)

    await saveScene(id, draft)
    await saveScene(id, { ...draft, content: 'They ran.' }, [' road '])
    const entries = (await story())?.lorebook?.entries
    expect(entries).toHaveLength(2)
    expect(entries?.[1]).toMatchObject({
      content: 'They ran.',
      keys: ['road'],
      constant: false,
      order: 2,
      priority: 2,
      scene: { firstMessageId: 'u2', lastMessageId: 'a2' },
    })
    await expect(draftScene(id, { signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'nothing-to-summarize',
    })
  })

  it('creates the story part of a chat without one', async () => {
    await seed({ settings: {} })
    await saveScene(id, {
      range: { firstMessageId: 'u1', lastMessageId: 'a2', messageCount: 4 },
      name: 'All',
      content: 'Everything.',
    })
    expect((await story())?.lorebook?.entries[0]).toMatchObject({ constant: true, order: 1, priority: 1 })
  })

  it('says how much of a long range the model could not read', async () => {
    contextWindow.value = 6_000
    await seed({
      messages: Array.from({ length: 8 }, (_, i) => msg(`m${i}`, 'user', `part${i} ${'word '.repeat(600)}`)),
    })
    chatMock.mockResolvedValue(answer('T\n\nS'))
    const draft = await draftScene(id, { signal: new AbortController().signal })
    expect(draft.omittedMessages).toBeGreaterThan(0)
    expect(draft.range.messageCount).toBe(8)
    expect(asked().text).toContain('part7')
    expect(asked().text).not.toContain('part0')
  })

  it.each([
    ['model', () => Promise.reject(new Error('down'))],
    ['empty', async () => answer('  ')],
  ])('reports %s', async (code, chat) => {
    await seed()
    chatMock.mockImplementation(chat)
    await expect(draftScene(id, { signal: new AbortController().signal })).rejects.toMatchObject({ code })
  })
})
