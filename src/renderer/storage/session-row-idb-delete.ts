import { deleteStoredMessage } from './session-row-idb-messages'
import {
  REVISION_HEAD_THREAD_ID,
  revisionTombstone,
  SESSION_INDEX,
  SESSION_ROW_MESSAGE_STORE,
  SESSION_ROW_THREAD_STORE,
  SESSION_ROW_TOKEN_CACHE_STORE,
} from './session-row-idb-records'
import { deleteIndexedDBResources } from './session-row-idb-resources'
import { MESSAGE_TREE } from './session-row-idb-tree'

export function clearSessionRows(store: IDBObjectStore, sessionId: string, onDone: () => void): void {
  const request = store.index(SESSION_INDEX).openKeyCursor(IDBKeyRange.only(sessionId))
  request.onsuccess = () => {
    const cursor = request.result
    if (!cursor) {
      onDone()
      return
    }
    if (store.name === SESSION_ROW_MESSAGE_STORE)
      deleteStoredMessage(store.transaction, sessionId, (cursor.primaryKey as string[])[1])
    else store.delete(cursor.primaryKey)
    cursor.continue()
  }
}

/**
 * Removes every row of one session inside the caller's transaction, over `ROW_STORES` only.
 * `revision` is the current one; with it the deletion marker is set at the next revision.
 * The requests are issued from their own callbacks, so they finish before the transaction can commit.
 */
export function removeIndexedDBSessionRows(
  tx: IDBTransaction,
  sessionId: string,
  revision: number | null,
  done: () => void = () => {}
): void {
  const threadStore = tx.objectStore(SESSION_ROW_THREAD_STORE)
  tx.objectStore(MESSAGE_TREE).delete(IDBKeyRange.bound([sessionId], [sessionId, []]))
  tx.objectStore(SESSION_ROW_TOKEN_CACHE_STORE).delete(IDBKeyRange.bound([sessionId], [sessionId, []]))
  // The library belongs to the session and is removed with it.
  deleteIndexedDBResources(tx, sessionId)
  clearSessionRows(threadStore, sessionId, () => {
    if (revision !== null) threadStore.put(revisionTombstone(sessionId, revision + 1))
    clearSessionRows(tx.objectStore(SESSION_ROW_MESSAGE_STORE), sessionId, done)
  })
}

/** Whether any thread or message row exists, as `hasRows` answers it. */
export function hasIndexedDBSessionRows(tx: IDBTransaction, sessionId: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const threads = tx.objectStore(SESSION_ROW_THREAD_STORE).index(SESSION_INDEX).getAllKeys(sessionId)
    const messages = tx.objectStore(SESSION_ROW_MESSAGE_STORE).index(SESSION_INDEX).count(sessionId)
    messages.onsuccess = () =>
      resolve(
        messages.result > 0 ||
          (threads.result as string[][]).some(([, threadId]) => threadId !== REVISION_HEAD_THREAD_ID)
      )
    threads.onerror = messages.onerror = () => reject(threads.error ?? messages.error)
  })
}
