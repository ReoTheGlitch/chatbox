/**
 * Sync data inside a caller's IndexedDB transaction: version records, recovery copies and the
 * backup-import effect. Everything here issues only IndexedDB requests, so the transaction stays open.
 */
import type { SessionSyncRecovery } from '@chatbox/core/ports'
import type { MessageRow, SessionRecordV2, ThreadRow } from '@chatbox/core/session/session-tree'
import { parentChatId, planImport } from '@chatbox/core/sync/clash-plan'
import {
  type ChatState,
  type ParseResult,
  parseStoredVersionRecord,
  type StoredVersionRecord,
  type WriteReason,
} from '@chatbox/core/sync/version-record'
import { v4 as uuid } from 'uuid'
import {
  isRevisionHeadRow,
  messageMetadata,
  type RevisionHeadRow,
  SESSION_INDEX,
  SESSION_ROW_MESSAGE_STORE,
  SESSION_ROW_THREAD_STORE,
  SYNC_HISTORY_STORE,
  SYNC_MERGED_STORE,
  SYNC_RECORD_STORE,
  SYNC_RECOVERY_CONTENT_STORE,
  SYNC_RECOVERY_STORE,
} from './session-row-idb-records'
import { readIndexedDBSnapshot } from './session-row-idb-snapshot'
import { requestValue } from './session-row-idb-transfer'

/** The head of a version record. `history` and `merged` are one row per version id, in their own stores. */
export interface StoredSyncRecord {
  sessionId: string
  token: string
  checkedRevision: number | null
  /** The record without its id lists. Unvalidated on purpose: reads validate it. */
  value: unknown
}

export interface ReadSyncRecord {
  token: string
  checkedRevision: number | null
  parsed: ParseResult<StoredVersionRecord>
}

const sessionRange = (sessionId: string) => IDBKeyRange.bound([sessionId], [sessionId, []])

export const requestStoredSyncRecord = (tx: IDBTransaction, sessionId: string) =>
  requestValue<StoredSyncRecord | undefined>(tx.objectStore(SYNC_RECORD_STORE).get([sessionId]))

/** Validates a head with the given id lists; a reset record has none. */
export function parseSyncRecord(value: unknown, history: unknown[], merged: unknown[]) {
  const listed = typeof value === 'object' && value !== null && !('reset' in value)
  return parseStoredVersionRecord(listed ? { ...value, history, merged } : value)
}

async function readIds(tx: IDBTransaction, storeName: string, sessionId: string): Promise<unknown[]> {
  const keys = await requestValue(tx.objectStore(storeName).getAllKeys(sessionRange(sessionId)))
  return (keys as unknown[][]).map((key) => key[1])
}

export async function readSyncRecord(tx: IDBTransaction, sessionId: string): Promise<ReadSyncRecord | null> {
  const stored = await requestStoredSyncRecord(tx, sessionId)
  if (!stored) return null
  const [history, merged] = await Promise.all([
    readIds(tx, SYNC_HISTORY_STORE, sessionId),
    readIds(tx, SYNC_MERGED_STORE, sessionId),
  ])
  const { token, checkedRevision, value } = stored
  return { token, checkedRevision, parsed: parseSyncRecord(value, history, merged) }
}

/** Writes only the difference between the stored ids and `ids`. */
async function writeIds(tx: IDBTransaction, storeName: string, sessionId: string, ids: readonly string[]) {
  const store = tx.objectStore(storeName)
  const keys = (await requestValue(store.getAllKeys(sessionRange(sessionId)))) as string[][]
  const added = new Set(ids)
  for (const key of keys) if (!added.delete(key[1])) store.delete(key)
  for (const versionId of added) store.add({ sessionId, versionId })
}

export async function writeSyncRecord(
  tx: IDBTransaction,
  sessionId: string,
  record: StoredVersionRecord,
  token: string,
  checkedRevision: number | null
): Promise<void> {
  const { history, merged, value } =
    'reset' in record
      ? { history: [], merged: [], value: record }
      : {
          history: record.history,
          merged: record.merged,
          value: { format: record.format, heads: record.heads, hash: record.hash },
        }
  await writeIds(tx, SYNC_HISTORY_STORE, sessionId, history)
  await writeIds(tx, SYNC_MERGED_STORE, sessionId, merged)
  tx.objectStore(SYNC_RECORD_STORE).put({ sessionId, token, checkedRevision, value } satisfies StoredSyncRecord)
}

/** The summary and the whole chat are separate, so listing loads no chat. */
export function putRecoveryCopy(
  tx: IDBTransaction,
  chat: Pick<SessionSyncRecovery, 'session' | 'rows'>,
  reason: WriteReason,
  savedAt: number
): string {
  const id = uuid()
  const { session, rows } = chat
  tx.objectStore(SYNC_RECOVERY_STORE).put({ id, sessionId: rows.sessionId, name: session.name, reason, savedAt })
  tx.objectStore(SYNC_RECOVERY_CONTENT_STORE).put({ id, session, rows })
  return id
}

/**
 * The rows an import is about to replace, or null if there are none. Damaged rows must not stop a backup
 * import (it is how they get repaired), so what cannot be read as a whole chat is kept as stored.
 */
async function readReplacedChat(tx: IDBTransaction, incoming: SessionRecordV2) {
  const sessionId = incoming.id
  try {
    const snapshot = await readIndexedDBSnapshot(tx, sessionId)
    return snapshot && { session: snapshot.record, rows: snapshot.rows }
  } catch {
    const [threads, messages] = await Promise.all([
      requestValue<Array<ThreadRow | RevisionHeadRow>>(
        tx.objectStore(SESSION_ROW_THREAD_STORE).index(SESSION_INDEX).getAll(sessionId)
      ),
      requestValue<MessageRow[]>(tx.objectStore(SESSION_ROW_MESSAGE_STORE).index(SESSION_INDEX).getAll(sessionId)),
    ])
    const head = threads.find(isRevisionHeadRow)
    return {
      session: head?.sessionRecord ?? incoming,
      rows: {
        sessionId,
        threads: threads.filter((row): row is ThreadRow => !isRevisionHeadRow(row)),
        messages: messages.map((row) => ({ ...messageMetadata(row), message: row.message })),
      },
    }
  }
}

/**
 * What a backup import does to sync data, as `planImport` says and the port documents. Must run inside the
 * import's publish transaction, before it deletes the old rows. A corrupt record counts as none.
 */
export async function applyIndexedDBImportSync(tx: IDBTransaction, incoming: SessionRecordV2): Promise<void> {
  const sessionId = incoming.id
  const parentId = parentChatId(sessionId)
  const replaced = await readReplacedChat(tx, incoming)
  const chatState = async (chatId: string, hasContent: boolean) => {
    const stored = await readSyncRecord(tx, chatId)
    // `planImport` only asks whether there is content, not which.
    const state: ChatState = {
      chatId,
      hash: hasContent ? '' : null,
      record: stored?.parsed.ok ? stored.parsed.record : null,
    }
    return { state, checkedRevision: stored?.checkedRevision ?? null }
  }
  const chat = await chatState(sessionId, replaced !== null)
  const parent = parentId === null ? null : await chatState(parentId, false)
  for (const write of planImport({ chat: chat.state, parent: parent?.state ?? null })) {
    if (write.reason === 'import-reset' && write.saveRecovery && replaced)
      putRecoveryCopy(tx, replaced, write.reason, Date.now())
    // The parent keeps its rows and hash, so what was checked stays checked.
    const checked = write.reason === 'import-parent' ? (parent?.checkedRevision ?? null) : null
    await writeSyncRecord(tx, write.chatId, write.record, uuid(), checked)
  }
}
