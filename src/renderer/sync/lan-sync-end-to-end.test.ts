/** A PC and a phone with real session services and in-memory stores, joined by the transport's JSON strings. */
import { OpenEditorRegistry, SyncChatApplier } from '@chatbox/core/application/sync'
import { createSyncClient, createSyncHost } from '@chatbox/core/sync/engine'
import { InMemorySessionRepository, InMemorySessionSyncStore } from '@chatbox/core/testing'
import { createChatApplication } from '@chatbox/react'
import { LanSyncChannel } from '@shared/lan-sync/ipc'
import type { LanSyncHostState, LanSyncRequestEvent } from '@shared/lan-sync/types'
import { type Message, type Session, SessionHeaderSchema } from '@shared/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AndroidLanSyncPlugin } from '@/platform/android_lan_sync'
import { createLanSyncClientController } from './client-controller'
import { isConflictCopy } from './copies'
import { createLanSyncHostController } from './host-controller'
import { createLanSyncStore } from './lan-sync-store'
import { createLanSyncPrefs } from './prefs'
import { restoreAsNewChat } from './recovery'
import { SYNC_STARTER_CHATS } from './starters'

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
  return { application, repository, store, access, create, append, chats, titles }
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
  const createHost = vi.fn(async () => createSyncHost({ access: pc.access, starters }))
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
    createClient: async () => createSyncClient({ access: phone.access, starters }),
    chatName: async (id) => (await phone.repository.meta.getById(id))?.name ?? null,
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
    await h.client.applyDeletions((state.held?.here ?? []).map((chat) => chat.chatId))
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
