/**
 * Desktop/web `SessionSyncStorePort`, over the same database as the row store. Every mutation is one
 * `readwrite` transaction; a replacement is the row store's staged publish with the sync writes inside it.
 */
import {
  SessionRowConflictError,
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
  type SessionSyncStoreOperation,
  type SessionSyncStorePort,
} from '@chatbox/core/ports'
import { isVersioned, parseStoredVersionRecord, type StoredVersionRecord } from '@chatbox/core/sync/version-record'
import { v4 as uuid } from 'uuid'
import { hasIndexedDBSessionRows, removeIndexedDBSessionRows } from './session-row-idb-delete'
import { treeLinksCache } from './session-row-idb-links'
import {
  isRevisionHeadRow,
  REVISION_HEAD_THREAD_ID,
  type RevisionHeadRow,
  ROW_STORES,
  SESSION_INDEX,
  SESSION_ROW_MESSAGE_STORE,
  SESSION_ROW_THREAD_STORE,
  SYNC_HISTORY_STORE,
  SYNC_JOURNAL_STORE,
  SYNC_MERGED_STORE,
  SYNC_RECORD_STORE,
  SYNC_RECOVERY_CONTENT_STORE,
  SYNC_RECOVERY_STORE,
  SYNC_STORES,
  storedRevision,
  THREAD_HEAD_INDEX,
} from './session-row-idb-records'
import { readIndexedDBSnapshot } from './session-row-idb-snapshot'
import {
  parseSyncRecord,
  putRecoveryCopy,
  readSyncRecord,
  requestStoredSyncRecord,
  type StoredSyncRecord,
  writeSyncRecord,
} from './session-row-idb-sync-records'
import { requestValue, stageIndexedDBRows, transaction } from './session-row-idb-transfer'

type OpenDatabase = (operation: SessionSyncStoreOperation, sessionId?: string) => Promise<IDBDatabase>

const APPLY_STORES = [...ROW_STORES, ...SYNC_STORES]
const RECORD_STORES = [SYNC_RECORD_STORE, SYNC_HISTORY_STORE, SYNC_MERGED_STORE]

const readHead = (tx: IDBTransaction, sessionId: string) =>
  requestValue<RevisionHeadRow | undefined>(
    tx.objectStore(SESSION_ROW_THREAD_STORE).get([sessionId, REVISION_HEAD_THREAD_ID])
  )

async function assertRevision(tx: IDBTransaction, sessionId: string, expected: number | null) {
  if (storedRevision(await readHead(tx, sessionId)) !== expected)
    throw new SessionSyncConflictError(sessionId, 'revision')
}

/**
 * Everything `apply` does around the change of the rows. The caller has checked the revision in this
 * transaction; `writeRows` performs the change and is the only part that differs between the kinds.
 */
async function writeApplied(
  tx: IDBTransaction,
  request: SessionSyncApply,
  record: StoredVersionRecord,
  writeRows: () => Promise<void>
): Promise<SessionSyncApplied> {
  const { sessionId, expectedRevision, expectedRecordToken, contentHash, saveRecovery } = request
  const kind = request.change.kind
  const stored = await requestStoredSyncRecord(tx, sessionId)
  if ((stored?.token ?? null) !== expectedRecordToken) throw new SessionSyncConflictError(sessionId, 'record')

  let recoveryId: string | null = null
  if (saveRecovery) {
    // Before `writeRows`: these are the rows it replaces.
    const snapshot = await readIndexedDBSnapshot(tx, sessionId)
    if (!snapshot) throw new Error('there is no chat to keep a recovery copy of')
    recoveryId = putRecoveryCopy(
      tx,
      { session: snapshot.record, rows: snapshot.rows },
      saveRecovery.reason,
      saveRecovery.savedAt
    )
  }
  await writeRows()

  const revision = kind === 'keep' ? expectedRevision : (expectedRevision ?? 0) + 1
  const recordToken = uuid()
  const described = isVersioned(record) && record.hash === contentHash
  await writeSyncRecord(tx, sessionId, record, recordToken, described ? revision : null)
  if (kind !== 'keep') tx.objectStore(SYNC_JOURNAL_STORE).put({ sessionId, revision })
  return { revision, recordToken, recoveryId }
}

export class IndexedDBSessionSyncStore implements SessionSyncStorePort {
  constructor(private readonly open: OpenDatabase) {}

  /** Runs one transaction; errors of the port pass, everything else is wrapped. */
  private async run<Value>(
    operation: SessionSyncStoreOperation,
    sessionId: string | undefined,
    mode: IDBTransactionMode,
    stores: string[],
    work: (tx: IDBTransaction) => Promise<Value>
  ): Promise<Value> {
    const db = await this.open(operation, sessionId)
    try {
      return await transaction(db, mode, work, stores)
    } catch (error) {
      if (error instanceof SessionSyncConflictError || error instanceof SessionSyncCorruptRecordError) throw error
      throw new SessionSyncStoreError(operation, error, sessionId)
    }
  }

  readForSync(sessionId: string): Promise<SessionSyncRead> {
    return this.run('read', sessionId, 'readonly', [...ROW_STORES, ...RECORD_STORES], async (tx) => {
      const stored = await readSyncRecord(tx, sessionId)
      let record: StoredVersionRecord | null = null
      if (stored) {
        if (!stored.parsed.ok) throw new SessionSyncCorruptRecordError(sessionId, stored.parsed.reason, stored.token)
        record = stored.parsed.record
      }
      const head = await readHead(tx, sessionId)
      const common = { sessionId, revision: storedRevision(head), record, recordToken: stored?.token ?? null }
      const snapshot = await readIndexedDBSnapshot(tx, sessionId)
      if (snapshot) return { ...common, state: 'present', snapshot }
      // Only a marker without commit metadata is a deletion; a commit whose rows are gone is damage.
      return { ...common, state: head && !head.sessionRecord ? 'deleted' : 'missing', snapshot: null }
    })
  }

  async apply(request: SessionSyncApply): Promise<SessionSyncApplied> {
    const { sessionId, expectedRevision, change } = request
    try {
      const parsed = parseStoredVersionRecord(request.record)
      if (!parsed.ok) throw new Error(`invalid version record: ${parsed.reason}`)
      const db = await this.open('apply', sessionId)
      let applied: SessionSyncApplied | undefined
      if (change.kind === 'replace') {
        const { session, rows } = change
        if (session.id !== sessionId || rows.sessionId !== sessionId)
          throw new Error('replacement does not belong to the chat')
        const writer = await stageIndexedDBRows(
          db,
          { record: session, revision: (expectedRevision ?? 0) + 1 },
          expectedRevision,
          {
            stores: SYNC_STORES,
            run: async (tx, publishRows) => {
              applied = await writeApplied(tx, request, parsed.record, publishRows)
            },
          }
        )
        try {
          await Promise.all([
            ...rows.threads.map((thread) => writer.appendThread(thread)),
            ...rows.messages.map((message) => writer.appendMessage(message)),
          ])
          await writer.publish()
        } finally {
          await writer.dispose()
        }
      } else {
        applied = await transaction(
          db,
          'readwrite',
          async (tx) => {
            await assertRevision(tx, sessionId, expectedRevision)
            return writeApplied(tx, request, parsed.record, async () => {
              if (change.kind === 'keep') return
              if (expectedRevision === null || !(await hasIndexedDBSessionRows(tx, sessionId)))
                throw new Error('there is no chat to delete')
              if (expectedRevision === Number.MAX_SAFE_INTEGER) throw new Error('session row revision is exhausted')
              await new Promise<void>((resolve) => removeIndexedDBSessionRows(tx, sessionId, expectedRevision, resolve))
            })
          },
          APPLY_STORES
        )
      }
      if (change.kind !== 'keep') treeLinksCache(db).invalidate(sessionId)
      return applied!
    } catch (error) {
      if (error instanceof SessionSyncConflictError) throw error
      if (error instanceof SessionRowConflictError) throw new SessionSyncConflictError(sessionId, 'revision')
      throw new SessionSyncStoreError('apply', error, sessionId)
    }
  }

  markChecked({ sessionId, expectedRevision, expectedRecordToken }: SessionSyncMark): Promise<void> {
    return this.run('mark', sessionId, 'readwrite', [SESSION_ROW_THREAD_STORE, ...RECORD_STORES], async (tx) => {
      await assertRevision(tx, sessionId, expectedRevision)
      const stored = await requestStoredSyncRecord(tx, sessionId)
      if (stored?.token !== expectedRecordToken) throw new SessionSyncConflictError(sessionId, 'record')
      const read = await readSyncRecord(tx, sessionId)
      if (!read?.parsed.ok || !isVersioned(read.parsed.record)) throw new Error('there is no readable versioned record')
      tx.objectStore(SYNC_RECORD_STORE).put({ ...stored, checkedRevision: expectedRevision })
    })
  }

  /** Four requests whatever the number of chats; message values and id lists are never read. */
  listChats(): Promise<SessionSyncChat[]> {
    const stores = [SESSION_ROW_THREAD_STORE, SESSION_ROW_MESSAGE_STORE, SYNC_RECORD_STORE]
    return this.run('read', undefined, 'readonly', stores, async (tx) => {
      const threads = tx.objectStore(SESSION_ROW_THREAD_STORE)
      const present = new Set<string>()
      const messageSessions = new Promise<void>((resolve, reject) => {
        const request = tx.objectStore(SESSION_ROW_MESSAGE_STORE).index(SESSION_INDEX).openKeyCursor(null, 'nextunique')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) return resolve()
          present.add(cursor.key as string)
          cursor.continue()
        }
      })
      const [heads, threadKeys, records] = await Promise.all([
        requestValue<RevisionHeadRow[]>(
          threads.index(THREAD_HEAD_INDEX).getAll(IDBKeyRange.only(-2)) as IDBRequest<RevisionHeadRow[]>
        ),
        requestValue(threads.getAllKeys()),
        requestValue<StoredSyncRecord[]>(tx.objectStore(SYNC_RECORD_STORE).getAll()),
        messageSessions,
      ])
      for (const [sessionId, threadId] of threadKeys as string[][])
        if (threadId !== REVISION_HEAD_THREAD_ID) present.add(sessionId)
      const headById = new Map(heads.filter(isRevisionHeadRow).map((head) => [head.sessionId, head]))
      const recordById = new Map(records.map((record) => [record.sessionId, record]))
      const ids = new Set([...present, ...headById.keys(), ...recordById.keys()])
      return [...ids].map((sessionId): SessionSyncChat => {
        const head = headById.get(sessionId)
        const common = {
          sessionId,
          revision: storedRevision(head),
          rowState: present.has(sessionId)
            ? ('present' as const)
            : head && !head.sessionRecord
              ? ('deleted' as const)
              : ('missing' as const),
          checkedRevision: null,
        }
        const stored = recordById.get(sessionId)
        if (!stored) return { ...common, recordState: 'none', recordToken: null }
        // Id lists are not read here, so damage confined to them shows up in `readForSync`.
        const parsed = parseSyncRecord(stored.value, [], [])
        const recordToken = stored.token
        if (!parsed.ok) return { ...common, recordState: 'corrupt', recordToken, reason: parsed.reason }
        if (!isVersioned(parsed.record)) return { ...common, recordState: 'reset', recordToken }
        const { heads: versionHeads, hash } = parsed.record
        const { checkedRevision } = stored
        return { ...common, checkedRevision, recordState: 'versioned', recordToken, heads: versionHeads, hash }
      })
    })
  }

  listRecovery(): Promise<SessionSyncRecoverySummary[]> {
    return this.run('recovery', undefined, 'readonly', [SYNC_RECOVERY_STORE], async (tx) => {
      const summaries = await requestValue<SessionSyncRecoverySummary[]>(tx.objectStore(SYNC_RECOVERY_STORE).getAll())
      return summaries.sort((a, b) => b.savedAt - a.savedAt)
    })
  }

  readRecovery(id: string): Promise<SessionSyncRecovery | null> {
    const stores = [SYNC_RECOVERY_STORE, SYNC_RECOVERY_CONTENT_STORE]
    return this.run('recovery', undefined, 'readonly', stores, async (tx) => {
      const [summary, content] = await Promise.all([
        requestValue<SessionSyncRecoverySummary | undefined>(tx.objectStore(SYNC_RECOVERY_STORE).get([id])),
        requestValue<Pick<SessionSyncRecovery, 'session' | 'rows'> | undefined>(
          tx.objectStore(SYNC_RECOVERY_CONTENT_STORE).get([id])
        ),
      ])
      return summary && content ? { ...summary, session: content.session, rows: content.rows } : null
    })
  }

  deleteRecovery(id: string): Promise<void> {
    const stores = [SYNC_RECOVERY_STORE, SYNC_RECOVERY_CONTENT_STORE]
    return this.run('recovery', undefined, 'readwrite', stores, async (tx) => {
      for (const store of stores) tx.objectStore(store).delete([id])
    })
  }

  listJournal(): Promise<SessionSyncJournalEntry[]> {
    return this.run('journal', undefined, 'readonly', [SYNC_JOURNAL_STORE], (tx) =>
      requestValue<SessionSyncJournalEntry[]>(tx.objectStore(SYNC_JOURNAL_STORE).getAll())
    )
  }

  clearJournal(sessionId: string, revision: number): Promise<boolean> {
    return this.run('journal', sessionId, 'readwrite', [SYNC_JOURNAL_STORE], async (tx) => {
      const journal = tx.objectStore(SYNC_JOURNAL_STORE)
      const entry = await requestValue<SessionSyncJournalEntry | undefined>(journal.get([sessionId]))
      if (entry?.revision !== revision) return false
      journal.delete([sessionId])
      return true
    })
  }
}
