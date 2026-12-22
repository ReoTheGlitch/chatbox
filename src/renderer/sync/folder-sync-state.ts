/**
 * The key-value entry of folder sync: folders deleted here, what the phone had in common with each PC at
 * the last sync, and on the PC a name for its list. Writes run one at a time.
 */
import type { FolderSyncCommon } from '@chatbox/core/ports'
import { commonLayoutSchema } from '@chatbox/core/sync/engine'
import { StorageKey } from '@/storage/storage-key'

export interface FolderSyncStorage {
  getItemRaw<T>(key: string): Promise<T | null>
  setItemNow<T>(key: string, value: T): Promise<void>
}

/** More deletions than this are not remembered: the oldest folders would then come back. */
const MAX_MARKS = 1_000
/** PCs whose common layout is kept. */
const MAX_HOSTS = 4

export interface FolderSyncState {
  format: 1
  deleted: string[]
  epoch?: string
  /** Newest last. */
  hosts: [hostId: string, saved: FolderSyncCommon][]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Damaged entries are dropped: folders and filings are then only combined, never removed. */
export async function readFolderSyncState(storage: FolderSyncStorage): Promise<FolderSyncState> {
  const stored = await storage.getItemRaw<unknown>(StorageKey.FolderSync)
  const state: FolderSyncState = { format: 1, deleted: [], hosts: [] }
  if (!isObject(stored) || stored.format !== 1) return state
  if (Array.isArray(stored.deleted)) state.deleted = stored.deleted.filter((id): id is string => typeof id === 'string')
  if (typeof stored.epoch === 'string') state.epoch = stored.epoch
  for (const entry of Array.isArray(stored.hosts) ? stored.hosts : []) {
    if (!Array.isArray(entry)) continue
    const [hostId, saved] = entry as [unknown, unknown]
    if (typeof hostId !== 'string' || !isObject(saved) || typeof saved.epoch !== 'string') continue
    const common = commonLayoutSchema.safeParse(saved.common)
    if (common.success) state.hosts.push([hostId, { epoch: saved.epoch, common: common.data }])
  }
  return state
}

let queue: Promise<unknown> = Promise.resolve()

/** `change` returns false if there is nothing to write. */
export function changeFolderSyncState(
  storage: FolderSyncStorage,
  change: (state: FolderSyncState) => boolean
): Promise<FolderSyncState> {
  const result = queue.then(async () => {
    const state = await readFolderSyncState(storage)
    if (change(state)) {
      state.deleted = state.deleted.slice(-MAX_MARKS)
      state.hosts = state.hosts.slice(-MAX_HOSTS)
      await storage.setItemNow(StorageKey.FolderSync, state)
    }
    return state
  })
  queue = result.catch(() => undefined)
  return result
}

export async function markFolderDeleted(storage: FolderSyncStorage, folderId: string): Promise<void> {
  try {
    await changeFolderSyncState(storage, (state) => {
      state.deleted = [...state.deleted.filter((id) => id !== folderId), folderId]
      return true
    })
  } catch {
    // The folder is deleted here either way; without the mark it comes back with the next sync.
    console.warn('Could not remember a deleted folder for sync')
  }
}

/** For a backup import: what was common no longer says who changed what. Deletion marks stay. */
export async function resetFolderSync(storage: FolderSyncStorage): Promise<void> {
  try {
    await changeFolderSyncState(storage, (state) => {
      if (!state.hosts.length && !state.epoch) return false
      state.hosts = []
      delete state.epoch
      return true
    })
  } catch {
    // The import goes on; the next sync then decides filing from the older common layout.
    console.warn('Could not reset folder sync')
  }
}
