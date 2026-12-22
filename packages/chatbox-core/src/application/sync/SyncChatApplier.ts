/**
 * The application side of LAN sync writes. Rules: docs/technical/lan-sync-design.md, "Applying a change safely".
 *
 * A sync write goes below the session service, straight into the store. This class gives it the lock a
 * normal save takes, refuses busy chats, and afterwards brings the chat list and open screens up to date
 * from the store's journal.
 */

import { hasPendingPauseInteraction } from '../../message-approval'
import { SessionStorageBusyError } from '../../ports'
import type { LoggerPort } from '../../ports/logger'
import type { SessionRowSnapshot } from '../../ports/session-row-store'
import {
  type SessionSyncJournalEntry,
  SessionSyncStoreError,
  type SessionSyncStorePort,
} from '../../ports/session-sync-store'
import { parentChatId } from '../../sync/clash-plan'
import type { SyncAccessResult, SyncBusyReason, SyncChatAccess } from '../../sync/engine/chat-access'
import { describeError } from '../../utils/describe-error'
import { SessionMigrationError } from '../session/SessionRowMigration'
import type { SessionService } from '../session/SessionService'
import type { SessionExternalOrder } from '../session/SessionWriteCoordinator'
import type { OpenEditorRegistry } from './OpenEditorRegistry'

export interface SyncChatApplierOptions {
  sessions: SessionService
  store: SessionSyncStorePort
  /** Current rows of a chat; null without rows. Must not migrate or take the write lock. */
  readRows: (sessionId: string) => Promise<SessionRowSnapshot | null>
  /** The row revision, which a deleted chat keeps; null if the chat was never written. No write lock. */
  readRevision: (sessionId: string) => Promise<number | null>
  /**
   * Removes the pre-row record of a chat, if any. Called under the write lock, so it must not take it.
   * A record left behind would be migrated again and bring a deleted chat back.
   */
  discardSessionRecord: (sessionId: string) => Promise<void>
  /** A reply or summary is being prepared or written. A paused reply also counts. */
  isGenerating: (sessionId: string) => boolean
  /** A submission already owns or waits for the reply turn, so its placeholder must not be "recovered". */
  isSubmitting: (sessionId: string) => boolean
  hasQueuedWork: (sessionId: string) => boolean
  /** This window's editors; a chat with one is left alone. */
  editors: OpenEditorRegistry
  logger?: LoggerPort
}

type Locked<T> =
  | { status: 'busy'; reason: SyncBusyReason }
  | { status: 'done'; value: T }
  | { status: 'failed'; error: unknown }

/** Thrown out of `apply` when an editor of the chat was open at some point during the run. */
class EditorOpenedError extends Error {}

interface Projection {
  entry: SessionSyncJournalEntry
  deleted: boolean
}

export class SyncChatApplier implements SyncChatAccess {
  constructor(private readonly options: SyncChatApplierOptions) {}

  async listChats() {
    await this.options.sessions.initialize()
    return this.options.store.listChats()
  }

  async run<T>(sessionId: string, work: (store: SessionSyncStorePort) => Promise<T>): Promise<SyncAccessResult<T>> {
    const { sessions, editors } = this.options
    // Read before any await: an editor's save may be queued ahead of this run's lock even if it
    // closes before the run gets there.
    const editing = editors.isEditing(sessionId)
    const openings = editors.openings(sessionId)
    await sessions.initialize()
    if (this.options.isSubmitting(sessionId)) return { status: 'busy', reason: 'generating' }
    if (editing) return { status: 'busy', reason: 'editing' }
    const editorSeen = () => editors.isEditing(sessionId) || editors.openings(sessionId) !== openings
    const writes: Array<() => void> = []
    // Both of these take the write lock themselves, so they run before it is held.
    try {
      await sessions.repository.getSessionHeader(sessionId)
      await sessions.recoverInterruptedGenerations(sessionId)
    } catch (error) {
      if (error instanceof SessionStorageBusyError) return { status: 'busy', reason: 'locked' }
      if (error instanceof SessionMigrationError) return { status: 'busy', reason: 'unmigrated' }
      throw error
    }

    let entered = false
    let outcome: { locked: Locked<T>; projection: Projection | null }
    try {
      outcome = await sessions.writes.runExternalWrite(sessionId, async () => {
        const locked = await sessions.repository.projectSessionMetadata(sessionId, async (): Promise<Locked<T>> => {
          entered = true
          const reason = await this.busyReason(sessionId)
          if (reason) return { status: 'busy', reason }
          try {
            return { status: 'done', value: await work(this.storeFor(sessionId, editorSeen, writes)) }
          } catch (error) {
            if (error instanceof EditorOpenedError) return { status: 'busy', reason: 'editing' }
            return { status: 'failed', error }
          }
        })
        // An earlier write of this run still needs its projection when a later one was refused.
        const skip = locked.status === 'busy' && !writes.length
        return { locked, projection: skip ? null : await this.tryProject(sessionId) }
      })
      if (outcome.projection) await this.finish(outcome.projection)
    } catch (error) {
      if (!entered && error instanceof SessionStorageBusyError) return { status: 'busy', reason: 'locked' }
      throw error
    } finally {
      for (const end of writes) end()
    }
    if (outcome.locked.status === 'failed') throw outcome.locked.error
    return outcome.locked
  }

  /** Finishes writes that a crash or an error left half done. Safe to repeat. */
  async repairJournal(): Promise<void> {
    const journal = await this.options.store.listJournal()
    if (!journal.length) return
    const { sessions } = this.options
    await sessions.initialize()
    for (const { sessionId } of journal) {
      const end = this.options.editors.beginSyncWrite(sessionId)
      try {
        const projection = await sessions.writes.runExternalWrite(sessionId, () => this.tryProject(sessionId))
        if (projection) await this.finish(projection)
      } catch (error) {
        await this.warn('Failed to repair a synced chat', sessionId, error)
      } finally {
        end()
      }
    }
  }

  private async busyReason(sessionId: string): Promise<SyncBusyReason | null> {
    const messages = (await this.options.readRows(sessionId))?.rows.messages.map((row) => row.message) ?? []
    // Before the generation check: a paused reply is also an active one.
    if (hasPendingPauseInteraction(messages)) return 'awaiting-approval'
    if (this.options.isGenerating(sessionId) || messages.some((message) => message.generating)) return 'generating'
    if (this.options.hasQueuedWork(sessionId)) return 'queued'
    if (this.options.editors.isEditing(sessionId)) return 'editing'
    return null
  }

  /** The store as `work` sees it: it writes only the chat whose lock is held. */
  private storeFor(sessionId: string, editorSeen: () => boolean, writes: Array<() => void>): SessionSyncStorePort {
    const { store, editors, readRevision, discardSessionRecord } = this.options
    const own = (id: string, operation: 'apply' | 'mark') => {
      if (id !== sessionId)
        throw new SessionSyncStoreError(operation, new Error(`the lock is held for ${sessionId}`), id)
    }
    return {
      readForSync: (id) => store.readForSync(id),
      apply: async (request) => {
        own(request.sessionId, 'apply')
        // No await between this check and the version bump, so a save cannot slip in unnoticed.
        if (editorSeen()) throw new EditorOpenedError()
        if (request.change.kind !== 'keep') writes.push(editors.beginSyncWrite(sessionId))
        // The record goes first, as in a user deletion; not for a plan the store is about to refuse.
        if (request.change.kind === 'delete' && (await readRevision(sessionId)) === request.expectedRevision)
          await discardSessionRecord(sessionId)
        return store.apply(request)
      },
      markChecked: async (request) => {
        own(request.sessionId, 'mark')
        await store.markChecked(request)
      },
      listChats: () => store.listChats(),
      listRecovery: () => store.listRecovery(),
      readRecovery: (id) => store.readRecovery(id),
      deleteRecovery: (id) => store.deleteRecovery(id),
      listJournal: () => store.listJournal(),
      clearJournal: (id, revision) => store.clearJournal(id, revision),
    }
  }

  /** The list entry of a journalled chat. A failure keeps the journal entry for the next repair. */
  private async tryProject(sessionId: string): Promise<Projection | null> {
    try {
      const { sessions, store, readRows, discardSessionRecord } = this.options
      const entry = (await store.listJournal()).find((item) => item.sessionId === sessionId)
      if (!entry) return null
      const snapshot = await readRows(sessionId)
      if (snapshot) {
        const order = (await sessions.repository.meta.getById(sessionId))
          ? undefined
          : await this.newChatOrder(snapshot)
        await sessions.writes.projectExternalWrite(sessionId, order)
        return { entry, deleted: false }
      }
      // Only the store's deletion marker is a deletion. `listChats` reports it even with a corrupt version record.
      const state = (await store.listChats()).find((chat) => chat.sessionId === sessionId)?.rowState
      if (state !== 'deleted') {
        // Damage: the list entry and the journal entry stay, for recovery and a later repair.
        if (state === 'missing') await this.warn('Synced chat lost its rows', sessionId, new Error('rows missing'))
        return null
      }
      await sessions.repository.projectSessionMetadata(sessionId, async () => {
        await discardSessionRecord(sessionId)
        await sessions.repository.meta.delete(sessionId)
      })
      return { entry, deleted: true }
    } catch (error) {
      await this.warn('Synced chat was written but its list entry was not', sessionId, error)
      return null
    }
  }

  /** A conflict copy goes right below its original; any other new chat by its last activity. */
  private async newChatOrder(snapshot: SessionRowSnapshot): Promise<SessionExternalOrder> {
    const times = snapshot.rows.messages.flatMap((row) => row.message.timestamp ?? [])
    const fallback = snapshot.rows.threads.find((thread) => thread.threadId === snapshot.record.activeThreadId)
    const newest = times.length ? times.reduce((a, b) => Math.max(a, b)) : (fallback?.createdAt ?? Date.now())
    const createdAt = times.length ? times.reduce((a, b) => Math.min(a, b)) : newest
    const parentId = parentChatId(snapshot.record.id)
    const { meta } = this.options.sessions.repository
    const parent = parentId === null ? null : await meta.getById(parentId)
    if (!parent) return { sortOrder: newest, createdAt }
    const below = (await meta.getAllIncludingHidden())
      .map((record) => record.sortOrder)
      .filter((sortOrder) => sortOrder < parent.sortOrder)
    const sortOrder = below.length ? (parent.sortOrder + Math.max(...below)) / 2 : parent.sortOrder - 2000
    return { sortOrder, createdAt }
  }

  /** Cleanup, caches and screens, then the journal. Outside the coordinator, so listeners may write. */
  private async finish({ entry, deleted }: Projection): Promise<void> {
    const { sessions, store } = this.options
    const { sessionId } = entry
    try {
      if (deleted) {
        const ids = [sessionId]
        await sessions.events.publish({ type: 'session-will-delete', ids, operation: 'sync deletion' })
        await sessions.events.publish({ type: 'session-deleted', ids, bySync: true })
      } else {
        await sessions.events.publish({ type: 'session-synced', sessionId })
      }
      await sessions.refreshSessionLists()
      await store.clearJournal(sessionId, entry.revision)
    } catch (error) {
      await this.warn('Synced chat was written but screens were not refreshed', sessionId, error)
    }
  }

  private async warn(message: string, sessionId: string, error: unknown): Promise<void> {
    try {
      await this.options.logger?.log('warn', message, { sessionId, error: describeError(error) })
    } catch {
      // Diagnostics must not change the outcome.
    }
  }
}
