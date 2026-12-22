import { type SessionRowSnapshot, SessionRowStoreError } from '@chatbox/core/ports'
import type { MessageRow, ThreadRow } from '@chatbox/core/session/session-tree'
import { readStoredMessage, type StoredMessageRow } from './session-row-idb-messages'
import {
  isRevisionHeadRow,
  type RevisionHeadRow,
  readStoredCommit,
  SESSION_INDEX,
  SESSION_ROW_MESSAGE_STORE,
  SESSION_ROW_THREAD_STORE,
} from './session-row-idb-records'

/**
 * All rows of one session, read inside the caller's transaction (threads, messages and message tree).
 * The transaction stays usable after this resolves.
 */
export function readIndexedDBSnapshot(tx: IDBTransaction, sessionId: string): Promise<SessionRowSnapshot | null> {
  return new Promise((resolve, reject) => {
    const threadRequest = tx.objectStore(SESSION_ROW_THREAD_STORE).index(SESSION_INDEX).getAll(sessionId)
    const messageRequest = tx.objectStore(SESSION_ROW_MESSAGE_STORE).index(SESSION_INDEX).getAll(sessionId)
    const messages: MessageRow[] = []
    const finish = () => {
      const storedThreads = threadRequest.result as Array<ThreadRow | RevisionHeadRow>
      const head = storedThreads.find(isRevisionHeadRow)
      const threads = storedThreads.filter((row): row is ThreadRow => !isRevisionHeadRow(row))
      if (threads.length === 0 && messages.length === 0) {
        resolve(null)
        return
      }
      try {
        resolve({ rows: { sessionId, threads, messages }, ...readStoredCommit(sessionId, threads, head) })
      } catch (error) {
        reject(new SessionRowStoreError('read-rows', error, sessionId))
      }
    }
    threadRequest.onerror = () => reject(threadRequest.error)
    messageRequest.onerror = () => reject(messageRequest.error)
    messageRequest.onsuccess = () => {
      const stored = messageRequest.result as StoredMessageRow[]
      let remaining = stored.length
      if (remaining === 0) {
        finish()
        return
      }
      for (const [index, row] of stored.entries())
        readStoredMessage(
          tx,
          row,
          (message) => {
            messages[index] = message
            if (--remaining === 0) finish()
          },
          reject
        )
    }
  })
}
