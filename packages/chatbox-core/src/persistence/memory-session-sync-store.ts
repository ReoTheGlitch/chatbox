import { v4 as uuid } from 'uuid'
import type { SessionRows } from '../ports/session-row-store'
import {
  type SessionSyncApplied,
  type SessionSyncApply,
  type SessionSyncChat,
  SessionSyncConflictError,
  SessionSyncCorruptRecordError,
  type SessionSyncJournalEntry,
  type SessionSyncMark,
  type SessionSyncRead,
  type SessionSyncRecovery,
  type SessionSyncRecoverySummary,
  SessionSyncStoreError,
  type SessionSyncStorePort,
} from '../ports/session-sync-store'
import { deriveMessageFacts } from '../session/message-facts'
import type { SessionRecordV2 } from '../session/session-tree/types'
import { parentChatId, planImport } from '../sync/clash-plan'
import { type ChatState, isVersioned, parseStoredVersionRecord, type StoredVersionRecord } from '../sync/version-record'
import { cloneValue } from '../utils/clone-value'
import type { InMemorySessionRowStore } from './memory-session-row-store'

/** What a real storage would keep on disk. Hand the same object to a new store to reopen it. */
export interface InMemorySessionSyncData {
  /** `value` is unvalidated on purpose: reads validate it. */
  records: Map<string, { token: string; value: unknown; checkedRevision: number | null }>
  recovery: Map<string, SessionSyncRecovery>
  journal: Map<string, number>
}

export const createInMemorySessionSyncData = (): InMemorySessionSyncData => ({
  records: new Map(),
  recovery: new Map(),
  journal: new Map(),
})

const clone = <Value>(value: Value): Value => cloneValue(value) as Value

export class InMemorySessionSyncStore implements SessionSyncStorePort {
  /** Test hook: runs after all writes of an `apply` or import, before they count. A throw undoes them. */
  beforeCommit: (() => void) | null = null

  constructor(
    private readonly rows: InMemorySessionRowStore,
    readonly data: InMemorySessionSyncData = createInMemorySessionSyncData()
  ) {}

  readForSync(sessionId: string): Promise<SessionSyncRead> {
    try {
      return Promise.resolve(
        this.rows.transact(sessionId, (tx): SessionSyncRead => {
          const stored = this.data.records.get(sessionId)
          let record: StoredVersionRecord | null = null
          if (stored) {
            const parsed = parseStoredVersionRecord(stored.value)
            if (!parsed.ok) throw new SessionSyncCorruptRecordError(sessionId, parsed.reason, stored.token)
            record = parsed.record
          }
          const common = { sessionId, revision: tx.revision(), record, recordToken: stored?.token ?? null }
          const snapshot = tx.snapshot()
          if (snapshot) return { ...common, state: 'present', snapshot }
          return { ...common, state: tx.deleted() ? 'deleted' : 'missing', snapshot: null }
        })
      )
    } catch (error) {
      return Promise.reject(error)
    }
  }

  apply(request: SessionSyncApply): Promise<SessionSyncApplied> {
    const { sessionId, change, saveRecovery } = request
    try {
      const parsed = parseStoredVersionRecord(request.record)
      if (!parsed.ok) throw new Error(`invalid version record: ${parsed.reason}`)
      return Promise.resolve(
        this.atomically(sessionId, () =>
          this.rows.transact(sessionId, (tx) => {
            const revision = tx.revision()
            if (revision !== request.expectedRevision) throw new SessionSyncConflictError(sessionId, 'revision')
            if ((this.data.records.get(sessionId)?.token ?? null) !== request.expectedRecordToken)
              throw new SessionSyncConflictError(sessionId, 'record')

            const recoveryId = saveRecovery ? this.keepRecovery(sessionId, tx.snapshot(), saveRecovery) : null
            if (change.kind === 'replace') {
              this.assertReplacement(sessionId, change.session, change.rows)
              tx.replace({
                record: change.session,
                revision: (revision ?? 0) + 1,
                rows: {
                  ...change.rows,
                  messages: change.rows.messages.map((row) => ({ ...row, facts: deriveMessageFacts(row.message) })),
                },
              })
            } else if (change.kind === 'delete') {
              if (!tx.snapshot()) throw new Error('there is no chat to delete')
              tx.delete()
            }
            const recordToken = uuid()
            const next = tx.revision()
            const described = isVersioned(parsed.record) && parsed.record.hash === request.contentHash
            this.data.records.set(sessionId, {
              token: recordToken,
              value: clone(parsed.record),
              checkedRevision: described ? next : null,
            })
            if (change.kind !== 'keep') this.data.journal.set(sessionId, next!)
            this.beforeCommit?.()
            return { revision: next, recordToken, recoveryId }
          })
        )
      )
    } catch (error) {
      return Promise.reject(
        error instanceof SessionSyncConflictError ? error : new SessionSyncStoreError('apply', error, sessionId)
      )
    }
  }

  /**
   * Not part of the port: stands for the publish transaction of a storage's backup import
   * (`stageImportRows`), with the effect on sync data described in the port.
   */
  importChat(session: SessionRecordV2, rows: SessionRows): Promise<void> {
    const sessionId = session.id
    const parentId = parentChatId(sessionId)
    try {
      this.atomically(sessionId, () => {
        const chat = this.chatState(sessionId)
        const parent = parentId === null ? null : this.chatState(parentId)
        this.atomically(parentId ?? sessionId, () =>
          this.rows.transact(sessionId, (tx) => {
            for (const write of planImport({ chat, parent })) {
              if (write.reason === 'import-reset') {
                if (write.saveRecovery) {
                  this.keepRecovery(sessionId, tx.snapshot(), { reason: write.reason, savedAt: Date.now() })
                }
                tx.replace({ record: session, rows, revision: (tx.revision() ?? 0) + 1 })
              }
              // The parent keeps its rows and hash, so what was checked stays checked.
              const checked = write.reason === 'import-parent' ? this.data.records.get(write.chatId) : undefined
              this.data.records.set(write.chatId, {
                token: uuid(),
                value: clone(write.record),
                checkedRevision: checked?.checkedRevision ?? null,
              })
            }
            this.beforeCommit?.()
          })
        )
      })
      return Promise.resolve()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  markChecked({ sessionId, expectedRevision, expectedRecordToken }: SessionSyncMark): Promise<void> {
    try {
      this.rows.transact(sessionId, (tx) => {
        if (tx.revision() !== expectedRevision) throw new SessionSyncConflictError(sessionId, 'revision')
        const stored = this.data.records.get(sessionId)
        if (stored?.token !== expectedRecordToken) throw new SessionSyncConflictError(sessionId, 'record')
        const parsed = parseStoredVersionRecord(stored.value)
        if (!parsed.ok || !isVersioned(parsed.record)) throw new Error('there is no readable versioned record')
        this.data.records.set(sessionId, { ...stored, checkedRevision: expectedRevision })
      })
      return Promise.resolve()
    } catch (error) {
      return Promise.reject(
        error instanceof SessionSyncConflictError ? error : new SessionSyncStoreError('mark', error, sessionId)
      )
    }
  }

  listChats(): Promise<SessionSyncChat[]> {
    const rows = new Map(this.rows.listRowStates().map((entry) => [entry.sessionId, entry]))
    const ids = new Set([...rows.keys(), ...this.data.records.keys()])
    return Promise.resolve(
      [...ids].map((sessionId): SessionSyncChat => {
        const common = {
          sessionId,
          revision: rows.get(sessionId)?.revision ?? null,
          rowState: rows.get(sessionId)?.rowState ?? ('missing' as const),
          checkedRevision: null,
        }
        const stored = this.data.records.get(sessionId)
        if (!stored) return { ...common, recordState: 'none', recordToken: null }
        const parsed = parseStoredVersionRecord(stored.value)
        const recordToken = stored.token
        if (!parsed.ok) return { ...common, recordState: 'corrupt', recordToken, reason: parsed.reason }
        if (!isVersioned(parsed.record)) return { ...common, recordState: 'reset', recordToken }
        const { heads, hash } = parsed.record
        const { checkedRevision } = stored
        return { ...common, checkedRevision, recordState: 'versioned', recordToken, heads: [...heads], hash }
      })
    )
  }

  listRecovery(): Promise<SessionSyncRecoverySummary[]> {
    return Promise.resolve(
      [...this.data.recovery.values()]
        .map(({ session: _session, rows: _rows, ...summary }) => ({ ...summary }))
        .sort((a, b) => b.savedAt - a.savedAt)
    )
  }

  readRecovery(id: string): Promise<SessionSyncRecovery | null> {
    const entry = this.data.recovery.get(id)
    return Promise.resolve(entry ? clone(entry) : null)
  }

  deleteRecovery(id: string): Promise<void> {
    this.data.recovery.delete(id)
    return Promise.resolve()
  }

  listJournal(): Promise<SessionSyncJournalEntry[]> {
    return Promise.resolve([...this.data.journal].map(([sessionId, revision]) => ({ sessionId, revision })))
  }

  clearJournal(sessionId: string, revision: number): Promise<boolean> {
    const matches = this.data.journal.get(sessionId) === revision
    if (matches) this.data.journal.delete(sessionId)
    return Promise.resolve(matches)
  }

  /** The content hash is not needed here; `planImport` only asks whether there is content. */
  private chatState(chatId: string): ChatState {
    const parsed = parseStoredVersionRecord(this.data.records.get(chatId)?.value)
    const present = this.rows.transact(chatId, (tx) => tx.snapshot() !== null)
    return { chatId, hash: present ? '' : null, record: parsed.ok ? parsed.record : null }
  }

  /** Restores one chat's sync data if `work` throws. */
  private atomically<Value>(sessionId: string, work: () => Value): Value {
    const { records, recovery, journal } = this.data
    const record = records.get(sessionId)
    const revision = journal.get(sessionId)
    const recoveryIds = new Set(recovery.keys())
    try {
      return work()
    } catch (error) {
      if (record) records.set(sessionId, record)
      else records.delete(sessionId)
      if (revision !== undefined) journal.set(sessionId, revision)
      else journal.delete(sessionId)
      for (const id of recovery.keys()) if (!recoveryIds.has(id)) recovery.delete(id)
      throw error
    }
  }

  private keepRecovery(
    sessionId: string,
    snapshot: { record: SessionRecordV2; rows: SessionRows } | null,
    { reason, savedAt }: { reason: SessionSyncRecovery['reason']; savedAt: number }
  ): string {
    if (!snapshot) throw new Error('there is no chat to keep a recovery copy of')
    const id = uuid()
    this.data.recovery.set(id, {
      id,
      sessionId,
      name: snapshot.record.name,
      reason,
      savedAt,
      session: snapshot.record,
      rows: snapshot.rows,
    })
    return id
  }

  /** What `writeRows` would silently merge or accept, but a staged publication rejects. */
  private assertReplacement(sessionId: string, session: SessionRecordV2, rows: SessionRows): void {
    if (session.id !== sessionId || rows.sessionId !== sessionId || session.rowFormatVersion !== 3)
      throw new Error('replacement does not belong to the chat')
    if (
      new Set(rows.threads.map((row) => row.threadId)).size !== rows.threads.length ||
      new Set(rows.messages.map((row) => row.messageId)).size !== rows.messages.length
    )
      throw new Error('replacement has duplicate rows')
  }
}
