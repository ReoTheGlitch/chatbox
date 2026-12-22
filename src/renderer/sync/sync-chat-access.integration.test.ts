import 'fake-indexeddb/auto'
import type { SessionSyncStorePort } from '@chatbox/core/ports'
import { createChatApplication } from '@chatbox/react'
import type { Message } from '@shared/types'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CurrentSessionRepository } from '@/adapters/CurrentSessionRepository'
import { IndexedDBSessionMetaStorage } from '@/storage/SessionMetaStorage'
import { IndexedDBSessionRowStore } from '@/storage/SessionRowStorage'
import { repairSyncJournalAtStartup } from './repair-sync-journal'
import { createSyncChatAccess } from './sync-chat-access'

const app = vi.hoisted(() => ({
  rendererApplication: {} as Record<string, unknown>,
  sessionRepository: {} as Record<string, unknown>,
  platform: {} as Record<string, unknown>,
}))

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: app.rendererApplication,
  get sessionRepository() {
    return app.sessionRepository
  },
}))
vi.mock('@/platform', () => ({ default: app.platform }))
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ log: vi.fn() }) }))
vi.mock('@/stores/session/message-queue', () => ({ hasQueuedWork: () => false }))
vi.mock('@/packages/context-management/compaction-progress', () => ({ isCompactionInProgress: () => false }))

const message: Message = { id: 'm1', role: 'user', contentParts: [{ type: 'text', text: 'old text' }], timestamp: 1000 }
const record = { format: 1 as const, heads: ['h1'], history: ['h0'], hash: 'v1:synced', merged: [] }

let dispose = () => {}

async function setup() {
  globalThis.indexedDB = new IDBFactory()
  const values = new Map<string, unknown>()
  const rows = new IndexedDBSessionRowStore()
  const repository = new CurrentSessionRepository({
    dataStorage: {
      getItem: async <T>(key: string, initial: T) => (values.has(key) ? (values.get(key) as T) : initial),
      getItemRaw: async <T>(key: string) => (values.get(key) ?? null) as T | null,
      setItemNow: async (key: string, value: unknown) => void values.set(key, value),
      removeItem: async (key: string) => void values.delete(key),
      getAllKeys: async () => [...values.keys()],
    },
    metaStorage: new IndexedDBSessionMetaStorage(),
    rowStore: rows,
  })
  let ids = 0
  const application = createChatApplication({
    sessionRepository: repository,
    settingsStorage: {} as never,
    settings: { isDesktopLike: () => true },
    queryLifecycle: {} as never,
    session: { createId: () => `chat-${++ids}` },
  })
  dispose = () => application.dispose()
  Object.assign(app.rendererApplication, {
    sessions: application.sessions,
    generationRuntime: { getActiveMessageIds: () => new Set(), waitForGenerationPreparationLeases: () => undefined },
  })
  app.sessionRepository = repository as never
  Object.assign(app.platform, { getSessionRowStore: () => rows, getSessionSyncStore: () => rows.sync })
  const create = () => application.sessions.createSession({ name: 'Chat', type: 'chat', messages: [message] })
  const names = async () => (await repository.meta.getAllIncludingHidden()).map((meta) => meta.name).sort()
  return { application, repository, rows, store: rows.sync, create, names }
}

async function change(store: SessionSyncStorePort, id: string, kind: 'replace' | 'delete') {
  const read = await store.readForSync(id)
  if (read.state !== 'present') throw new Error(read.state)
  const deleting = kind === 'delete'
  return store.apply({
    sessionId: id,
    expectedRevision: read.revision,
    expectedRecordToken: read.recordToken,
    change: deleting
      ? { kind: 'delete' }
      : { kind: 'replace', session: { ...read.snapshot.record, name: 'Synced' }, rows: read.snapshot.rows },
    record: deleting ? { ...record, hash: null } : record,
    contentHash: deleting ? null : 'v1:synced',
    saveRecovery: { reason: 'take' as never, savedAt: 1 },
  })
}

beforeEach(() => {
  for (const holder of [app.rendererApplication, app.platform]) for (const key in holder) delete holder[key]
})
afterEach(() => dispose())

describe('sync writes on the IndexedDB store', () => {
  it('replaces and deletes chats and brings the list up to date', async () => {
    const h = await setup()
    const replaced = await h.create()
    const deleted = await h.create()
    const access = createSyncChatAccess(h.store)
    await expect(access.run(replaced.id, (store) => change(store, replaced.id, 'replace'))).resolves.toMatchObject({
      status: 'done',
    })
    await access.run(deleted.id, (store) => change(store, deleted.id, 'delete'))
    expect(await h.names()).toEqual(['Synced'])
    expect(await h.repository.getSessionHeader(deleted.id)).toBeNull()
    expect(await h.store.listJournal()).toEqual([])
  })

  it('repairs a crash before the list update at startup', async () => {
    const h = await setup()
    const replaced = await h.create()
    const deleted = await h.create()
    await change(h.store, replaced.id, 'replace')
    await change(h.store, deleted.id, 'delete')
    expect(await h.names()).toEqual(['Chat', 'Chat'])
    await repairSyncJournalAtStartup()
    expect(await h.names()).toEqual(['Synced'])
    expect(await h.store.listJournal()).toEqual([])
  })

  it('leaves everything alone at startup with an empty journal', async () => {
    const h = await setup()
    await h.create()
    const initialize = vi.spyOn(h.application.sessions, 'initialize')
    const events = vi.fn()
    h.application.sessionEvents.subscribe(events)
    await repairSyncJournalAtStartup()
    expect(initialize).not.toHaveBeenCalled()
    expect(events).not.toHaveBeenCalled()
    expect(await h.names()).toEqual(['Chat'])
  })
})
