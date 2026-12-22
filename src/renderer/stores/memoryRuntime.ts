import { MY_COPILOTS_STORAGE_KEY } from '@chatbox/core/application/copilots'
import {
  AGENT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  COPILOT_MEMORY_TOKENS_STORAGE_KEY,
  type CopilotMemoryOwner,
  MemoryService,
} from '@chatbox/core/application/memory'
import type { CopilotDetail } from '@shared/types'
import { type CopilotMemoryStateToken, parseCopilotMemoryStateTokens } from '@shared/types/agent-persona'
import { getDefaultStore } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import { v4 as uuid } from 'uuid'
import storage from '@/storage'
import { nonSessionStorageKey } from '@/storage/non-session-key'
import { resetCopilotSyncForImport, sameDefinition, setDeletedMark } from '@/sync/copilot-sync-state'
import { CharacterChangedBySyncError, type CharacterSaveGuard } from '@/sync/open-editors'

/**
 * An `atomWithStorage` that also keeps its current value in a module-level mirror.
 * The atom only touches storage once a React component subscribes, so non-React
 * callers resolving a session's memory scope read the mirror to see UI edits
 * while their persistence is still pending.
 */
function createMirroredListAtom<T>(
  key: string,
  write: (value: T[]) => Promise<void>,
  remove: () => Promise<void>,
  parse?: (value: unknown) => T[]
) {
  let current: T[] | undefined
  let pendingRead: Promise<T[]> | undefined
  let replacingFromStorage = false

  /** Load the persisted list once; a write landing meanwhile is newer and wins. */
  const read = (storageKey: string = key, initialValue: T[] = []): Promise<T[]> => {
    if (current !== undefined) return Promise.resolve(current)
    pendingRead ??= storage
      .getItem<unknown>(storageKey, initialValue, { persistInitialValue: true })
      .then((stored) => {
        if (current === undefined) current = parse ? parse(stored) : (stored as T[])
        return current
      })
      .finally(() => {
        pendingRead = undefined
      })
    return pendingRead
  }

  const listAtom = atomWithStorage<T[]>(key, [], {
    getItem: read,
    setItem(_storageKey: string, value: T[]): Promise<void> {
      current = value
      if (replacingFromStorage) return Promise.resolve()
      return write(value)
    },
    removeItem(): Promise<void> {
      current = []
      return remove()
    },
  })

  const update = (updater: (items: T[]) => T[]): Promise<void> => {
    const store = getDefaultStore()
    if (current !== undefined) return store.set(listAtom, updater(current))
    // One hydration read resolves for every mutation waiting on it, so build on the
    // mirror rather than that shared value: otherwise the second mutation restarts
    // from the pre-hydration list and drops the first.
    return read().then((items) => store.set(listAtom, updater(current ?? items)))
  }

  const reload = async (): Promise<T[]> => {
    await pendingRead?.catch(() => undefined)
    current = undefined
    const value = await read()
    replacingFromStorage = true
    try {
      await getDefaultStore().set(listAtom, value)
    } finally {
      replacingFromStorage = false
    }
    return value
  }

  /** Show a list that is already saved, without writing it again. */
  const publish = (value: T[]): void => {
    replacingFromStorage = true
    try {
      void getDefaultStore().set(listAtom, value)
    } finally {
      replacingFromStorage = false
    }
  }
  return { atom: listAtom, read, update, reload, publish, peek: () => current }
}

/** Keep preference writes durable and ordered. */
function createMemoryPreferenceWriter<T>(write: (value: T[]) => Promise<void>): (value: T[]) => Promise<void> {
  let pending: Promise<void> = Promise.resolve()
  return (value) => {
    const written = pending.then(() => write(value))
    pending = written.catch(() => undefined)
    return written
  }
}

const myCopilots = createMirroredListAtom<CopilotDetail>(
  MY_COPILOTS_STORAGE_KEY,
  createMemoryPreferenceWriter<CopilotDetail>((value) =>
    storage.setItemNow(nonSessionStorageKey(MY_COPILOTS_STORAGE_KEY), value)
  ),
  () => storage.removeItem(nonSessionStorageKey(MY_COPILOTS_STORAGE_KEY))
)
const memoryOwners = createMirroredListAtom<CopilotMemoryOwner>(
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  createMemoryPreferenceWriter<CopilotMemoryOwner>((value) =>
    storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_OWNERS_STORAGE_KEY), value)
  ),
  () => storage.removeItem(nonSessionStorageKey(COPILOT_MEMORY_OWNERS_STORAGE_KEY))
)
const memoryTokens = createMirroredListAtom<CopilotMemoryStateToken>(
  COPILOT_MEMORY_TOKENS_STORAGE_KEY,
  createMemoryPreferenceWriter<CopilotMemoryStateToken>((value) =>
    storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_TOKENS_STORAGE_KEY), value)
  ),
  () => storage.removeItem(nonSessionStorageKey(COPILOT_MEMORY_TOKENS_STORAGE_KEY)),
  parseCopilotMemoryStateTokens
)

export async function getCopilotName(copilotId: string): Promise<string | undefined> {
  return (await myCopilots.read()).find((copilot) => copilot.id === copilotId)?.name
}

export const reloadCopilotDefinitions = async (): Promise<void> => {
  await myCopilots.reload()
}

export const myCopilotsAtom = myCopilots.atom
export const copilotMemoryOwnersAtom = memoryOwners.atom
export const copilotMemoryTokensAtom = memoryTokens.atom

export const rendererMemoryService = new MemoryService({
  storage: {
    get: <T>(key: string) => storage.getItemRaw<T>(key),
    set: <T>(key: string, value: T): Promise<void> => {
      switch (key) {
        case AGENT_MEMORIES_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(AGENT_MEMORIES_STORAGE_KEY), value)
        case COPILOT_MEMORIES_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORIES_STORAGE_KEY), value)
        case COPILOT_MEMORY_OWNERS_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_OWNERS_STORAGE_KEY), value)
        case COPILOT_MEMORY_TOKENS_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_TOKENS_STORAGE_KEY), value)
        default:
          return Promise.reject(new Error('Unsupported memory storage key'))
      }
    },
  },
  preferenceLists: { owners: memoryOwners, tokens: memoryTokens },
})

let definitionMutation: Promise<unknown> = Promise.resolve()

export interface CopilotDefinitionStorageScope {
  reload(): Promise<void>
}

/** Serialize definition mutations and memory retirement. */
export function withCopilotDefinitionsLock<T>(
  operation: (scope: CopilotDefinitionStorageScope) => Promise<T>
): Promise<T> {
  const run = definitionMutation.then(async () => {
    await Promise.allSettled([myCopilots.read()])
    return operation({
      reload: async () => {
        await myCopilots.reload()
      },
    })
  })
  definitionMutation = run.catch(() => undefined)
  return run
}

/** A change to the characters made on this device by the user or an import, never by sync. */
export type CharacterChangeListener = (removed?: { id: string; name: string }) => void

const characterChangeListeners = new Set<CharacterChangeListener>()

export function subscribeCharacterChanges(listener: CharacterChangeListener): () => void {
  characterChangeListeners.add(listener)
  return () => characterChangeListeners.delete(listener)
}

export function notifyCharacterChange(removed?: { id: string; name: string }): void {
  for (const listener of characterChangeListeners) listener(removed)
}

/** For character sync. Call both inside the definitions lock. */
export const readStoredCopilots = (): Promise<unknown> => storage.getItemRaw<unknown>(MY_COPILOTS_STORAGE_KEY)

export async function writeSyncedCopilots(copilots: CopilotDetail[]): Promise<void> {
  await storage.setItemNow(nonSessionStorageKey(MY_COPILOTS_STORAGE_KEY), copilots)
  myCopilots.publish(copilots)
}

/** For a backup import: no sync runs between forgetting the versions and `write` replacing the list. */
export function replaceMyCopilotsForImport(imported: unknown, write: () => Promise<void>): Promise<void> {
  return withCopilotDefinitionsLock(async ({ reload }) => {
    await resetCopilotSyncForImport(storage, {
      current: await readStoredCopilots(),
      imported,
      now: Date.now(),
      newId: uuid,
    })
    await write()
    // The list in memory is the old one until it is read again; an edit must not start from it.
    await reload().catch(() => undefined)
  })
}

/** A missed mark only brings the character back at the next sync, so it must not fail the user's action. */
async function markDeleted(copilotId: string, deleted: boolean): Promise<void> {
  try {
    await setDeletedMark(storage, copilotId, deleted)
  } catch (error) {
    console.warn('Could not update the deletion mark of a character', error instanceof Error ? error.name : 'error')
  }
}

/** With a guard, rejects with `CharacterChangedBySyncError` instead of writing over what sync wrote. */
export function addOrUpdateMyCopilot(target: CopilotDetail, guard?: CharacterSaveGuard): Promise<void> {
  return withCopilotDefinitionsLock(async () => {
    if (guard?.changedBySync()) throw new CharacterChangedBySyncError()
    let added = false
    let changed = false
    await myCopilots
      .update((copilots) => {
        const existingIndex = copilots.findIndex((copilot) => copilot.id === target.id)
        if (existingIndex === -1) {
          added = changed = true
          return [{ ...target, createdAt: Date.now(), updatedAt: Date.now() }, ...copilots]
        }
        return copilots.map((copilot, index) => {
          if (index !== existingIndex) return copilot
          const next = { ...copilot, ...target, updatedAt: Date.now() }
          changed = !sameDefinition(copilot, next)
          return next
        })
      })
      .catch(async (error: unknown) => {
        // The list in memory holds what was not saved; reading storage again drops it.
        await myCopilots.reload().catch(() => undefined)
        throw error
      })
    if (added) await markDeleted(target.id, false)
    if (changed) notifyCharacterChange()
  })
}

/** For adding a store character: one that is already here, such as from sync, is left as it is. */
export function addMyCopilotIfMissing(target: CopilotDetail): Promise<void> {
  return withCopilotDefinitionsLock(async () => {
    let added = false
    await myCopilots.update((copilots) => {
      added = !copilots.some((copilot) => copilot.id === target.id)
      return added ? [{ ...target, createdAt: Date.now(), updatedAt: Date.now() }, ...copilots] : copilots
    })
    if (!added) return
    await markDeleted(target.id, false)
    notifyCharacterChange()
  })
}

/** Pins or unpins the entry as it is now, not as a screen last showed it. A star is not a change for sync. */
export function setMyCopilotStarred(id: string, starred: boolean): Promise<void> {
  return withCopilotDefinitionsLock(async () => {
    if (!(await myCopilots.read()).some((copilot) => copilot.id === id)) return
    await myCopilots.update((copilots) =>
      copilots.map((copilot) => (copilot.id === id ? { ...copilot, starred } : copilot))
    )
  })
}

export function removeMyCopilot(id: string): Promise<void> {
  return withCopilotDefinitionsLock(async () => {
    const previous = await myCopilots.read()
    const removed = previous.find((copilot) => copilot.id === id)
    await rendererMemoryService.retireCopilot(
      id,
      () => myCopilots.update((copilots) => copilots.filter((copilot) => copilot.id !== id)),
      async () => {
        await myCopilots.update(() => previous)
        await myCopilots.reload()
      }
    )
    if (!removed) return
    // Only now that the list is saved.
    await markDeleted(id, true)
    notifyCharacterChange({ id, name: removed.name })
  })
}
