/** The storage side of folder sync. Rules: docs/technical/lan-sync-folders.md. */
import type { CommonLayout, FolderLayout, FolderSet } from '../sync/folder-layout'

export type { CommonLayout, Filing, FolderLayout, FolderSet, SyncFolder } from '../sync/folder-layout'

export interface FolderSyncMove {
  chatId: string
  from: string | null
  to: string | null
}

export interface FolderSyncCommon {
  common: CommonLayout
  /** Of the PC's list it was made with. */
  epoch: string
}

export interface FolderSyncStore {
  /** Rejects if the saved folder list cannot be read. */
  read(): Promise<FolderLayout>
  /** Nothing else changes the folders while `update` is applied. */
  updateFolders(update: (current: FolderSet) => FolderSet): Promise<void>
  /**
   * Files each chat that is still in `from`; one moved meanwhile is left where it is. Changes nothing
   * else of a chat. Returns the chats that could not be written.
   */
  fileChats(moves: readonly FolderSyncMove[]): Promise<string[]>
  /** PC: names this device's list. A new one after a backup import. */
  epoch(): Promise<string>
  /** Phone: the common layout with the PC paired at the time of this call. */
  openCommon(): Promise<{ read(): Promise<FolderSyncCommon | null>; write(value: FolderSyncCommon): Promise<void> }>
}
