/** Story memory against the real SQLite row store and the app's own session commands. */
import {
  createForkCommandIdentity,
  ForkService,
  RowBackedSessionRepository,
  SessionEventBus,
  SessionRowWriteQueue,
  SessionService,
  SessionWriteCoordinator,
} from '@chatbox/core/application/session'
import { InMemorySessionRecordStore, SqlSessionRowStore } from '@chatbox/core/persistence'
import { applyStoryToMessages, type SessionStory } from '@chatbox/core/story'
import { InMemorySessionRepository } from '@chatbox/core/testing'
import type { Message, Session } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copiedMessageId } from '../../../../packages/chatbox-core/src/application/session/session-thread-copy'
import {
  type NodeSessionRowSqlDatabase,
  openNodeSessionRowDatabase,
} from '../../../../packages/chatbox-core/src/persistence/node-sqlite.test-support'

const { chatMock, holder } = vi.hoisted(() => ({
  chatMock: vi.fn(),
  holder: {} as { sessions?: unknown },
}))

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    get sessions() {
      return holder.sessions
    },
  },
}))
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
vi.mock('@/packages/context-management/context-pressure', () => ({ getEffectiveContextWindow: () => undefined }))
vi.mock('../settingsStore', () => ({ settingsStore: { getState: () => ({ getSettings: () => ({}) }) } }))
vi.mock('./session-settings', () => {
  const header = async (id: string) => (await (holder.sessions as SessionService).getSessionHeader(id))?.header ?? null
  return {
    getSessionHeader: header,
    getSessionSettings: async (id: string) => (await header(id))?.settings ?? {},
  }
})

import { draftScene, saveScene, updateStoryState } from './story-memory'
import { resolveStoryForRequest, walkPathBack } from './story-request'

const msg = (id: string, role: Message['role'] = 'user', extra: Partial<Message> = {}): Message => ({
  id,
  role,
  contentParts: [{ type: 'text', text: id }],
  ...extra,
})
const state = (place: string) => ({ place, present: [], relationships: [], openThreads: [] })
const story = async () => (await service.getSessionHeader(id))?.header.settings?.story
const revision = async () => (await service.getSessionHeader(id))?.revision ?? 0
const read = async (sessionId: string, messageId: string) =>
  (await service.readSessionMessages({ sessionId, messageIds: [messageId] }))?.messages[0]
const signal = () => new AbortController().signal
const answer = { contentParts: [{ type: 'text', text: 'Title\n\nSummary.' }] }

/** What a request made now would hold, for a reply after `anchor`. */
async function sent(anchor: string, sessionId = id) {
  const settings = (await service.getSessionHeader(sessionId))?.header.settings?.story
  if (!settings) throw new Error('no story')
  const result = await resolveStoryForRequest(sessionId, settings, [], anchor)
  return { scenes: result.story.lorebook?.entries.map((entry) => entry.scene?.lastMessageId), state: result.state }
}

async function summarize(sessionId = id) {
  const draft = await draftScene(sessionId, { signal: signal() })
  await saveScene(sessionId, draft)
  return draft
}

let database: NodeSessionRowSqlDatabase
let rows: SqlSessionRowStore
let service: SessionService
let repository: RowBackedSessionRepository
let nextId = 0
const id = 'story-session'

async function seed(messages: Message[], extra: Partial<Session> = {}) {
  await repository.createSessionRows(
    {
      id,
      name: 'Story',
      type: 'chat',
      settings: { provider: 'openai', modelId: 'm', story: { characterName: 'Vell', trackState: true } },
      ...extra,
    },
    messages
  )
}

const short = () => [
  msg('u1'),
  msg('a1', 'assistant', { storyState: state('the mill') }),
  msg('u2'),
  msg('a2', 'assistant', { storyState: state('the gate') }),
]

beforeEach(async () => {
  chatMock.mockReset().mockResolvedValue(answer)
  database = openNodeSessionRowDatabase()
  rows = new SqlSessionRowStore(database)
  const data = new RowBackedSessionRepository({
    records: new InMemorySessionRecordStore(),
    rows,
    writes: new SessionRowWriteQueue((_id, operation) => operation()),
  })
  repository = Object.assign(data, { meta: new InMemorySessionRepository().meta })
  service = new SessionService(
    repository as never,
    new SessionWriteCoordinator(repository as never),
    new SessionEventBus(),
    { createId: () => `created-${++nextId}` }
  )
  holder.sessions = service
  await service.initialize()
})
afterEach(() => database.close())

const identity = () => createForkCommandIdentity({ createId: () => `fork-${++nextId}`, now: Date.now })

describe('story memory in SQLite', () => {
  it('regenerate: the new reply has no state and the old scene is not sent', async () => {
    await seed(short())
    await summarize()
    expect((await sent('a2')).scenes).toEqual(['a2'])

    const result = await service.executeStructureCommand(id, {
      action: 'message-retry',
      messageId: 'a2',
      reply: msg('a3', 'assistant'),
      identity: identity(),
    })
    const replyId = result?.replyMessageId as string

    expect((await read(id, replyId))?.storyState).toBeUndefined()
    expect((await read(id, 'a2'))?.storyState).toEqual(state('the gate'))
    expect(await sent(replyId)).toEqual({ scenes: [], state: state('the mill') })
    // The dropped scene's messages are summed up again, and the range says so.
    expect((await draftScene(id, { signal: signal() })).range).toMatchObject({ firstMessageId: 'u1', messageCount: 4 })

    // Back on the old branch the scene counts again.
    const forks = new ForkService(
      { executeStructureCommand: (...args) => service.executeStructureCommand(...args) },
      { createId: () => `fork-${++nextId}`, now: Date.now },
      () => ({ compactionRunning: false, activeGenerationMessageIds: new Set() })
    )
    await forks.switch(id, 'u2', 'prev')
    expect((await sent('a2')).scenes).toEqual(['a2'])
  })

  it('copy and fork keep states and scenes', async () => {
    await seed(short())
    await summarize()
    for (const appendForkMarker of [false, true]) {
      const copy = await service.copySession({
        sessionId: id,
        expectedRevision: await revision(),
        scope: { type: 'session' },
        appendForkMarker,
      })
      const end = copiedMessageId(copy.id, 'a2')
      expect((await read(copy.id, end))?.storyState).toEqual(state('the gate'))
      expect(await sent(end, copy.id)).toEqual({ scenes: [end], state: state('the mill') })
      // The scene still marks how far the story is summed up.
      await expect(draftScene(copy.id, { signal: signal() })).rejects.toMatchObject({ code: 'nothing-to-summarize' })
    }
  })

  it('new thread: scenes go along, states stay with their messages', async () => {
    await seed(short())
    await summarize()
    await service.executeStructureCommand(id, {
      action: 'thread-create',
      archiveId: 'new-thread',
      now: 2,
      systemMessageId: 'system-2',
      defaultSystemPrompt: 'Be Vell.',
    })
    await service.insertMessages(id, [msg('n1'), msg('n2', 'assistant')])

    expect((await read(id, 'a2'))?.storyState).toEqual(state('the gate'))
    expect(await sent('n2')).toEqual({ scenes: ['a2'], state: undefined })
    expect((await draftScene(id, { signal: signal() })).range).toMatchObject({ firstMessageId: 'n1', messageCount: 2 })

    // The old thread moved to a chat of its own.
    const moved = await service.copySessionThread({
      sessionId: id,
      // The archived thread keeps the chat's id.
      threadId: id,
      expectedRevision: await revision(),
    })
    const end = copiedMessageId(moved.id, 'a2')
    expect((await read(moved.id, end))?.storyState).toEqual(state('the gate'))
    expect((await sent(end, moved.id)).scenes).toEqual([end])
  })

  it('a deleted last message does not start the next scene over', async () => {
    await seed(short())
    const first = await summarize()
    expect(first.tailMessageIds).toEqual(['u1', 'a1', 'u2'])
    await service.removeMessage(id, 'a2')
    await service.insertMessages(id, [msg('u3'), msg('a3', 'assistant')])

    expect((await sent('a3')).scenes).toEqual(['a2'])
    expect((await draftScene(id, { signal: signal() })).range).toMatchObject({ firstMessageId: 'u3', messageCount: 2 })
  })

  const long = () =>
    Array.from({ length: 130 }, (_, i) =>
      msg(`m${i}`, i % 2 ? 'assistant' : 'user', i === 51 ? { storyState: state('far back') } : {})
    )

  it('walks a path longer than several pages, also while a reply moves the revision', async () => {
    await seed(long())
    const spy = vi.spyOn(service, 'readSessionTranscriptWindow')
    const seen: string[] = []
    for await (const message of walkPathBack(id)) {
      seen.push(message.id)
      // Between the first and second page.
      if (seen.length === 10) await service.updateMessage(id, 'm129', (current) => ({ ...(current as Message) }))
    }
    expect(seen).toEqual(
      long()
        .map((message) => message.id)
        .reverse()
    )
    const results = await Promise.allSettled(spy.mock.results.map((result) => result.value))
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    spy.mockRestore()
  })

  it('a compacted chat: state and scenes come from the whole path', async () => {
    await seed([...long(), msg('sum', 'assistant', { isSummary: true })])
    const snapshot = await rows.readSnapshot(id)
    if (!snapshot) throw new Error('no chat')
    snapshot.rows.threads[0].compactionPoints = [{ boundaryMessageId: 'm129', summaryMessageId: 'sum', createdAt: 1 }]
    await rows.writeRows({ ...snapshot, revision: snapshot.revision + 1 }, snapshot.revision)
    await summarize()
    await service.insertMessages(id, [msg('last')])
    const settings = await story()
    if (!settings) throw new Error('no story')
    const request = await service.getSessionContextSource({ sessionId: id, targetMessageId: 'last' })
    // The request holds only the summary, the boundary and the new message.
    expect(request?.candidateMessages.length).toBeLessThan(5)
    const result = await resolveStoryForRequest(id, settings, request?.candidateMessages ?? [], 'last')
    expect(result.state).toEqual(state('far back'))
    expect(result.story.lorebook?.entries).toHaveLength(1)
    expect((await draftScene(id, { signal: signal() })).range).toMatchObject({ firstMessageId: 'last' })
  })

  it('clearing a chat switches its scenes off; a later scene starts after the clearing', async () => {
    const manual = { id: 'm', title: '', keys: [], content: 'manual', constant: true, enabled: true, order: 0 }
    await seed([msg('s', 'system'), msg('u1'), msg('a1', 'assistant')], {
      settings: {
        story: {
          characterName: 'Ann',
          trackState: true,
          greetings: ['Hello.', 'Good evening.'],
          lorebook: { entries: [manual] },
        },
      },
    })
    await summarize()

    await service.executeStructureCommand(id, { action: 'session-clear', scope: 'all' })

    const cleared = await story()
    expect(cleared).toMatchObject({ characterName: 'Ann', trackState: true, greetings: ['Hello.', 'Good evening.'] })
    expect(cleared?.lorebook?.entries).toEqual([
      expect.objectContaining({ id: 'm', enabled: true }),
      expect.objectContaining({ content: 'Summary.', enabled: false }),
    ])
    const applied = applyStoryToMessages([msg('n0')], cleared as SessionStory, {
      countTokens: (text) => text.length,
      constantLore: 'system',
    })
    expect(JSON.stringify(applied)).not.toContain('Summary.')
    expect(JSON.stringify(applied)).toContain('manual')

    await service.insertMessages(id, [msg('n1'), msg('n2', 'assistant')])
    chatMock.mockClear()
    const draft = await summarize()
    expect(draft.range).toMatchObject({ firstMessageId: 'n1', lastMessageId: 'n2' })
    expect(JSON.stringify(chatMock.mock.calls)).not.toContain('Summary.')
    expect((await story())?.lorebook?.entries.at(-1)).toMatchObject({ enabled: true })
  })

  it('clearing the current thread leaves scenes on; a chat without scenes keeps its settings', async () => {
    await seed([msg('u1'), msg('a1', 'assistant')], { settings: { story: { characterName: 'Ann' } } })
    const before = (await service.getSessionHeader(id))?.header.settings
    await service.executeStructureCommand(id, { action: 'session-clear', scope: 'all' })
    expect((await service.getSessionHeader(id))?.header.settings).toEqual(before)

    await service.insertMessages(id, [msg('u2'), msg('a2', 'assistant')])
    await summarize()
    await service.executeStructureCommand(id, { action: 'session-clear', scope: 'active' })
    expect((await story())?.lorebook?.entries).toEqual([expect.objectContaining({ enabled: true })])
  })

  it('deleting a thread keeps scenes on until the chat is left empty', async () => {
    await seed(short())
    await summarize()
    await service.executeStructureCommand(id, {
      action: 'thread-create',
      archiveId: 'new-thread',
      now: 2,
      systemMessageId: 'system-2',
      defaultSystemPrompt: 'Be Vell.',
    })
    const enabled = async () => (await story())?.lorebook?.entries.map((entry) => entry.enabled)

    // Back to the earlier thread: the story goes on.
    await service.executeStructureCommand(id, { action: 'thread-delete', threadId: 'new-thread' })
    expect(await read(id, 'a2')).toBeDefined()
    expect(await enabled()).toEqual([true])

    await service.executeStructureCommand(id, { action: 'thread-delete', threadId: id })
    expect(await read(id, 'a2')).toBeUndefined()
    expect(await enabled()).toEqual([false])
    expect((await story())?.lorebook?.entries[0].content).toBe('Summary.')
  })

  it('updates the state of a reply', async () => {
    await seed(short())
    chatMock.mockResolvedValue({ contentParts: [{ type: 'text', text: JSON.stringify(state('the hill')) }] })
    expect(await updateStoryState(id, 'a2')).toBe('stored')
    expect((await read(id, 'a2'))?.storyState).toEqual(state('the hill'))
  })
})
