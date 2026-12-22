import { describe, it } from 'vitest'
import {
  createSessionSyncStoreContract,
  type SessionSyncStoreHarness,
} from '../ports/testing/session-sync-store-contract'
import { InMemorySessionRowStore } from './memory-session-row-store'
import {
  createInMemorySessionSyncData,
  type InMemorySessionSyncData,
  InMemorySessionSyncStore,
} from './memory-session-sync-store'

function harness(rows: InMemorySessionRowStore, data: InMemorySessionSyncData): SessionSyncStoreHarness {
  const sync = new InMemorySessionSyncStore(rows, data)
  return {
    sync,
    rows,
    reopen: async () => harness(rows, data),
    failNextPublish: () => {
      sync.beforeCommit = () => {
        sync.beforeCommit = null
        throw new Error('injected publish failure')
      }
    },
    importChat: (session, chatRows) => sync.importChat(session, chatRows),
    corruptRecord: async (sessionId, part) => {
      const stored = data.records.get(sessionId)!
      const value = stored.value as { history: string[] }
      stored.value = part === 'record' ? { format: 99 } : { ...value, history: [...value.history, ...value.history] }
    },
    loseRows: async (sessionId) => {
      const snapshot = (await rows.readSnapshot(sessionId))!
      await rows.applyDiff(
        {
          sessionId,
          threads: { upsert: [], delete: snapshot.rows.threads.map((row) => row.threadId) },
          messages: { upsert: [], delete: snapshot.rows.messages.map((row) => row.messageId) },
        },
        { record: snapshot.record, revision: snapshot.revision + 1 },
        snapshot.revision
      )
    },
  }
}

describe('InMemorySessionSyncStore shared contract', () => {
  const factory = () => harness(new InMemorySessionRowStore(), createInMemorySessionSyncData())
  for (const contractCase of createSessionSyncStoreContract(factory)) {
    it(contractCase.name, contractCase.run)
  }
})
