/** The running app's side of folder sync. Rules: docs/technical/lan-sync-folders.md. */
import type { SessionService } from '@chatbox/core/application/session'
import type { FolderSet, FolderSyncStore, SyncFolder } from '@chatbox/core/ports'
import type { SessionFolder } from '@shared/types'
import { parseStoredFolders } from '@/adapters/RendererSessionFolderStore'
import { StorageKey } from '@/storage/storage-key'
import { changeFolderSyncState, type FolderSyncStorage, readFolderSyncState } from './folder-sync-state'

export interface FolderSyncStoreOptions {
  sessions: Pick<
    SessionService,
    'listSessionFolders' | 'updateSessionFolders' | 'listSessionFiling' | 'fileSyncedSessions'
  >
  storage: FolderSyncStorage
  /** Phone: the paired PC. */
  hostId: () => Promise<string>
  newId: () => string
}

const travelling = ({ id, name, copilotId }: SessionFolder): SyncFolder => ({
  id,
  name,
  ...(copilotId ? { copilotId } : {}),
})

/** A list with one id twice could not be sent. */
const unique = (folders: readonly SessionFolder[]) => [
  ...new Map(folders.map((folder) => [folder.id, folder])).values(),
]

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function createFolderSyncStore(options: FolderSyncStoreOptions): FolderSyncStore {
  const { sessions, storage } = options
  const checkStored = async () => {
    parseStoredFolders(await storage.getItemRaw<unknown>(StorageKey.SessionFolders))
  }
  return {
    async read() {
      await checkStored()
      const folders = unique(await sessions.listSessionFolders()).map(travelling)
      const { deleted } = await readFolderSyncState(storage)
      const filing = await sessions.listSessionFiling()
      const chats = Object.fromEntries(filing.map((chat) => [chat.id, chat.folderId || null]))
      return { folders, deleted, chats }
    },

    async updateFolders(update) {
      await checkStored()
      const { deleted } = await readFolderSyncState(storage)
      let next = null as FolderSet | null
      await sessions.updateSessionFolders((current) => {
        const list = unique(current)
        next = update({ folders: list.map(travelling), deleted })
        // What stays on this device is kept, also when two folders of a character became one.
        const saved = next.folders.map((folder) => {
          const local =
            list.find((item) => item.id === folder.id) ??
            (folder.copilotId ? list.find((item) => item.copilotId === folder.copilotId) : undefined)
          return { ...local, ...folder }
        })
        return same(saved.map(travelling), current.map(travelling)) ? null : saved
      }, true)
      if (!next) return
      const result = next
      await changeFolderSyncState(storage, (state) => {
        // Deleted by the user while this ran: kept.
        const added = state.deleted.filter((id) => !deleted.includes(id) && !result.deleted.includes(id))
        const marks = [...result.deleted, ...added]
        if (same(marks, state.deleted)) return false
        state.deleted = marks
        return true
      })
    },

    fileChats: (moves) => sessions.fileSyncedSessions(moves),

    async epoch() {
      const state = await changeFolderSyncState(storage, (current) => {
        if (current.epoch) return false
        current.epoch = options.newId()
        return true
      })
      return state.epoch as string
    },

    async openCommon() {
      const hostId = await options.hostId()
      return {
        async read() {
          return (await readFolderSyncState(storage)).hosts.find(([id]) => id === hostId)?.[1] ?? null
        },
        async write(value) {
          await changeFolderSyncState(storage, (state) => {
            state.hosts = [...state.hosts.filter(([id]) => id !== hostId), [hostId, value]]
            return true
          })
        },
      }
    },
  }
}
