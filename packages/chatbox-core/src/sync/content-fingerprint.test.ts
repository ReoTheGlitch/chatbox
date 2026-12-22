import { describe, expect, it } from 'vitest'
import { convertLegacyTreeToRowFormat } from '../application/session/compatibility/row-format'
import { migrateSession } from '../application/session/compatibility/session-load'
import { createForkCommandIdentity, ForkService } from '../application/session/ForkService'
import { SessionService } from '../application/session/SessionService'
import { SessionWriteCoordinator } from '../application/session/SessionWriteCoordinator'
import { SessionEventBus } from '../application/session/session-events'
import { ThreadService } from '../application/session/ThreadService'
import { openNodeSessionRowDatabase } from '../persistence/node-sqlite.test-support'
import { SqlSessionRowStore } from '../persistence/session-row-sql'
import { decodeSessionTree } from '../session/session-tree/decode'
import { encodeSessionTree } from '../session/session-tree/encode'
import { InMemorySessionRepository } from '../testing/InMemorySessionRepository'
import type { Message, Session } from '../types/session'
import { fingerprintSessionContent } from './content-fingerprint'
import { isUntouchedStarterChat } from './content-fingerprint-starter'

const resolve = (key: string) => `hash-of-${key}`

function fingerprint(session: Session, resolver = resolve): string {
  const result = fingerprintSessionContent(session, resolver)
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.fingerprint
}

const text = (id: string, value = id, role: Message['role'] = 'user'): Message => ({
  id,
  role,
  contentParts: [{ type: 'text', text: value }],
})

const chat = (extra: Partial<Session> = {}): Session => ({
  id: 'chat',
  name: 'Invented chat',
  messages: [text('s', 'Prompt', 'system'), text('u', 'Question'), text('a', 'Answer', 'assistant')],
  ...extra,
})

const same = (left: Session, right: Session) => expect(fingerprint(left)).toBe(fingerprint(right))
const differs = (left: Session, right: Session) => expect(fingerprint(left)).not.toBe(fingerprint(right))
const withArgs = (args: unknown): Session =>
  chat({ messages: [{ id: 't', role: 'assistant', contentParts: [toolCall(args)] }] })
const toolCall = (args: unknown) =>
  ({ type: 'tool-call', state: 'result', toolCallId: 'c', toolName: 'tool', args }) as const
const say = (value: string) => chat({ messages: [text('u', value)] })

describe('canonical encoding', () => {
  it('is a versioned full SHA-256', () => {
    expect(fingerprint(chat())).toMatch(/^v1:[0-9a-f]{64}$/)
  })

  it('keeps one value across runs and platforms', () => {
    // A change here means the rules changed: raise the version prefix.
    expect(fingerprint(say('héllo 你好 😀 \ud800'))).toMatchInlineSnapshot(
      `"v1:7224667f561ac37898ebf019c6e9fc2f0944a62f7750bd715bc8da61ddb7a68d"`
    )
  })

  it('ignores key order but not array order', () => {
    same(withArgs({ a: 1, b: { c: 2, d: 3 } }), withArgs({ b: { d: 3, c: 2 }, a: 1 }))
    differs(withArgs([1, 2]), withArgs([2, 1]))
    differs(chat(), chat({ messages: [...chat().messages].reverse() }))
  })

  it('treats absent and undefined alike, and null differently inside tool data', () => {
    same(withArgs({ a: undefined }), withArgs({}))
    differs(withArgs({ a: null }), withArgs({}))
  })

  it('keeps empty arrays and objects inside tool data', () => {
    const values = [undefined, null, {}, [], '', 0, false, 'null', '0'].map((value) => fingerprint(withArgs(value)))
    expect(new Set(values).size).toBe(values.length)
  })

  it('treats empty containers of the chat structure as absent', () => {
    same(
      chat({ threads: [], messageForksHash: {}, compactionPoints: [], settings: { temperature: undefined } }),
      chat()
    )
    const [first, ...rest] = chat().messages
    same(chat({ messages: [{ ...first, files: [], links: [], errorExtra: {} }, ...rest] }), chat())
    same(chat({ starred: false, hidden: false, assistantAvatarKey: null as never }), chat())
  })

  it('reads numbers as storage does', () => {
    same(withArgs(-0), withArgs(0))
    same(withArgs(Number.NaN), withArgs(null))
    same(withArgs(Number.POSITIVE_INFINITY), withArgs(null))
  })

  it('keeps lone surrogates apart and does not normalise Unicode', () => {
    differs(say('\ud800'), say('\udc00'))
    differs(say('\ud800'), say('\ufffd'))
    differs(say('\u00e9'), say('e\u0301'))
  })

  it('cannot be fooled by moving text between neighbours', () => {
    differs(withArgs(['ab', 'c']), withArgs(['a', 'bc']))
    differs(withArgs({ a: 'b' }), withArgs(['a', 'b']))
    differs(withArgs([['a'], 'b']), withArgs([['a', 'b']]))
  })

  it('handles strings longer than the internal buffer', () => {
    const long = '长'.repeat(100_000)
    differs(say(`${long}a`), say(`${long}b`))
  })
})

describe('attachments', () => {
  const attached = (storageKey: string): Session =>
    chat({
      assistantAvatarKey: `avatar-${storageKey}`,
      backgroundImage: { type: 'storage-key', storageKey: `background-${storageKey}` },
      messages: [
        {
          id: 'u',
          role: 'user',
          contentParts: [
            { type: 'image', storageKey: `image-${storageKey}` },
            { ...toolCall({}), resultStorageKey: `result-${storageKey}`, resultImageStorageKey: `r-${storageKey}` },
          ],
          files: [{ id: storageKey, name: 'n', fileType: 't', storageKey, rawStorageKey: `raw-${storageKey}` }],
          links: [{ id: storageKey, url: 'https://example.test', title: 'x', storageKey: `link-${storageKey}` }],
        },
      ],
    })
  const stripDevice = (key: string) => `hash:${key.replace(/device-(one|two)/, 'blob')}`

  it('gives the same value for different keys holding the same content', () => {
    expect(fingerprint(attached('device-one'), stripDevice)).toBe(fingerprint(attached('device-two'), stripDevice))
  })

  it('changes when the content behind a key changes', () => {
    expect(fingerprint(chat({ assistantAvatarKey: 'k' }), () => 'one')).not.toBe(
      fingerprint(chat({ assistantAvatarKey: 'k' }), () => 'two')
    )
  })

  it('refuses, listing every unknown key', () => {
    const result = fingerprintSessionContent(attached('k'), () => undefined)
    expect(result).toEqual({
      ok: false,
      reason: 'unresolved-attachments',
      storageKeys: ['avatar-k', 'background-k', 'image-k', 'k', 'link-k', 'r-k', 'raw-k', 'result-k'],
    })
  })

  it('does not ask about the empty key of a remote picture', () => {
    const remote = chat({
      messages: [{ id: 'i', role: 'user', contentParts: [{ type: 'image', storageKey: '', url: 'https://x.test' }] }],
    })
    expect(fingerprintSessionContent(remote, () => undefined).ok).toBe(true)
  })
})

async function stored(session: Session) {
  const repository = new InMemorySessionRepository()
  await repository.seedSession(session)
  let id = 0
  const sessions = new SessionService(repository, new SessionWriteCoordinator(repository), new SessionEventBus(), {
    createId: () => `new-${++id}`,
    now: () => 500,
  })
  const threads = new ThreadService({
    sessions,
    createId: () => `new-${++id}`,
    now: () => 1000 + id,
    getDefaultSystemPrompt: () => 'Prompt',
    copyThread: async () => ({ id: 'copy', name: 'Copy' }),
  })
  const forks = new ForkService(sessions, { createId: () => `new-${++id}`, now: () => 2000 })
  const read = async () => {
    const value = await repository.inspectSession(session.id)
    if (!value) throw new Error('Missing session')
    return value
  }
  return { repository, sessions, threads, forks, read }
}

const forked = (): Session =>
  chat({
    messages: [text('s', 'Prompt', 'system'), text('u', 'Question'), text('a2', 'Second', 'assistant')],
    messageForksHash: {
      u: {
        position: 1,
        createdAt: 7,
        lists: [
          { id: 'one', messages: [text('a1', 'First', 'assistant'), text('u2', 'More')] },
          { id: 'two', messages: [] },
          { id: 'three', messages: [text('a3', 'Third', 'assistant')] },
        ],
      },
    },
  })

const threaded = (): Session =>
  chat({
    threadName: 'Current',
    threads: [
      { id: 'old-1', name: 'Older', createdAt: 1, messages: [text('o1')] },
      { id: 'old-2', name: 'Newer', createdAt: 2, messages: [text('o2')] },
    ],
  })

describe('the same chat in other shapes', () => {
  it.each([
    ['plain', chat()],
    ['forked', forked()],
    ['threaded', threaded()],
    ['summarised at a fork', summarised()],
    [
      'empty optional containers',
      chat({ threads: [], messageForksHash: {}, compactionPoints: [], settings: {}, threadName: '' }),
    ],
  ])('is unchanged by row storage: %s', async (_name, session) => {
    same(await (await stored(session)).read(), session)
  })

  // Android stores rows through this SQL store. Desktop's IndexedDB store lives in the renderer.
  it.each([
    ['forked', forked()],
    ['threaded', threaded()],
    ['summarised at a fork', summarised()],
  ])('is unchanged by SQLite rows: %s', async (_name, session) => {
    const database = openNodeSessionRowDatabase()
    try {
      const store = new SqlSessionRowStore(database)
      await store.initialize()
      const encoded = encodeSessionTree(session, { activeThreadId: 'active-thread', now: 1 })
      if (!encoded.ok) throw new Error(encoded.reason)
      const tree = convertLegacyTreeToRowFormat(encoded.tree, encoded.normalized.messageForksHash)
      const rows = { sessionId: session.id, threads: tree.threads, messages: tree.messages }
      await store.writeRows({ record: tree.session, revision: 1, rows }, null)
      const read = await store.readSnapshot(session.id)
      if (!read) throw new Error('Missing rows')
      const decoded = decodeSessionTree({ session: read.record, ...read.rows })
      if (!decoded.ok) throw new Error(decoded.reason)
      same(decoded.session, session)
    } finally {
      database.close()
    }
  })

  it('is unchanged by the legacy migration', () => {
    const legacy = {
      id: 'chat',
      name: 'Old',
      messages: [{ id: 'm', role: 'user', content: 'Hello' }],
    } as unknown as Session
    same(legacy, migrateSession(legacy))
    differs(legacy, { ...legacy, messages: [{ id: 'm', role: 'user', content: 'Hellp' }] } as unknown as Session)
  })

  it('is unchanged by switching branches, in memory and in rows', async () => {
    const h = await stored(forked())
    const before = fingerprint(await h.read())
    for (let turn = 0; turn < 3; turn += 1) {
      await h.forks.switch('chat', 'u', 'next')
      expect(fingerprint(await h.read())).toBe(before)
    }
  })

  it('ignores a new branch that holds nothing yet', async () => {
    const h = await stored(chat())
    await h.sessions.executeStructureCommand('chat', {
      action: 'fork-create',
      pivotId: 'u',
      identity: createForkCommandIdentity({ createId: () => 'branch', now: () => 3 }),
    })
    expect((await h.read()).messageForksHash).toBeDefined()
    same(await h.read(), chat())
  })

  it('notices edits, deletions and order of saved branches', () => {
    const edited = forked()
    edited.messageForksHash!.u.lists[0].messages[1] = text('u2', 'Mure')
    differs(edited, forked())
    const removed = forked()
    removed.messageForksHash!.u.lists.splice(2, 1)
    differs(removed, forked())
    const reordered = forked()
    const [one, two, three] = reordered.messageForksHash!.u.lists
    reordered.messageForksHash!.u.lists = [three, two, one]
    differs(reordered, forked())
  })

  it('tells a branch apart from a continuation', () => {
    const linear = chat({
      messages: [
        text('s', 'Prompt', 'system'),
        text('u', 'Question'),
        text('a1', 'First', 'assistant'),
        text('u2', 'More'),
      ],
    })
    const branched = chat({
      messages: [text('s', 'Prompt', 'system'), text('u', 'Question'), text('a1', 'First', 'assistant')],
      messageForksHash: {
        u: {
          position: 0,
          createdAt: 1,
          lists: [
            { id: 'x', messages: [] },
            { id: 'y', messages: [text('u2', 'More')] },
          ],
        },
      },
    })
    differs(linear, branched)
  })

  it('is unchanged by switching threads, including from an unnamed one', async () => {
    const h = await stored(chat({ threads: threaded().threads }))
    const before = fingerprint(await h.read())
    await h.threads.switch('chat', 'old-1')
    expect(fingerprint(await h.read())).toBe(before)
    await h.threads.switch('chat', 'old-2')
    expect(fingerprint(await h.read())).toBe(before)
  })

  it('ignores thread order but not where a message is', () => {
    const swapped = threaded()
    swapped.threads!.reverse()
    same(swapped, threaded())
    const moved = threaded()
    moved.threads![1].messages.push(...moved.threads![0].messages.splice(0))
    differs(moved, threaded())
  })

  it('handles thousands of nested branches without recursion', () => {
    const session = chat({ messages: [text('p0'), text('a0')], messageForksHash: {} })
    let list = session.messages
    for (let level = 0; level < 20_000; level += 1) {
      const saved = [text(`p${level + 1}`), text(`a${level + 1}`)]
      session.messageForksHash![`p${level}`] = {
        position: 0,
        createdAt: 1,
        lists: [
          { id: `c${level}`, messages: [] },
          { id: `s${level}`, messages: saved },
        ],
      }
      list = saved
    }
    expect(list).toHaveLength(2)
    expect(fingerprintSessionContent(session, resolve).ok).toBe(true)
  })

  it('reports a session it cannot read', () => {
    const broken = chat({ messages: null as never })
    expect(fingerprintSessionContent(broken, resolve)).toMatchObject({ ok: false, reason: 'invalid-session' })
  })
})

function summarised(): Session {
  const session = forked()
  session.messages.splice(2, 0, { ...text('sum', 'Summary', 'assistant'), isSummary: true })
  session.compactionPoints = [{ summaryMessageId: 'sum', boundaryMessageId: 'u', createdAt: 9 }]
  return session
}

describe('starter chats', () => {
  const starter: Session = {
    id: 'starter',
    name: 'Example',
    type: 'chat',
    starred: true,
    threads: [],
    messages: [text('s', 'You are a helpful assistant.', 'system'), text('u', 'Hi')],
  }
  const translated: Session = { ...starter, name: 'Beispiel', messages: [text('s', 'Hilf mir.', 'system')] }
  const starters = [starter, translated]

  it('recognises each language variant, after storage and the app’s own writes', async () => {
    const read = await (await stored(starter)).read()
    expect(isUntouchedStarterChat(read, starters)).toBe(true)
    expect(isUntouchedStarterChat(translated, starters)).toBe(true)
    const opened: Session = {
      ...read,
      settings: { provider: 'invented', modelId: 'model' },
      messages: read.messages.map((message) => ({ ...message, tokenCountMap: { default: 3 }, timestamp: 5 })),
    }
    expect(isUntouchedStarterChat(opened, starters)).toBe(true)
  })

  it.each<[string, Partial<Session>]>([
    ['one character', { messages: [starter.messages[0], text('u', 'Ho')] }],
    ['a new message', { messages: [...starter.messages, text('x', '')] }],
    ['a new name', { name: 'Example ' }],
    ['unpinning', { starred: false }],
    ['another setting', { settings: { temperature: 0.1 } }],
    ['another id', { id: 'other' }],
  ])('is touched by %s', (_name, change) => {
    expect(isUntouchedStarterChat({ ...starter, ...change }, starters)).toBe(false)
  })
})
