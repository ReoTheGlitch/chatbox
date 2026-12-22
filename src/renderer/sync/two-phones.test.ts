/**
 * One PC and two or three phones: the real HTTPS server with pairing, the real window bridge, controllers,
 * engines and stores. Only storage is in memory, and the phones' native transport is a Node client.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OpenEditorRegistry, SyncChatApplier } from '@chatbox/core/application/sync'
import { createSyncClient, createSyncHost, type SyncBlobPort } from '@chatbox/core/sync/engine'
import { InMemorySessionRepository, InMemorySessionSyncStore } from '@chatbox/core/testing'
import { createChatApplication } from '@chatbox/react'
import { LanSyncChannel } from '@shared/lan-sync/ipc'
import type { LanSyncHostState, LanSyncRequestEvent } from '@shared/lan-sync/types'
import type { CopilotDetail, Message } from '@shared/types'
import { afterEach, describe, expect, it } from 'vitest'
import type { AndroidLanSyncPlugin } from '@/platform/android_lan_sync'
import { LanSyncHost } from '../../main/lan-sync/host'
import { PinnedClient } from '../../main/lan-sync/test-support/pinned-client'
import { WindowBridge } from '../../main/lan-sync/window-bridge'
import { type BlobChange, trackBlobWrite } from '../storage/blob-write-tracker'
import { createBlobHashStorage, type RememberedHash } from './blob-hashes'
import { createSyncBlobStore } from './blob-store'
import { createLanSyncClientController } from './client-controller'
import { setDeletedMark } from './copilot-sync-state'
import { createCopilotSyncStore } from './copilot-sync-store'
import { createLanSyncHostController } from './host-controller'
import { createLanSyncStore, type LanSyncClientState, type SyncCounts } from './lan-sync-store'
import { createLanSyncPrefs } from './prefs'

const disposals: Array<() => unknown> = []
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose()
})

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
  const put = async (key: string, value: string) => {
    trackBlobWrite(key)
    for (const listener of listeners) await listener(key, 'write')
    blobs.set(key, value)
    for (const listener of listeners) await listener(key, 'write')
  }
  const port: SyncBlobPort = createSyncBlobStore({
    read: async (key) => blobs.get(key) ?? null,
    write: put,
    hashes,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    protect: trackBlobWrite,
  })
  return { blobs, put, port }
}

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
  const remove = async (id: string) => {
    await storage.setItemNow(
      'myCopilots',
      list().filter((item) => item.id !== id)
    )
    await setDeletedMark(storage, id, true)
  }
  return { port, list, save, remove }
}

const message = (id: string, text: string): Message => ({
  id,
  role: 'user',
  contentParts: [{ type: 'text', text }],
  timestamp: 1000,
})

function device(name: string) {
  let ids = 0
  let messages = 0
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
  const own_characters = characters()

  const create = (title: string, text = 'first') =>
    application.sessions.createSession({ name: title, type: 'chat', messages: [message(`${title}-m1`, text)] })
  const append = (id: string, text: string) =>
    application.sessions.insertMessage(id, message(`${name}-message-${++messages}`, text))
  const addPicture = async (id: string, value: string) => {
    const key = `picture:input-box:${name}-${++messages}`
    await own.put(key, value)
    await application.sessions.insertMessage(id, {
      ...message(`${name}-message-${++messages}`, ''),
      contentParts: [{ type: 'image', storageKey: key }],
    })
  }
  const remove = (id: string) => application.sessions.deleteSession(id)

  const addCharacter = async (id: string, prompt: string, picture?: string) => {
    const key = `picture:copilot-icon:${name}-${++messages}`
    if (picture) await own.put(key, picture)
    await own_characters.save({
      id,
      name: `Invented ${id}`,
      prompt,
      ...(picture ? { avatar: { type: 'storage-key' as const, storageKey: key } } : {}),
    })
  }

  /** What a person would see: ids, titles, texts and the content of pictures, not the storage keys. */
  async function contents() {
    const list = await repository.meta.getAllIncludingHidden()
    const chats = await Promise.all(
      list.map(async (meta) => {
        const rows = await repository.rowStore.readSnapshot(meta.id)
        const parts = (rows?.rows.messages ?? []).flatMap((row) => row.message.contentParts)
        return {
          id: meta.id,
          name: meta.name,
          parts: parts.map((part) =>
            part.type === 'text' ? part.text : part.type === 'image' ? own.blobs.get(part.storageKey) : part.type
          ),
        }
      })
    )
    const people = own_characters.list().map((item) => ({
      id: item.id,
      name: item.name,
      prompt: item.prompt,
      picture: item.avatar?.type === 'storage-key' ? own.blobs.get(item.avatar.storageKey) : undefined,
    }))
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
    return { chats: chats.sort(byId), characters: people.sort(byId) }
  }
  return {
    name,
    application,
    repository,
    store,
    access,
    create,
    append,
    addPicture,
    remove,
    addCharacter,
    characters: own_characters,
    contents,
    ...own,
  }
}

type Device = ReturnType<typeof device>

/** The PC: the main process's host and window bridge, and the window's controller and engine. */
async function createPc() {
  const pc = device('pc')
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'two-phones-'))
  disposals.push(() => fs.promises.rm(directory, { recursive: true, force: true }))

  let onRequest: (request: LanSyncRequestEvent) => void = () => {}
  let onState: (state: LanSyncHostState) => void = () => {}
  const bridge = new WindowBridge({
    send: (_channel, request) => {
      onRequest(request)
      return true
    },
  })
  const main = new LanSyncHost({
    file: path.join(directory, 'lan-sync.json'),
    hostName: 'Test PC',
    answer: bridge.answer,
    canAnswer: () => bridge.isReady,
    onStateChange: (state) => onState(state),
    getAddresses: () => ['127.0.0.1'],
    advertise: () => ({ stop: () => {} }),
    ports: [0],
  })
  disposals.push(() => main.dispose())
  await main.init()
  await main.setEnabled(true)
  const controller = createLanSyncHostController({
    // biome-ignore lint/suspicious/useAwait: stands for an IPC call
    invoke: async (channel, ...args) => {
      if (channel === LanSyncChannel.getState) return main.getState()
      if (channel === LanSyncChannel.revokeDevice) return main.revokeDevice(args[0] as string)
      if (channel === LanSyncChannel.ready) bridge.setReady(args[0] as boolean)
      if (channel === LanSyncChannel.answer) bridge.complete(args[0] as string, args[1] as string | null)
    },
    onRequest: (callback) => {
      onRequest = callback
      return () => {}
    },
    onState: (callback) => {
      onState = callback
      return () => {}
    },
    createHost: async () =>
      createSyncHost({ access: pc.access, characters: pc.characters.port, blobs: pc.port, starters: [] }),
    storageReady: () => pc.application.sessions.initialize(),
    onUnload: () => () => {},
    store: createLanSyncStore(),
  })
  disposals.push(() => controller.stop())
  await controller.start()
  return { ...pc, main, controller }
}

type Pc = Awaited<ReturnType<typeof createPc>>

interface Sent {
  phone: string
  type: string
}

/** A phone with its client controller; its transport talks to the PC over real HTTPS. */
async function createPhone(pc: Pc, name: string, log: Sent[]) {
  const phone = device(name)
  let pairing: { client: PinnedClient; token: string; deviceId: string } | null = null
  const link = { beforeRequest: async (_type: string) => {} }
  const plugin: AndroidLanSyncPlugin = {
    isSupported: async () => ({ supported: true }),
    getState: async () => ({ paired: pairing !== null, hostName: 'Test PC' }),
    scan: async () => ({ text: null }),
    async pair({ text, deviceName }) {
      const { client, code } = PinnedClient.fromPairingText(text)
      const response = await client.pair(code, deviceName)
      if (response.status !== 200) throw Object.assign(new Error('refused'), { code: 'BAD_CODE' })
      const { token, deviceId } = JSON.parse(response.body)
      pairing = { client, token, deviceId }
      return { paired: true, hostName: 'Test PC' }
    },
    async request({ body }) {
      if (!pairing) throw Object.assign(new Error('not paired'), { code: 'NOT_PAIRED' })
      const type = JSON.parse(body).type as string
      await link.beforeRequest(type)
      log.push({ phone: name, type })
      const response = await pairing.client.sync(pairing.token, body)
      return { status: response.status, body: response.body }
    },
    cancel: async () => {},
    // biome-ignore lint/suspicious/useAwait: stands for an asynchronous call
    unpair: async () => {
      pairing = null
    },
  }
  const store = createLanSyncStore()
  const values = new Map<string, string>()
  const prefs = createLanSyncPrefs({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  })
  prefs.write({ auto: false })
  const client = createLanSyncClientController({
    plugin,
    createClient: async () =>
      createSyncClient({ access: phone.access, characters: phone.characters.port, blobs: phone.port, starters: [] }),
    chatName: async (id) => (await phone.repository.meta.getById(id))?.name ?? null,
    characterName: async (id) => phone.characters.list().find((item) => item.id === id)?.name ?? null,
    events: phone.application.sessionEvents,
    lifecycle: { isActive: () => true, subscribe: () => () => {} },
    // Two phones of one model report the same name.
    deviceName: async () => 'Test phone',
    prefs,
    store,
    // Each test starts its syncs itself.
    debounceMs: 2 ** 30,
    retryDelaysMs: [2 ** 30],
  })
  disposals.push(() => client.stop())
  await client.start()

  const sync = async (): Promise<LanSyncClientState> => {
    await client.syncNow()
    return store.getState().client
  }
  const pair = async () => {
    const { text } = await pc.main.createPairing()
    expect(await client.pair(text)).toBe(true)
    // Pairing starts a sync by itself. Later ones are started by the test.
    await client.syncNow()
    client.setAutoSync(false)
  }
  await pair()
  return { ...phone, client, sync, pair, link, state: () => store.getState().client, deviceId: () => pairing?.deviceId }
}

type Phone = Awaited<ReturnType<typeof createPhone>>

async function setUp<N extends string>(...names: N[]) {
  const pc = await createPc()
  const log: Sent[] = []
  const phones = {} as Record<N, Phone>
  for (const name of names) phones[name] = await createPhone(pc, name, log)
  return { pc, log, ...phones }
}

const moved = (counts: SyncCounts) =>
  counts.received + counts.sent + counts.copies + counts.deletedHere + counts.deletedThere

function expectClean(phone: Phone, state: LanSyncClientState) {
  expect({ phone: phone.name, problem: state.problem, held: state.held }).toEqual({
    phone: phone.name,
    problem: null,
    held: null,
  })
  expect([...(state.lastSync?.skipped ?? []), ...(state.lastSync?.characters.skipped ?? [])]).toEqual([])
}

/** Syncs every phone in turn until a whole round moves nothing, then compares all devices. */
async function settle(pc: Pc, ...phones: Phone[]) {
  let rounds = 0
  for (let quiet = false; !quiet; rounds++) {
    expect(rounds, 'rounds until nothing changes').toBeLessThan(6)
    quiet = true
    for (const phone of phones) {
      const state = await phone.sync()
      expectClean(phone, state)
      const summary = state.lastSync
      if (!summary || moved(summary) || moved(summary.characters)) quiet = false
    }
  }
  const expected = await pc.contents()
  for (const phone of phones) expect(await phone.contents(), `phone ${phone.name}`).toEqual(expected)
  // More rounds without edits make no new copies.
  for (let round = 0; round < 2; round++) {
    for (const phone of phones) {
      const state = await phone.sync()
      expectClean(phone, state)
      expect([
        moved(state.lastSync as SyncCounts),
        moved((state.lastSync as NonNullable<typeof state.lastSync>).characters),
      ]).toEqual([0, 0])
    }
  }
  expect(await pc.contents()).toEqual(expected)
  return expected
}

/** Big enough for several pieces. */
const picture = (name: string, chars = 2_500_000) => `data:image/png;base64,${name}${'A'.repeat(chars)}`

const texts = (all: Awaited<ReturnType<Device['contents']>>) => all.chats.map((chat) => chat.parts.join('|')).sort()
const prompts = (all: Awaited<ReturnType<Device['contents']>>) => all.characters.map((item) => item.prompt).sort()

/** True if requests of one phone arrived between requests of another. */
function interleaved(log: Sent[]) {
  const order = log.map((entry) => entry.phone).filter((phone, index, all) => phone !== all[index - 1])
  return order.length > new Set(order).size
}

describe.each([
  ['two phones', ['a', 'b']],
  ['three phones', ['a', 'b', 'c']],
])('one PC and %s', (_label, names) => {
  async function start() {
    const h = await setUp(...(names as ('a' | 'b' | 'c')[]))
    const all = names.map((name) => h[name as 'a'])
    return { ...h, all }
  }

  it('carries a chat and a character from one phone to the others', async () => {
    const h = await start()
    const chat = await h.a.create('From A')
    await h.a.addPicture(chat.id, picture('CHAT'))
    await h.a.addCharacter('helper', 'Invented prompt', picture('FACE'))
    const result = await settle(h.pc, ...h.all)
    expect(result.chats).toHaveLength(1)
    expect(result.chats[0].parts).toEqual(['first', '', picture('CHAT')].filter((part) => part !== ''))
    expect(result.characters).toEqual([
      { id: 'helper', name: 'Invented helper', prompt: 'Invented prompt', picture: picture('FACE') },
    ])
  })

  it('keeps every text of a chat changed on the PC and on each phone', async () => {
    const h = await start()
    const chat = await h.pc.create('Shared')
    await settle(h.pc, ...h.all)
    for (const side of [h.pc, ...h.all]) await side.append(chat.id, `written on ${side.name}`)
    const result = await settle(h.pc, ...h.all)
    expect(texts(result)).toEqual(['pc', ...names].map((name) => `first|written on ${name}`).sort())
  })

  it('keeps every version of a character with a picture changed everywhere', async () => {
    const h = await start()
    await h.pc.addCharacter('helper', 'Start', picture('START', 100))
    await settle(h.pc, ...h.all)
    for (const side of [h.pc, ...h.all]) await side.addCharacter('helper', `By ${side.name}`, picture(side.name, 100))
    const result = await settle(h.pc, ...h.all)
    expect(prompts(result)).toEqual(['pc', ...names].map((name) => `By ${name}`).sort())
    expect(result.characters.map((item) => item.picture).sort()).toEqual(
      ['pc', ...names].map((name) => picture(name, 100)).sort()
    )
  })

  it.each(['deleter first', 'editor first'])('lets an edit win over a delete (%s)', async (order) => {
    const h = await start()
    const chat = await h.pc.create('Disputed')
    await h.pc.addCharacter('helper', 'Start')
    await settle(h.pc, ...h.all)
    await h.a.remove(chat.id)
    await h.a.characters.remove('helper')
    await h.b.append(chat.id, 'kept by B')
    await h.b.addCharacter('helper', 'Kept by B')
    const sequence = order === 'deleter first' ? [h.a, h.b] : [h.b, h.a]
    for (const phone of sequence) expectClean(phone, await phone.sync())
    const result = await settle(h.pc, ...h.all)
    expect(texts(result)).toEqual(['first|kept by B'])
    expect(prompts(result)).toEqual(['Kept by B'])
  })

  it('deletes everywhere what one phone deleted and nobody changed', async () => {
    const h = await start()
    const chat = await h.pc.create('Gone')
    await h.pc.create('Stays')
    await h.pc.addCharacter('helper', 'Start', picture('FACE', 100))
    await settle(h.pc, ...h.all)
    await h.a.remove(chat.id)
    await h.a.characters.remove('helper')
    const result = await settle(h.pc, ...h.all)
    expect(result.chats.map((item) => item.name)).toEqual(['Stays'])
    expect(result.characters).toEqual([])
  })

  it('serves phones that sync at exactly the same time, while files move both ways', async () => {
    const h = await start()
    const shared = await h.pc.create('Shared')
    await settle(h.pc, ...h.all)
    // To the phones: a large picture of the PC's. To the PC: one of each phone, and one they all have.
    await h.pc.addPicture(shared.id, picture('FROM-PC'))
    for (const phone of h.all) {
      const own = await phone.create(`Of ${phone.name}`)
      await phone.addPicture(own.id, picture(`FROM-${phone.name}`))
      await phone.addPicture(own.id, picture('SAME-ON-ALL'))
      await phone.append(shared.id, `written on ${phone.name}`)
      await phone.addCharacter(`of-${phone.name}`, `By ${phone.name}`, picture(`FACE-${phone.name}`))
    }
    h.log.length = 0
    const states = await Promise.all(h.all.map((phone) => phone.sync()))
    states.forEach((state, index) => expectClean(h.all[index], state))
    expect(interleaved(h.log)).toBe(true)
    expect(h.log.filter((entry) => entry.type === 'blob-put').length).toBeGreaterThan(names.length)
    const result = await settle(h.pc, ...h.all)
    expect(result.characters).toHaveLength(names.length)
    // The PC's chat, a copy for every phone's version of it that clashed, and each phone's own chat.
    expect(result.chats.filter((chat) => chat.name === 'Shared').length).toBeGreaterThanOrEqual(names.length)
    for (const name of names) {
      expect(result.chats.find((chat) => chat.name === `Of ${name}`)?.parts).toEqual([
        'first',
        picture(`FROM-${name}`),
        picture('SAME-ON-ALL'),
      ])
      expect(result.chats.some((chat) => chat.parts.includes(`written on ${name}`))).toBe(true)
    }
  }, 30_000)

  it('keeps serving the others after the PC removed one phone in the middle of its sync', async () => {
    const h = await start()
    for (const title of ['One', 'Two', 'Three']) await h.pc.create(title)
    await settle(h.pc, ...h.all)
    for (const title of ['A1', 'A2', 'A3']) await h.a.create(title)
    await h.b.create('From B')
    let chats = 0
    h.a.link.beforeRequest = async (type) => {
      if (type === 'chat' && ++chats === 2) await h.pc.controller.revokeDevice(h.a.deviceId() as string)
    }
    const others = h.all.filter((phone) => phone !== h.a)
    const [removed, ...rest] = await Promise.all([h.a.sync(), ...others.map((phone) => phone.sync())])
    expect(removed).toMatchObject({ problem: 'unpaired', revoked: true })
    rest.forEach((state, index) => expectClean(others[index], state))
    const without = await settle(h.pc, ...others)
    expect(without.chats.filter((chat) => chat.name.startsWith('A'))).toHaveLength(1)
    expect(h.pc.main.getState().devices).toHaveLength(names.length - 1)
    expect((await h.a.sync()).problem).toBe('unpaired')

    // A new token: what it has not sent goes over once, and nothing is doubled.
    h.a.link.beforeRequest = async () => {}
    await h.a.pair()
    const result = await settle(h.pc, ...h.all)
    expect(result.chats.map((chat) => chat.name).sort()).toEqual(['A1', 'A2', 'A3', 'From B', 'One', 'Three', 'Two'])
  })

  it('makes no copies when a phone is paired again while still listed', async () => {
    const h = await start()
    await h.a.create('Mine')
    await h.a.addCharacter('helper', 'Start', picture('FACE', 100))
    await settle(h.pc, ...h.all)
    const before = await h.pc.contents()
    const old = h.a.deviceId()
    await h.a.client.unpair()
    await h.a.pair()
    expect(h.a.deviceId()).not.toBe(old)
    expect(await settle(h.pc, ...h.all)).toEqual(before)
    // The PC cannot know that it is the same phone: the old entry stays, and the names tell them apart.
    const listed = h.pc.main.getState().devices.map((item) => item.name)
    expect(listed).toHaveLength(names.length + 1)
    expect(new Set(listed).size).toBe(names.length + 1)
  })

  it('brings a phone up to date that was away for many changes', async () => {
    const h = await start()
    const chats: Awaited<ReturnType<typeof h.pc.create>>[] = []
    for (let index = 0; index < 30; index++) chats.push(await h.pc.create(`Old ${index}`))
    await h.pc.addCharacter('helper', 'Start')
    await settle(h.pc, ...h.all)
    const present = h.all.filter((phone) => phone !== h.b)
    // 24 deletions: more than a phone applies without asking.
    for (const chat of chats.slice(0, 24)) await h.pc.remove(chat.id)
    for (let step = 0; step < 3; step++) {
      for (const phone of present) {
        await phone.create(`${phone.name} step ${step}`)
        await phone.append(chats[25].id, `${phone.name} step ${step}`)
        await phone.addCharacter('helper', `${phone.name} step ${step}`)
      }
      await h.pc.append(chats[26].id, `pc step ${step}`)
      for (const phone of present) {
        const state = await phone.sync()
        if (state.asking) await phone.client.applyDeletions(state.held?.here ?? [])
        expectClean(phone, phone.state())
      }
    }
    // What B did meanwhile: one edit of a chat the PC deleted, one of a chat that was edited elsewhere.
    await h.b.append(chats[0].id, 'written on b while away')
    await h.b.append(chats[25].id, 'written on b while away')

    const asked = await h.b.sync()
    expect(asked.problem).toBeNull()
    expect(asked.held?.here).toHaveLength(23)
    await h.b.client.applyDeletions(asked.held?.here ?? [])
    expectClean(h.b, h.b.state())
    const result = await settle(h.pc, ...h.all)
    expect(result.chats.filter((chat) => chat.name.startsWith('Old')).length).toBeGreaterThanOrEqual(7)
    expect(result.chats.find((chat) => chat.id === chats[0].id)?.parts).toEqual(['first', 'written on b while away'])
    expect(result.chats.filter((chat) => chat.parts.includes('written on b while away'))).toHaveLength(2)
  }, 30_000)

  it('keeps the newer chat when an old backup is restored on one phone', async () => {
    const h = await start()
    const chat = await h.pc.create('Saved')
    await h.pc.addCharacter('helper', 'Old prompt')
    await settle(h.pc, ...h.all)
    const backup = structuredClone(await h.a.repository.rowStore.readSnapshot(chat.id))
    if (!backup) throw new Error('no chat to back up')
    await h.pc.append(chat.id, 'newer')
    await settle(h.pc, ...h.all)

    await h.a.store.importChat(backup.record, backup.rows)
    expect((await h.a.contents()).chats[0].parts).toEqual(['first'])
    const result = await settle(h.pc, ...h.all)
    expect(texts(result)).toEqual(['first', 'first|newer'])
    expect(result.chats.find((item) => item.id === chat.id)?.parts).toEqual(['first', 'newer'])
  })
})
