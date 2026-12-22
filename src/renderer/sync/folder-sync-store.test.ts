/** Folder sync on the real session service of a phone and a PC. All names are invented. */

import type { SessionApplicationEvent } from '@chatbox/core/application/session'
import { OpenEditorRegistry, SyncChatApplier } from '@chatbox/core/application/sync'
import { createSyncClient, createSyncHost } from '@chatbox/core/sync/engine'
import { InMemorySessionRepository, InMemorySessionSyncStore } from '@chatbox/core/testing'
import { createChatApplication } from '@chatbox/react'
import type { SessionFolder } from '@shared/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { markFolderDeleted, readFolderSyncState, resetFolderSync } from './folder-sync-state'
import { createFolderSyncStore } from './folder-sync-store'

vi.mock('@/storage', () => ({ default: {}, StorageKey: {}, nonSessionStorageKey: (key: string) => key }))

const disposals: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
})

function device(name: string) {
  const values = new Map<string, unknown>()
  const storage = {
    getItemRaw: <T>(key: string) => Promise.resolve((structuredClone(values.get(key)) ?? null) as T | null),
    setItemNow: (key: string, value: unknown) => Promise.resolve(void values.set(key, structuredClone(value))),
  }
  let ids = 0
  const repository = new InMemorySessionRepository()
  const application = createChatApplication({
    sessionRepository: repository,
    settingsStorage: {} as never,
    settings: { isDesktopLike: () => true },
    queryLifecycle: {} as never,
    session: {
      createId: () => `${name}-${++ids}`,
      folders: {
        load: async () => (await storage.getItemRaw<SessionFolder[]>('session-folders')) ?? [],
        save: (folders: SessionFolder[]) => storage.setItemNow('session-folders', folders),
      },
    },
  })
  disposals.push(() => application.dispose())
  const sessions = application.sessions
  const events: SessionApplicationEvent[] = []
  application.sessionEvents.subscribe((event) => void events.push(event))
  const store = createFolderSyncStore({ sessions, storage, hostId: async () => 'pc', newId: () => `${name}-epoch` })
  const sync = new InMemorySessionSyncStore(repository.rowStore)
  const access = new SyncChatApplier({
    sessions,
    store: sync,
    readRows: (id) => repository.rowStore.readSnapshot(id),
    readRevision: (id) => repository.rowStore.getRevision(id),
    discardSessionRecord: (id) => repository.recordStore.removeRecord(id),
    isGenerating: () => false,
    isSubmitting: () => false,
    hasQueuedWork: () => false,
    editors: new OpenEditorRegistry(),
  })
  const create = async (title: string) => (await sessions.createSession({ name: title, type: 'chat', messages: [] })).id
  const folders = async () => (await sessions.listSessionFolders()).map((folder) => folder.name)
  const header = async (id: string) => (await sessions.getSessionHeader(id))?.header
  const filing = async (id: string) => (await header(id))?.folderId
  return { sessions, storage, store, access, create, folders, filing, header, events, repository }
}

describe('filing what sync decided', () => {
  it('changes the folder only, and marks its events as sync’s own', async () => {
    const pc = device('pc')
    const id = await pc.create('one')
    const before = await pc.header(id)
    pc.events.length = 0
    expect(await pc.sessions.fileSyncedSessions([{ chatId: id, from: null, to: 'f' }])).toEqual([])
    expect(await pc.header(id)).toEqual({ ...before, folderId: 'f' })
    expect((await pc.repository.meta.getById(id))?.folderId).toBe('f')
    const writes = pc.events.filter((event) => event.type === 'session-command-committed')
    expect(writes.map((event) => pc.sessions.isSyncedFolderWrite(event))).toEqual([true])
  })

  it('leaves a chat that was moved meanwhile and reports one that is gone', async () => {
    const pc = device('pc')
    const id = await pc.create('one')
    await pc.sessions.moveSessionToFolder(id, 'mine')
    const moves = [
      { chatId: id, from: null, to: 'theirs' },
      { chatId: 'nowhere', from: null, to: 'theirs' },
    ]
    expect(await pc.sessions.fileSyncedSessions(moves)).toEqual(['nowhere'])
    expect(await pc.filing(id)).toBe('mine')
  })

  it('does not mark the user’s own folder changes', async () => {
    const pc = device('pc')
    pc.events.length = 0
    await pc.sessions.updateSessionFolders(() => [{ id: 'f', name: 'n' }])
    const [event] = pc.events.filter((entry) => entry.type === 'session-folders-changed')
    expect(pc.sessions.isSyncedFolderWrite(event)).toBe(false)
  })
})

describe('the folder store', () => {
  it('syncs folders and filing between two apps and keeps what stays on a device', async () => {
    const [pc, phone] = [device('pc'), device('phone')]
    await pc.sessions.updateSessionFolders(() => [{ id: 'a', name: 'work', workingDirectory: '/invented' }])
    const host = createSyncHost({ access: pc.access, folders: pc.store })
    const client = createSyncClient({ access: phone.access, folders: phone.store })
    const sync = () =>
      client.sync(async (request) => JSON.parse(JSON.stringify(await host.handle(JSON.parse(JSON.stringify(request))))))
    const id = await phone.create('one')
    await phone.sessions.updateSessionFolders(() => [{ id: 'b', name: 'home' }])
    await phone.sessions.moveSessionToFolder(id, 'b')

    const first = await sync()
    expect(first).toMatchObject({ status: 'complete', folders: { changed: 2, moved: 1 } })
    expect(await phone.folders()).toEqual(['work', 'home'])
    expect(await pc.folders()).toEqual(['work', 'home'])
    expect(await pc.filing(id)).toBe('b')
    expect((await phone.sessions.listSessionFolders())[0]).toEqual({ id: 'a', name: 'work' })
    expect((await pc.sessions.listSessionFolders())[0].workingDirectory).toBe('/invented')

    await phone.sessions.updateSessionFolders((list) => list.filter((folder) => folder.id !== 'b'))
    await markFolderDeleted(phone.storage, 'b')
    await sync()
    expect(await pc.folders()).toEqual(['work'])
    expect((await readFolderSyncState(phone.storage)).deleted).toEqual([])
    expect((await readFolderSyncState(pc.storage)).deleted).toEqual(['b'])
  })

  it('refuses to read a damaged folder list instead of taking it as empty', async () => {
    const pc = device('pc')
    await pc.storage.setItemNow('session-folders', 'broken')
    await expect(pc.store.read()).rejects.toThrow()
    await expect(pc.store.updateFolders((current) => current)).rejects.toThrow()
  })

  it('forgets what was common and renames the list on a backup import, keeping the marks', async () => {
    const pc = device('pc')
    await markFolderDeleted(pc.storage, 'x')
    expect(await pc.store.epoch()).toBe('pc-epoch')
    const common = await pc.store.openCommon()
    await common.write({ epoch: 'e', common: { folders: [], chats: {}, alone: {} } })
    await resetFolderSync(pc.storage)
    const state = await readFolderSyncState(pc.storage)
    expect(state).toEqual({ format: 1, deleted: ['x'], hosts: [] })
  })
})
