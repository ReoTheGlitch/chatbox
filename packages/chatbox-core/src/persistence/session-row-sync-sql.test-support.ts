import { v4 as uuid } from 'uuid'
import type { SessionRowStorePort, SessionRows } from '../ports/session-row-store'
import type { SessionSyncStorePort } from '../ports/session-sync-store'
import type { SessionSyncStoreHarness } from '../ports/testing/session-sync-store-contract'
import type { SessionRecordV2 } from '../session/session-tree/types'
import type { NodeSessionRowSqlDatabase } from './node-sqlite.test-support'

export type SyncCapableRowStore = SessionRowStorePort & { readonly sync: SessionSyncStorePort }

/** A statement that always fails, appended after a publication's own writes. */
export const FAILING_STATEMENT = 'INSERT INTO session_row_revision_guard(value) VALUES (1)'

export const publishesSyncRecord = (sql: string) => sql.startsWith('INSERT OR REPLACE INTO session_sync_records(')

export async function importChat(rows: SessionRowStorePort, session: SessionRecordV2, content: SessionRows) {
  const writer = await rows.stageImportRows!(session, uuid())
  try {
    await writer.appendRows([
      ...content.threads.map((thread) => ({ kind: 'thread' as const, thread })),
      ...content.messages.map((message) => ({ kind: 'message' as const, message })),
    ])
    await writer.prepare()
    await writer.publish()
  } finally {
    await writer.dispose()
  }
}

/** Contract harness over one SQLite database; `open` builds a store as after an app restart. */
export function sqlSyncHarness(
  database: NodeSessionRowSqlDatabase,
  open: () => SyncCapableRowStore,
  failNextPublish: () => void
): SessionSyncStoreHarness {
  const rows = open()
  return {
    rows,
    sync: {
      readForSync: (id) => rows.sync.readForSync(id),
      apply: (request) => rows.sync.apply(request),
      markChecked: (request) => rows.sync.markChecked(request),
      listChats: () => rows.sync.listChats(),
      listRecovery: () => rows.sync.listRecovery(),
      readRecovery: (id) => rows.sync.readRecovery(id),
      deleteRecovery: (id) => rows.sync.deleteRecovery(id),
      listJournal: () => rows.sync.listJournal(),
      clearJournal: (id, revision) => rows.sync.clearJournal(id, revision),
    },
    reopen: async () => sqlSyncHarness(database, open, failNextPublish),
    failNextPublish,
    importChat: (session, content) => importChat(rows, session, content),
    corruptRecord: async (sessionId, part) => {
      await rows.initialize()
      await database.executeBatch([
        part === 'record'
          ? {
              sql: 'UPDATE session_sync_records SET record_json=? WHERE session_id=?',
              params: ['{"format":99}', sessionId],
            }
          : {
              // A head that is also history.
              sql: 'INSERT INTO session_sync_ids(session_id,kind,value) SELECT session_id,0,value FROM session_sync_ids WHERE session_id=? AND kind=2',
              params: [sessionId],
            },
      ])
    },
    loseRows: (sessionId) =>
      database.executeBatch([
        { sql: 'DELETE FROM session_threads WHERE session_id=?', params: [sessionId] },
        { sql: 'DELETE FROM session_messages WHERE session_id=?', params: [sessionId] },
        {
          sql: "UPDATE session_row_heads SET revision=revision+1,mutation_id='lost' WHERE session_id=?",
          params: [sessionId],
        },
      ]),
  }
}
