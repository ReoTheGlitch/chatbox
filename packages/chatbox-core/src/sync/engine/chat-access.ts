/** How the sync engine reaches this device's chats. The application implements it. */
import type { SessionSyncChat, SessionSyncStorePort } from '../../ports/session-sync-store'

export type SyncBusyReason = 'generating' | 'queued' | 'editing' | 'awaiting-approval' | 'unmigrated' | 'locked'

export type SyncAccessResult<T> = { status: 'done'; value: T } | { status: 'busy'; reason: SyncBusyReason }

export interface SyncChatAccess {
  /**
   * Holds the chat's normal write lock while `work` runs, after checking under the lock that the chat is
   * not busy. Do all reads and applies of one chat inside it. Never nest calls. Afterwards the application
   * updates the chat list and open screens and clears the journal.
   */
  run<T>(sessionId: string, work: (store: SessionSyncStorePort) => Promise<T>): Promise<SyncAccessResult<T>>
  /** Not under any lock. */
  listChats(): Promise<SessionSyncChat[]>
}
