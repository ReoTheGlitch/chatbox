import type { SessionRowCommit } from '@chatbox/core/ports'
import type { MessageRowMetadata, SessionRecordV2, ThreadRow } from '@chatbox/core/session/session-tree'
import { SESSION_RESOURCE_STATE_STORE, SESSION_RESOURCE_STORE } from './session-row-idb-resources'

export const SESSION_ROW_DB_NAME = 'chatbox-messages'
export const SESSION_ROW_THREAD_STORE = 'threads'
export const SESSION_ROW_MESSAGE_STORE = 'messages'
export const SESSION_ROW_TOKEN_CACHE_STORE = 'tokenCache'
export const ROW_TRANSFER_STAGE = 'rowTransferStage'

export const SESSION_INDEX = 'bySession'
export const THREAD_ORDER_INDEX = 'byThreadOrder'
export const STATUS_INDEX = 'byStatus'
/** Finds every revision head (`threadOrder` -2) without reading the thread rows. */
export const THREAD_HEAD_INDEX = 'byOrder'
/**
 * LAN sync data. Never part of `ROW_STORES`: row writes, deletes and cleanup loops must not touch it.
 */
export const SYNC_RECORD_STORE = 'syncRecords'
export const SYNC_HISTORY_STORE = 'syncHistory'
export const SYNC_MERGED_STORE = 'syncMerged'
export const SYNC_RECOVERY_STORE = 'syncRecovery'
export const SYNC_RECOVERY_CONTENT_STORE = 'syncRecoveryContent'
export const SYNC_JOURNAL_STORE = 'syncJournal'
export const SYNC_STORES = [
  SYNC_RECORD_STORE,
  SYNC_HISTORY_STORE,
  SYNC_MERGED_STORE,
  SYNC_RECOVERY_STORE,
  SYNC_RECOVERY_CONTENT_STORE,
  SYNC_JOURNAL_STORE,
]
export const ROW_STORES = [
  SESSION_ROW_THREAD_STORE,
  SESSION_ROW_MESSAGE_STORE,
  SESSION_ROW_TOKEN_CACHE_STORE,
  'messageTree',
  SESSION_RESOURCE_STORE,
  SESSION_RESOURCE_STATE_STORE,
]
export const REVISION_HEAD_THREAD_ID = '__chatbox_internal_revision_head__'

export interface RevisionHeadRow {
  sessionId: string
  threadId: typeof REVISION_HEAD_THREAD_ID
  threadOrder: -2
  commitRevision: number
  sessionRecord?: SessionRecordV2
}

export function isRevisionHeadRow(row: ThreadRow | RevisionHeadRow): row is RevisionHeadRow {
  return row.threadOrder === -2 && row.threadId === REVISION_HEAD_THREAD_ID
}

export function storedRevision(row: ThreadRow | RevisionHeadRow | undefined): number | null {
  return row && isRevisionHeadRow(row) ? row.commitRevision : null
}

export function revisionHead(sessionId: string, commit: SessionRowCommit): RevisionHeadRow {
  return {
    sessionId,
    threadId: REVISION_HEAD_THREAD_ID,
    threadOrder: -2,
    commitRevision: commit.revision,
    sessionRecord: commit.record,
  }
}

export function revisionTombstone(sessionId: string, revision: number): RevisionHeadRow {
  return { sessionId, threadId: REVISION_HEAD_THREAD_ID, threadOrder: -2, commitRevision: revision }
}

export function readStoredCommit(
  sessionId: string,
  threads: ThreadRow[],
  head: RevisionHeadRow | undefined
): SessionRowCommit {
  const activeRows = threads.filter((thread) => thread.threadOrder === -1)
  if (activeRows.length !== 1) {
    throw new Error(`session ${sessionId} must have exactly one active thread row`)
  }
  const active = activeRows[0]
  const record = head?.sessionRecord
  const revision = head?.commitRevision
  if (!record || revision === undefined) {
    throw new Error(`session ${sessionId} rows have no commit metadata`)
  }
  if (!Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error(`session ${sessionId} has an invalid commit revision`)
  }
  if (record.id !== sessionId || record.activeThreadId !== active.threadId) {
    throw new Error(`session ${sessionId} commit metadata does not match its active thread`)
  }
  return { record, revision }
}

/** Physical index fields are not part of a logical message row. */
export function messageMetadata(
  value: MessageRowMetadata & { tokenPayloadId?: string; payloadBytes?: number }
): MessageRowMetadata {
  const { tokenPayloadId: _tokenPayloadId, selected: _selected, payloadBytes: _bytes, ...metadata } = value
  return metadata
}
