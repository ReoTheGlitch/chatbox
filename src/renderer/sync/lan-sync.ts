/** Creates the controller that fits this device and keeps it for the screens. */
import { App } from '@capacitor/app'
import type { CopilotRecovery, CopilotRecoverySummary, CopilotSyncStorePort } from '@chatbox/core/ports'
import type { SyncBlobPort } from '@chatbox/core/sync/engine'
import { v4 as uuid } from 'uuid'
import { rendererApplication } from '@/app/renderer-application'
import platform, { blobHashStorage } from '@/platform'
import storage from '@/storage'
import { subscribeBlobChanges, trackBlobWrite } from '@/storage/blob-write-tracker'
import {
  addOrUpdateMyCopilot,
  getCopilotName,
  readStoredCopilots,
  subscribeCharacterChanges,
  withCopilotDefinitionsLock,
  writeSyncedCopilots,
} from '@/stores/memoryRuntime'
import type { LanSyncClientController } from './client-controller'
import { listRecoveries, readRecovery, removeRecovery } from './copilot-sync-state'
import type { LanSyncHostController } from './host-controller'
import { lanSyncStore } from './lan-sync-store'
import { openEditors } from './open-editors'
import { lanSyncPlatform } from './support'

let host: LanSyncHostController | null = null
let client: LanSyncClientController | null = null
let started: Promise<void> | null = null

export const getLanSyncHost = () => host
export const getLanSyncClient = () => client

async function createAccess() {
  const { createSyncChatAccess } = await import('./sync-chat-access')
  return createSyncChatAccess(platform.getSessionSyncStore())
}

async function createCharacterStore(): Promise<CopilotSyncStorePort> {
  const { createCopilotSyncStore } = await import('./copilot-sync-store')
  return createCopilotSyncStore({
    list: {
      withLock: (work) => withCopilotDefinitionsLock(() => work()),
      read: readStoredCopilots,
      write: writeSyncedCopilots,
    },
    storage,
    editors: openEditors,
  })
}

async function createFolderStore(hostId: () => Promise<string>) {
  const { createFolderSyncStore } = await import('./folder-sync-store')
  return createFolderSyncStore({ sessions: rendererApplication.sessions, storage, hostId, newId: uuid })
}

let blobs: Promise<SyncBlobPort> | null = null

/** One for the app run: it keeps what it has read. */
function getBlobStore(): Promise<SyncBlobPort> {
  blobs ??= import('./blob-store').then(({ createSyncBlobStore }) =>
    createSyncBlobStore({
      read: (key) => platform.getStoreBlob(key),
      write: (key, value) => platform.setStoreBlob(key, value),
      hashes: blobHashStorage,
      subscribe: subscribeBlobChanges,
      protect: trackBlobWrite,
    })
  )
  return blobs
}

async function startHost(): Promise<void> {
  const api = window.electronAPI
  if (!api?.onLanSyncRequest) return
  const { createLanSyncHostController } = await import('./host-controller')
  host = createLanSyncHostController({
    invoke: (channel, ...args) => api.invoke(channel, ...args),
    onRequest: (callback) => api.onLanSyncRequest(callback),
    onState: (callback) => api.onLanSyncState(callback),
    createHost: async () => {
      const [{ createSyncHost }, { SYNC_STARTER_CHATS }] = await Promise.all([
        import('@chatbox/core/sync/engine'),
        import('./starters'),
      ])
      return createSyncHost({
        access: await createAccess(),
        characters: await createCharacterStore(),
        folders: await createFolderStore(async () => ''),
        blobs: await getBlobStore(),
        starters: SYNC_STARTER_CHATS,
      })
    },
    storageReady: () => rendererApplication.sessions.initialize(),
    onUnload: (callback) => {
      window.addEventListener('pagehide', callback)
      return () => window.removeEventListener('pagehide', callback)
    },
    store: lanSyncStore,
  })
  await host.start()
}

function appLifecycle() {
  let active = document.visibilityState !== 'hidden'
  const listeners = new Set<(active: boolean) => void>()
  const set = (next: boolean) => {
    active = next
    for (const listener of listeners) listener(next)
  }
  void App.addListener('appStateChange', ({ isActive }) => set(isActive)).catch(() => {})
  document.addEventListener('visibilitychange', () => set(document.visibilityState !== 'hidden'))
  return {
    isActive: () => active,
    subscribe(listener: (active: boolean) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

async function startClient(): Promise<void> {
  const { AndroidLanSync } = await import('@/platform/android_lan_sync')
  if (!(await AndroidLanSync.isSupported()).supported) return
  const [{ createLanSyncClientController }, { createLanSyncPrefs }, { showDeletionQuestions }] = await Promise.all([
    import('./client-controller'),
    import('./prefs'),
    import('@/components/sync/deletion-questions'),
  ])
  client = createLanSyncClientController({
    plugin: AndroidLanSync,
    createClient: async () => {
      const [{ createSyncClient }, { SYNC_STARTER_CHATS }] = await Promise.all([
        import('@chatbox/core/sync/engine'),
        import('./starters'),
      ])
      return createSyncClient({
        access: await createAccess(),
        characters: await createCharacterStore(),
        folders: await createFolderStore(async () => (await AndroidLanSync.getState()).hostId ?? ''),
        blobs: await getBlobStore(),
        starters: SYNC_STARTER_CHATS,
      })
    },
    isOwnWrite: (event) => rendererApplication.sessions.isSyncedFolderWrite(event),
    characterName: async (characterId) => (await getCopilotName(characterId)) ?? null,
    characterChanges: { subscribe: subscribeCharacterChanges },
    chatName: async (chatId) => {
      await rendererApplication.sessions.initialize()
      return (await rendererApplication.sessions.repository.meta.getById(chatId))?.name ?? null
    },
    events: rendererApplication.sessionEvents,
    lifecycle: appLifecycle(),
    deviceName: async () => (await platform.getDeviceName().catch(() => '')) || 'Android',
    prefs: createLanSyncPrefs(window.localStorage),
    store: lanSyncStore,
  })
  showDeletionQuestions(lanSyncStore)
  await client.start()
}

/** Call after storage is initialised and the startup repair is done. */
export function startLanSync(): Promise<void> {
  const role = lanSyncPlatform()
  started ??= (role === 'host' ? startHost() : role === 'client' ? startClient() : Promise.resolve()).catch((error) => {
    console.error('Could not start LAN sync', error instanceof Error ? error.name : 'error')
  })
  return started
}

/** Creates a new chat from a saved earlier version and returns its id. */
export async function restoreEarlierVersion(recoveryId: string): Promise<string> {
  const { restoreAsNewChat } = await import('./recovery')
  const id = await restoreAsNewChat(
    {
      store: platform.getSessionSyncStore(),
      access: await createAccess(),
      moveToTop: (sessionId) => rendererApplication.sessions.updateSessionSortOrder(sessionId, Date.now()),
    },
    recoveryId
  )
  client?.notifyChange()
  return id
}

/** Earlier versions of characters that sync or a backup import replaced or removed, newest first. */
export function listCharacterRecovery(): Promise<CopilotRecoverySummary[]> {
  return listRecoveries(storage)
}

/** Rejects if the version is listed but its content is gone. */
export function readCharacterRecovery(id: string): Promise<CopilotRecovery | null> {
  return readRecovery(storage, id)
}

/** Creates a new character from a saved earlier version and returns its id. */
export async function restoreCharacter(recoveryId: string): Promise<string> {
  const { characterForRestore } = await import('@chatbox/core/sync/engine')
  const saved = await readCharacterRecovery(recoveryId)
  if (!saved) throw new Error('The saved version no longer exists')
  const copilot = characterForRestore(saved, uuid, Date.now())
  await addOrUpdateMyCopilot(copilot)
  return copilot.id
}

export function deleteCharacterRecovery(id: string): Promise<void> {
  return withCopilotDefinitionsLock(() => removeRecovery(storage, id))
}
