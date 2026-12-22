/** A PC and a phone with real session services and in-memory stores, joined by the transport's JSON strings. */

import { createHash } from 'node:crypto'
import { OpenEditorRegistry, SyncChatApplier } from '@chatbox/core/application/sync'
import {
  characterForRestore,
  createSyncClient,
  createSyncHost,
  parseSyncBlobKey,
  type SyncBlobPort,
} from '@chatbox/core/sync/engine'
import { InMemorySessionRepository, InMemorySessionSyncStore } from '@chatbox/core/testing'
import { createChatApplication } from '@chatbox/react'
import { LanSyncChannel } from '@shared/lan-sync/ipc'
import type { LanSyncHostState, LanSyncRequestEvent } from '@shared/lan-sync/types'
import { type CopilotDetail, type Message, type Session, SessionHeaderSchema } from '@shared/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AndroidLanSyncPlugin } from '@/platform/android_lan_sync'
import { cleanupOrphanedBlobs } from '@/setup/storage_clear'
import { type BlobChange, trackBlobWrite } from '../storage/blob-write-tracker'
import { createBlobHashStorage, type RememberedHash } from './blob-hashes'
import { createSyncBlobStore } from './blob-store'
import { createLanSyncClientController } from './client-controller'
import { isConflictCopy } from './copies'
import { listRecoveries, readRecovery, resetCopilotSyncForImport, setDeletedMark } from './copilot-sync-state'
import { createCopilotSyncStore } from './copilot-sync-store'
import { createLanSyncHostController } from './host-controller'
import { createLanSyncStore } from './lan-sync-store'
import { createLanSyncPrefs } from './prefs'
import { restoreAsNewChat } from './recovery'
import { SYNC_STARTER_CHATS } from './starters'

/** The device whose storage the real clean-up job works on, set by the test that runs it. */
const cleaned = vi.hoisted(() => ({
  device: null as null | ReturnType<typeof device>,
  entries: new Map<string, unknown>(),
}))

vi.mock('@/platform', () => ({
  default: {
    isDesktopLike: true,
    getSessionSyncStore: () => cleaned.device?.store,
    getImageGenerationStorage: () => ({ initialize: async () => {}, getTotal: async () => 0 }),
  },
}))
vi.mock('@/storage', () => ({
  default: {
    getBlobKeys: async () => [...(cleaned.device?.blobs.keys() ?? [])],
    delBlob: async (key: string) => void cleaned.device?.blobs.delete(key),
    getItem: async (_key: string, initial: unknown) => initial,
    getItemRaw: async (key: string) => cleaned.entries.get(key) ?? null,
  },
}))
vi.mock('@/app/renderer-application', () => ({
  getMetaStorage: async () => cleaned.device?.repository.meta,
  sessionRepository: {
    requiresSessionMigration: async () => false,
    listSessionRecordIds: async () => [],
    getAllSessionIds: async () => cleaned.device?.repository.getAllSessionIds(),
    iterateSessionResourceReferences: (id: string) => cleaned.device?.repository.iterateSessionResourceReferences(id),
  },
}))
vi.mock('@/stores/settingsStore', () => ({ settingsStore: { getState: () => ({ getSettings: () => ({}) }) } }))

/** A device's files: its own map, change listeners, remembered hashes and sync's view of them. */
function files() {
  const blobs = new Map<string, string>()
  const listeners = new Set<(key: string, change: BlobChange) => unknown>()
  const saved = new Map<string, RememberedHash>()
  const hashes = createBlobHashStorage(undefined, () => ({
    // biome-ignore lint/suspicious/useAwait: stands for an asynchronous call
    iterate: (async (callback: (value: unknown, key: string) => void) => {
      for (const [key, value] of saved) callback(value, key)
    }) as never,
    setItem: (async (key: string, value: RememberedHash) => void saved.set(key, value)) as never,
    removeItem: async (key: string) => void saved.delete(key),
  }))
  listeners.add((key, change) => (change === 'write' ? hashes.remove(key) : undefined))
  const after = { write: async (_key: string) => {}, protect: async (_keys: string) => {} }
  /** As `platform.setStoreBlob` does it: tracked for the clean-up, and reported before and after. */
  const put = async (key: string, value: string) => {
    trackBlobWrite(key)
    for (const listener of listeners) await listener(key, 'write')
    blobs.set(key, value)
    for (const listener of listeners) await listener(key, 'write')
    await after.write(key)
  }
  const port: SyncBlobPort = createSyncBlobStore({
    read: async (key) => blobs.get(key) ?? null,
    write: put,
    hashes,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    protect: (key) => {
      trackBlobWrite(key)
      void after.protect(key)
    },
  })
  return { blobs, put, port, after }
}

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

const message = (id: string, text: string): Message => ({
  id,
  role: 'user',
  contentParts: [{ type: 'text', text }],
  timestamp: 1000,
})

const disposals: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
})

function device(name: string) {
  let ids = 0
  const repository = new InMemorySessionRepository()
  const application = createChatApplication({
    sessionRepository: repository,
    settingsStorage: {} as never,
    settings: { isDesktopLike: () => true },
    queryLifecycle: {} as never,
    session: { createId: () => `${name}-chat-${++ids}` },
  })
  disposals.push(() => application.dispose())
  const store = new InMemorySessionSyncStore(repository.rowStore)
  const access = new SyncChatApplier({
    sessions: application.sessions,
    store,
    readRows: (id) => repository.rowStore.readSnapshot(id),
    readRevision: (id) => repository.rowStore.getRevision(id),
    discardSessionRecord: (id) => repository.recordStore.removeRecord(id),
    isGenerating: () => false,
    isSubmitting: () => false,
    hasQueuedWork: () => false,
    editors: new OpenEditorRegistry(),
  })
  const own = files()
  const create = (title: string, text = 'first') =>
    application.sessions.createSession({ name: title, type: 'chat', messages: [message(`${title}-m1`, text)] })
  const append = (id: string, messageId: string, text: string) =>
    application.sessions.insertMessage(id, message(messageId, text))
  const chats = async () => {
    const list = await repository.meta.getAllIncludingHidden()
    return Promise.all(
      list.map(async (meta) => {
        const rows = await repository.rowStore.readSnapshot(meta.id)
        const texts = (rows?.rows.messages ?? [])
          .flatMap((row) => row.message.contentParts)
          .map((part) => (part.type === 'text' ? part.text : ''))
          .sort()
        return { id: meta.id, name: meta.name, texts }
      })
    )
  }
  const titles = async () => (await chats()).map((chat) => chat.name).sort()
  return { application, repository, store, access, create, append, chats, titles, characters: characters(), ...own }
}

/** A device's character list and the sync entries next to it. */
function characters() {
  const values = new Map<string, unknown>()
  const storage = {
    getItemRaw: <T>(key: string) => Promise.resolve((structuredClone(values.get(key)) ?? null) as T | null),
    setItemNow: (key: string, value: unknown) => {
      values.set(key, structuredClone(value))
      return Promise.resolve()
    },
    getBlob: (key: string) => Promise.resolve((values.get(key) ?? null) as string | null),
    setBlob: (key: string, value: string) => Promise.resolve(void values.set(key, value)),
    delBlob: (key: string) => Promise.resolve(void values.delete(key)),
  }
  const list = () => structuredClone(values.get('myCopilots') ?? []) as CopilotDetail[]
  let queue: Promise<unknown> = Promise.resolve()
  const port = createCopilotSyncStore({
    list: {
      withLock: (work) => {
        const next = queue.then(work)
        queue = next.catch(() => undefined)
        return next
      },
      read: () => storage.getItemRaw('myCopilots'),
      write: (copilots) => storage.setItemNow('myCopilots', copilots),
    },
    storage,
    editors: new OpenEditorRegistry(),
  })
  const save = (copilot: CopilotDetail) => {
    const others = list()
    const next = others.some((item) => item.id === copilot.id)
      ? others.map((item) => (item.id === copilot.id ? copilot : item))
      : [copilot, ...others]
    return storage.setItemNow('myCopilots', next)
  }
  /** As `removeMyCopilot` leaves it. */
  const remove = async (id: string) => {
    await storage.setItemNow(
      'myCopilots',
      list().filter((item) => item.id !== id)
    )
    await setDeletedMark(storage, id, true)
  }
  const prompts = () =>
    list()
      .map((item) => item.prompt)
      .sort()
  const saved = () => listRecoveries(storage)
  return { values, storage, port, list, save, remove, prompts, saved }
}

async function pairUp(options: { starters?: readonly Session[] } = {}) {
  const pc = device('pc')
  const phone = device('phone')
  const starters = options.starters ?? []

  // What the main process does between the two.
  let hostState: LanSyncHostState = { enabled: true, status: 'listening', addresses: [], devices: [] }
  let ready = false
  let onRequest: (request: LanSyncRequestEvent) => void = () => {}
  let unload = () => {}
  const waiting = new Map<string, (body: string | null) => void>()
  let requests = 0
  const answers: (string | null)[] = []
  // biome-ignore lint/suspicious/useAwait: stands for an asynchronous call
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (channel === LanSyncChannel.getState) return hostState
    if (channel === LanSyncChannel.setEnabled) {
      hostState = { ...hostState, enabled: args[0] as boolean }
      return hostState
    }
    if (channel === LanSyncChannel.ready) ready = args[0] as boolean
    if (channel === LanSyncChannel.answer) waiting.get(args[0] as string)?.(args[1] as string | null)
  })
  const hostStore = createLanSyncStore()
  const createHost = vi.fn(async () =>
    createSyncHost({ access: pc.access, characters: pc.characters.port, blobs: pc.port, starters })
  )
  const host = createLanSyncHostController({
    invoke,
    onRequest: (callback) => {
      onRequest = callback
      return () => {}
    },
    onState: () => () => {},
    createHost,
    storageReady: () => pc.application.sessions.initialize(),
    onUnload: (callback) => {
      unload = callback
      return () => {}
    },
    store: hostStore,
  })
  await host.start()

  const link = { failAfter: Number.POSITIVE_INFINITY, sent: 0 }
  const post = (body: string): Promise<{ status: number; body: string }> => {
    if (!ready) return Promise.resolve({ status: 503, body: '{"error":"unavailable"}' })
    const requestId = `r${++requests}`
    return new Promise((resolve) => {
      waiting.set(requestId, (answer) => {
        answers.push(answer)
        resolve(answer === null ? { status: 503, body: '' } : { status: 200, body: answer })
      })
      onRequest({ requestId, deviceId: 'invented-phone', body })
    })
  }
  const plugin: AndroidLanSyncPlugin = {
    isSupported: async () => ({ supported: true }),
    getState: async () => ({ paired: true, hostName: 'Test PC' }),
    scan: async () => ({ text: null }),
    pair: async () => ({ paired: true, hostName: 'Test PC' }),
    // biome-ignore lint/suspicious/useAwait: a rejection has to be asynchronous
    async request({ body }) {
      if (link.sent >= link.failAfter) throw Object.assign(new Error('gone'), { code: 'UNREACHABLE' })
      link.sent += 1
      return post(body)
    },
    cancel: async () => {},
    unpair: async () => {},
  }
  const store = createLanSyncStore()
  const values = new Map<string, string>()
  const prefs = createLanSyncPrefs({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  })
  // Automatic sync is off here: each test starts its syncs itself.
  prefs.write({ auto: false })
  const client = createLanSyncClientController({
    plugin,
    createClient: async () =>
      createSyncClient({ access: phone.access, characters: phone.characters.port, blobs: phone.port, starters }),
    chatName: async (id) => (await phone.repository.meta.getById(id))?.name ?? null,
    characterName: async (id) => phone.characters.list().find((item) => item.id === id)?.name ?? null,
    events: phone.application.sessionEvents,
    lifecycle: { isActive: () => true, subscribe: () => () => {} },
    deviceName: async () => 'Test phone',
    prefs,
    store,
  })
  disposals.push(() => client.stop())
  await client.start()
  const sync = async () => {
    await client.syncNow()
    return store.getState().client
  }
  return {
    pc,
    phone,
    client,
    host,
    hostStore,
    store,
    link,
    sync,
    plugin,
    invoke,
    answers,
    prefs,
    createHost,
    unload: () => unload(),
    isReady: () => ready,
  }
}

describe('PC and phone', () => {
  it('carries a chat both ways, keeps both versions of a clash, and then does nothing', async () => {
    const h = await pairUp()
    const fromPc = await h.pc.create('From the PC')
    await h.phone.create('From the phone')

    let state = await h.sync()
    expect(state.problem).toBeNull()
    expect(state.lastSync).toMatchObject({ received: 1, sent: 1, copies: 0 })
    expect(await h.phone.titles()).toEqual(['From the PC', 'From the phone'])
    expect(await h.pc.titles()).toEqual(['From the PC', 'From the phone'])

    await h.pc.append(fromPc.id, 'pc-2', 'written on the PC')
    await h.phone.append(fromPc.id, 'phone-2', 'written on the phone')
    state = await h.sync()
    expect(state.lastSync).toMatchObject({ copies: 1 })
    for (const side of [h.pc, h.phone]) {
      const both = (await side.chats()).filter((chat) => chat.name === 'From the PC')
      expect(both.map((chat) => [isConflictCopy(chat.id), chat.texts]).sort()).toEqual([
        [false, ['first', 'written on the PC']],
        [true, ['first', 'written on the phone']],
      ])
    }

    state = await h.sync()
    expect(state.lastSync).toMatchObject({ received: 0, sent: 0, copies: 0, deletedHere: 0, deletedThere: 0 })
    expect(await h.pc.titles()).toHaveLength(3)
  })

  it('finishes after the connection dropped in the middle', async () => {
    const h = await pairUp()
    for (const title of ['One', 'Two', 'Three']) await h.pc.create(title)
    h.link.failAfter = 2
    let state = await h.sync()
    expect(state.problem).toBe('unreachable')
    expect(await h.phone.titles()).toHaveLength(1)
    h.link.failAfter = Number.POSITIVE_INFINITY
    state = await h.sync()
    expect(state.problem).toBeNull()
    expect(await h.phone.titles()).toEqual(['One', 'Three', 'Two'])
  })

  it('leaves untouched starter chats alone on both sides', async () => {
    const h = await pairUp({ starters: SYNC_STARTER_CHATS })
    for (const side of [h.pc, h.phone]) {
      // As `initData` stores them; the phone uses another language.
      const list = SYNC_STARTER_CHATS.filter(
        (chat, index) => SYNC_STARTER_CHATS.findIndex((other) => other.id === chat.id) === index
      )
      const chosen =
        side === h.pc ? list : list.map((chat) => SYNC_STARTER_CHATS.findLast((c) => c.id === chat.id) ?? chat)
      for (const chat of chosen) {
        await side.repository.createSessionRows(SessionHeaderSchema.parse(chat), chat.messages)
        await side.repository.meta.create({ id: chat.id, name: chat.name, sortOrder: 1, createdAt: 1 })
      }
    }
    const before = await h.phone.titles()
    const state = await h.sync()
    expect(state.problem).toBeNull()
    expect(state.lastSync).toMatchObject({ received: 0, sent: 0, copies: 0 })
    expect(await h.phone.titles()).toEqual(before)
  })

  it('answers only while the window can, and says so when sync goes off or the window unloads', async () => {
    const h = await pairUp()
    expect(h.isReady()).toBe(true)
    await h.host.setEnabled(false)
    expect(h.isReady()).toBe(false)
    expect((await h.sync()).problem).toBe('unavailable')
    await h.host.setEnabled(true)
    expect(h.isReady()).toBe(true)
    expect(h.createHost).toHaveBeenCalledTimes(1)
    h.unload()
    await vi.waitFor(() => expect(h.isReady()).toBe(false))
    expect(h.invoke).toHaveBeenCalledWith(LanSyncChannel.ready, false)
  })

  it('answers nothing for a body that is not JSON, without logging it', async () => {
    const h = await pairUp()
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')]
    await h.plugin.request({ body: 'private words {' })
    expect(h.answers).toEqual([null])
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  async function fiveChatsDeletedOnPc() {
    const h = await pairUp()
    const chats = []
    for (let index = 1; index <= 5; index++) chats.push(await h.pc.create(`Chat ${index}`))
    await h.sync()
    for (const chat of chats) await h.pc.application.sessions.deleteSession(chat.id)
    const state = await h.sync()
    return { h, state }
  }

  it('asks before deleting many chats, and keeping them deletes nothing', async () => {
    const { h, state } = await fiveChatsDeletedOnPc()
    expect(state.asking).toBe(true)
    expect(state.held?.here.map((chat) => chat.name).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `Chat ${n}`))
    expect(await h.phone.titles()).toHaveLength(5)

    h.client.keepDeletions()
    h.client.setAutoSync(true)
    await vi.waitFor(() => expect(h.store.getState().client.running).toBe(false))
    expect(h.store.getState().client.asking).toBe(false)
    expect(h.store.getState().client.held?.here).toHaveLength(5)
    expect(await h.phone.titles()).toHaveLength(5)
    expect(await h.pc.titles()).toEqual([])
    // Only asking by hand brings the question back.
    expect((await h.sync()).asking).toBe(true)
  })

  it('deletes them when the user says so', async () => {
    const { h, state } = await fiveChatsDeletedOnPc()
    await h.client.applyDeletions(state.held?.here ?? [])
    expect(await h.phone.titles()).toEqual([])
    expect(h.store.getState().client).toMatchObject({ asking: false, held: null })
  })

  it('names chats deleted on the phone, from what it remembers or from the PC', async () => {
    const h = await pairUp()
    const chats = []
    for (let index = 1; index <= 5; index++) chats.push(await h.phone.create(`Chat ${index}`))
    await h.sync()
    for (const chat of chats) await h.phone.application.sessions.deleteSession(chat.id)
    let state = await h.sync()
    expect(state.held?.there.map((chat) => chat.name).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `Chat ${n}`))
    expect(await h.pc.titles()).toHaveLength(5)
    h.prefs.write({ deletedNames: [] })
    h.store.setState((current) => ({ client: { ...current.client, held: null } }))
    state = await h.sync()
    expect(state.held?.there.map((chat) => chat.name).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `Chat ${n}`))
  })

  it('restores an earlier version as a new chat with new ids and changes nothing else', async () => {
    const h = await pairUp()
    const chat = await h.pc.create('Kept')
    await h.sync()
    await h.pc.application.sessions.deleteSession(chat.id)
    await h.sync()
    expect(await h.phone.titles()).toEqual([])
    const [copy] = await h.phone.store.listRecovery()
    expect(copy).toMatchObject({ name: 'Kept', sessionId: chat.id })

    const moveToTop = vi.fn(async () => {})
    const id = await restoreAsNewChat({ store: h.phone.store, access: h.phone.access, moveToTop }, copy.id)
    const again = await restoreAsNewChat({ store: h.phone.store, access: h.phone.access, moveToTop }, copy.id)
    expect(new Set([id, again, chat.id]).size).toBe(3)
    expect(moveToTop).toHaveBeenCalledWith(id)
    const restored = await h.phone.chats()
    expect(restored.map((item) => item.texts)).toEqual([['first'], ['first']])
    const rows = await h.phone.repository.rowStore.readSnapshot(id)
    expect(rows?.rows.messages.map((row) => row.messageId)).not.toContain('Kept-m1')
    expect(await h.phone.store.listRecovery()).toHaveLength(1)

    // It reaches the PC as a new chat; the deleted one stays deleted.
    await h.sync()
    expect((await h.pc.chats()).map((item) => item.id).sort()).toEqual([again, id].sort())
  })
})

type Device = ReturnType<typeof device>

/** Different for each chat, or the receiver would rightly reuse a picture it already has. */
const contentsOf = (title: string) => ({
  // Big enough for several pieces.
  photo: `data:image/png;base64,${title}${'A'.repeat(2_500_000)}`,
  parsed: `invented text of ${title}, with a lone surrogate \ud800 and \u{1F302}`,
  raw: `data:application/pdf;base64,${title}`,
  output: `invented tool output of ${title}`,
  avatar: `data:image/png;base64,avatar-${title}`,
})

/** As a PC stores them. */
const allOf = (title: string) =>
  Object.values(contentsOf(title))
    .map((value) => value.replace('\ud800', '\ufffd'))
    .sort()

/** A chat with a picture, an attached file, a tool result and an assistant avatar, under device keys. */
async function chatWithFiles(side: Device, title: string) {
  const keys = {
    photo: `picture:input-box:${title}-1`,
    parsed: `parseFile-${title}-2`,
    raw: `file:C:/Users/invented/${title}.pdf-3-4`,
    output: `tool-result:${title}-5`,
    avatar: `picture:assistant-avatar:${title}-6`,
  }
  const contents = contentsOf(title)
  for (const name of ['photo', 'parsed', 'raw', 'output', 'avatar'] as const) {
    await side.put(keys[name], contents[name])
  }
  const chat = await side.application.sessions.createSession({
    name: title,
    type: 'chat',
    assistantAvatarKey: keys.avatar,
    messages: [
      {
        ...message(`${title}-m1`, 'look at these'),
        contentParts: [
          { type: 'text', text: 'look at these' },
          { type: 'image', storageKey: keys.photo },
        ],
        files: [
          {
            id: keys.raw,
            name: 'report.pdf',
            fileType: 'application/pdf',
            storageKey: keys.parsed,
            rawStorageKey: keys.raw,
          },
        ],
      },
      {
        id: `${title}-m2`,
        role: 'assistant',
        timestamp: 2000,
        contentParts: [
          { type: 'tool-call', state: 'result', toolCallId: 't1', toolName: 'invented', resultStorageKey: keys.output },
        ],
      } as Message,
    ],
  })
  return { chat, keys }
}

/** The content behind every file the chat names on this device. */
async function filesOf(side: Device, chatId: string) {
  const header = (await side.repository.rowStore.readSnapshot(chatId))?.record as Session | undefined
  const rows = await side.repository.rowStore.readSnapshot(chatId)
  const keys: string[] = []
  const walk = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return
    for (const [field, child] of Object.entries(value)) {
      if (/storagekey$|avatarkey$/i.test(field) && typeof child === 'string' && child) keys.push(child)
      else walk(child)
    }
  }
  walk(header)
  walk(rows?.rows.messages)
  return { keys, contents: [...new Set(keys)].map((key) => side.blobs.get(key)?.replace('\ud800', '\ufffd')).sort() }
}

describe('pictures and files', () => {
  it('carries them both ways under keys of their content, and then does nothing', async () => {
    const h = await pairUp()
    const fromPc = await chatWithFiles(h.pc, 'from-pc')
    const fromPhone = await chatWithFiles(h.phone, 'from-phone')

    const onPc = h.pc.blobs.size
    let state = await h.sync()
    expect(state.problem).toBeNull()
    expect(state.lastSync).toMatchObject({ received: 1, sent: 1, copies: 0, skipped: [] })
    // Each file of the phone's chat is stored once.
    expect(h.pc.blobs.size - onPc).toBe(allOf('from-phone').length)
    for (const [side, id, title] of [
      [h.phone, fromPc.chat.id, 'from-pc'],
      [h.pc, fromPhone.chat.id, 'from-phone'],
    ] as const) {
      const { keys, contents } = await filesOf(side, id)
      expect(contents).toEqual(allOf(title))
      expect(keys.filter((key) => !parseSyncBlobKey(key))).toEqual([])
      expect(keys).toContain(`picture:sync:${sha(contentsOf(title).photo)}`)
    }
    // The sender keeps its own keys.
    expect((await filesOf(h.pc, fromPc.chat.id)).keys).toContain(fromPc.keys.photo)

    state = await h.sync()
    expect(state.lastSync).toMatchObject({ received: 0, sent: 0, copies: 0, skipped: [] })
    expect(state.progress).toBeNull()
  })

  it('keeps both pictures when both sides added a different one', async () => {
    const h = await pairUp()
    const chat = await h.pc.create('Pictures')
    await h.sync()
    const add = async (side: Device, name: string) => {
      const key = `picture:input-box:${name}`
      await side.put(key, `data:image/png;base64,${name}`)
      await side.application.sessions.insertMessage(chat.id, {
        ...message(name, name),
        contentParts: [{ type: 'image', storageKey: key }],
      })
    }
    await add(h.pc, 'PCPICTURE')
    await add(h.phone, 'PHONEPICTURE')
    const state = await h.sync()
    expect(state.lastSync).toMatchObject({ copies: 1, skipped: [] })
    for (const side of [h.pc, h.phone]) {
      const found = await Promise.all((await side.chats()).map(async (item) => (await filesOf(side, item.id)).contents))
      expect(found.sort()).toEqual([['data:image/png;base64,PCPICTURE'], ['data:image/png;base64,PHONEPICTURE']])
    }
  })

  it('keeps downloaded files through a clean-up that runs before the chat is written', async () => {
    const h = await pairUp()
    cleaned.device = h.phone
    const { chat } = await chatWithFiles(h.pc, 'cleanup')
    h.phone.blobs.set('picture:orphan:1', 'nobody refers to this')
    // Earlier versions of characters: their content, and pictures named by the list or by a damaged one.
    const kept = ['copilot-recovery:r1', 'picture:earlier:1', 'picture:set-aside:1']
    for (const key of kept) h.phone.blobs.set(key, 'kept')
    cleaned.entries.set('copilot-sync-recovery', [{ id: 'r1', pictureKeys: ['picture:earlier:1'] }])
    cleaned.entries.set('copilot-sync-recovery-damaged', ['...picture:set-aside:1...'])
    const runs: number[] = []
    const clean = async () => {
      // Nothing of the chat is stored here yet.
      expect(await h.phone.titles()).toEqual([])
      runs.push(await cleanupOrphanedBlobs())
    }
    h.phone.after.write = clean
    const state = await h.sync()
    cleaned.device = null
    expect(state.lastSync).toMatchObject({ received: 1, skipped: [] })
    // It did delete what nothing refers to.
    expect(runs.length).toBeGreaterThan(1)
    expect(h.phone.blobs.has('picture:orphan:1')).toBe(false)
    for (const key of kept) expect(h.phone.blobs.has(key)).toBe(true)
    cleaned.entries.clear()
    expect((await filesOf(h.phone, chat.id)).contents).toEqual(allOf('cleanup'))
  })

  it.each(['pc', 'phone'] as const)('finishes a transfer from the %s that was cut off', async (from) => {
    const h = await pairUp()
    const to = from === 'pc' ? h.phone : h.pc
    const { chat } = await chatWithFiles(h[from], 'cut')
    // Record, heads and the first pieces go through.
    h.link.failAfter = 4
    let state = await h.sync()
    expect(state.problem).toBe('unreachable')
    expect(await to.titles()).toEqual([])
    h.link.failAfter = Number.POSITIVE_INFINITY
    state = await h.sync()
    expect(state.problem).toBeNull()
    expect(state.lastSync).toMatchObject({ skipped: [] })
    expect((await filesOf(to, chat.id)).contents).toEqual(allOf('cut'))
  })
})

const character = (id: string, patch: Partial<CopilotDetail> = {}): CopilotDetail => ({
  id,
  name: `Invented ${id}`,
  prompt: `Prompt of ${id}`,
  ...patch,
})

describe('characters', () => {
  it('carries them both ways with their pictures, keeps the star, and then does nothing', async () => {
    const h = await pairUp()
    await h.pc.put('picture:copilot-icon:1', 'data:image/png;base64,PCPICTURE')
    await h.pc.characters.save(
      character('pc', { starred: true, avatar: { type: 'storage-key', storageKey: 'picture:copilot-icon:1' } })
    )
    await h.phone.characters.save(character('phone'))

    let state = await h.sync()
    expect(state.problem).toBeNull()
    expect(state.lastSync?.characters).toMatchObject({ received: 1, sent: 1, copies: 0, skipped: [] })
    for (const side of [h.pc, h.phone]) expect(side.characters.prompts()).toEqual(['Prompt of pc', 'Prompt of phone'])
    const arrived = h.phone.characters.list().find((item) => item.id === 'pc')
    expect(arrived?.starred).toBeUndefined()
    expect(arrived?.avatar).toEqual({
      type: 'storage-key',
      storageKey: `picture:sync:${sha('data:image/png;base64,PCPICTURE')}`,
    })

    state = await h.sync()
    expect(state.lastSync?.characters).toMatchObject({ received: 0, sent: 0, copies: 0 })
    expect(h.pc.characters.list().find((item) => item.id === 'pc')?.starred).toBe(true)
  })

  it('keeps both versions of a clash, deletes on the other side and restores', async () => {
    const h = await pairUp()
    await h.pc.characters.save(character('a'))
    await h.sync()
    await h.pc.characters.save(character('a', { prompt: 'Changed on the PC' }))
    await h.phone.characters.save(character('a', { prompt: 'Changed on the phone' }))
    let state = await h.sync()
    expect(state.lastSync?.characters).toMatchObject({ copies: 1 })
    for (const side of [h.pc, h.phone]) {
      expect(side.characters.prompts()).toEqual(['Changed on the PC', 'Changed on the phone'])
    }

    const copy = h.pc.characters.list().find((item) => isConflictCopy(item.id))
    await h.pc.characters.remove(copy?.id ?? '')
    state = await h.sync()
    expect(state.lastSync?.characters).toMatchObject({ deletedHere: 1 })
    expect(h.phone.characters.prompts()).toEqual(['Changed on the PC'])

    const entry = (await h.phone.characters.saved()).find((item) => item.copilotId === copy?.id)
    const saved = entry && (await readRecovery(h.phone.characters.storage, entry.id))
    if (!saved) throw new Error('nothing kept')
    await h.phone.characters.save(characterForRestore(saved, () => 'restored', 1))
    await h.sync()
    expect(h.pc.characters.list().map((item) => item.id)).toContain('restored')
    expect(h.pc.characters.list()).toHaveLength(2)
  })

  it('asks before deleting many, apart from chats', async () => {
    const h = await pairUp()
    const ids = [1, 2, 3, 4, 5].map((n) => `c${n}`)
    for (const id of ids) await h.pc.characters.save(character(id))
    await h.sync()
    for (const id of ids) await h.pc.characters.remove(id)
    let state = await h.sync()
    expect(state.held?.here.map((item) => [item.kind, item.name]).sort()).toEqual(
      ids.map((id) => ['character', `Invented ${id}`])
    )
    expect(h.phone.characters.list()).toHaveLength(5)
    await h.client.applyDeletions(state.held?.here ?? [])
    state = h.store.getState().client
    expect(state.held).toBeNull()
    expect(h.phone.characters.list()).toEqual([])
    expect(await h.phone.characters.saved()).toHaveLength(5)
  })

  it('does not let an imported old list replace newer text', async () => {
    const h = await pairUp()
    await h.pc.characters.save(character('a', { prompt: 'Old' }))
    await h.sync()
    await h.pc.characters.save(character('a', { prompt: 'Newer' }))
    await h.sync()
    const old = [character('a', { prompt: 'Old' })]
    await resetCopilotSyncForImport(h.phone.characters.storage, {
      current: h.phone.characters.list(),
      imported: old,
      now: 1,
      newId: () => 'kept',
    })
    await h.phone.characters.storage.setItemNow('myCopilots', old)
    await h.sync()
    for (const side of [h.pc, h.phone]) expect(side.characters.prompts()).toEqual(['Newer', 'Old'])
  })

  /** What a backup import does to the character list of one device. */
  const importInto = async (side: Device, imported: CopilotDetail[]) => {
    await resetCopilotSyncForImport(side.characters.storage, {
      current: side.characters.list(),
      imported,
      now: 1,
      newId: () => 'kept',
    })
    await side.characters.storage.setItemNow('myCopilots', imported)
  }

  it('keeps an old backup beside the newer version on a phone that never synced', async () => {
    const h = await pairUp()
    await h.pc.characters.save(character('a', { prompt: 'Old' }))
    await h.sync()
    // As a new installation: nothing of characters is left on the phone.
    h.phone.characters.values.clear()
    await h.pc.characters.save(character('a', { prompt: 'Newer' }))
    await importInto(h.phone, [character('a', { prompt: 'Old' })])
    const state = await h.sync()
    expect(state.lastSync?.characters).toMatchObject({ copies: 1 })
    for (const side of [h.pc, h.phone]) expect(side.characters.prompts()).toEqual(['Newer', 'Old'])
  })

  it('makes no second copy when both devices import the same backup', async () => {
    const h = await pairUp()
    for (const side of [h.pc, h.phone]) await importInto(side, [character('a'), character('b')])
    const state = await h.sync()
    expect(state.lastSync?.characters).toMatchObject({ copies: 0 })
    for (const side of [h.pc, h.phone]) expect(side.characters.prompts()).toEqual(['Prompt of a', 'Prompt of b'])
  })

  it('syncs the chats although the character list cannot be read, and deletes nothing', async () => {
    const h = await pairUp()
    await h.pc.characters.save(character('a'))
    await h.sync()
    h.phone.characters.values.set('myCopilots', 'broken')
    await h.pc.create('A chat')
    const state = await h.sync()
    expect(await h.phone.titles()).toEqual(['A chat'])
    expect(state.problem).not.toBeNull()
    expect(h.pc.characters.prompts()).toEqual(['Prompt of a'])
    expect(h.phone.characters.values.get('myCopilots')).toBe('broken')
  })
})
