import type { SessionRowSqlBindValue } from '@chatbox/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type NodeSessionRowSqlDatabase,
  openNodeSessionRowDatabase,
} from '../../../../packages/chatbox-core/src/persistence/node-sqlite.test-support'
import {
  FAILING_STATEMENT,
  publishesSyncRecord,
  sqlSyncHarness,
} from '../../../../packages/chatbox-core/src/persistence/session-row-sync-sql.test-support'
import {
  projectRowFixture,
  storageRowFixture,
} from '../../../../packages/chatbox-core/src/ports/testing/session-row-fixtures'
import { createSessionSyncStoreContract } from '../../../../packages/chatbox-core/src/ports/testing/session-sync-store-contract'
import type { VersionRecord } from '../../../../packages/chatbox-core/src/sync/version-record'
import { SQLiteSessionRowStore } from '../SQLiteSessionRowStorage'

const bridge = vi.hoisted(() => ({
  open: vi.fn(),
  execute: vi.fn(),
  query: vi.fn(),
  executeSet: vi.fn(),
}))
vi.mock('@/lib/utils', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() }),
}))
vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {},
  // biome-ignore lint/complexity/useArrowFunction: SQLiteConnection is constructed with new.
  SQLiteConnection: vi.fn(function () {
    return { closeConnection: async () => {}, createConnection: async () => bridge }
  }),
}))

type NativeBatch = Array<{ statement: string; values: SessionRowSqlBindValue[] }>

const databases: NodeSessionRowSqlDatabase[] = []
afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

const encoder = new TextEncoder()
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength

/** The real Capacitor wrapper over Node's SQLite, measuring what crosses the bridge. */
function open() {
  const database = openNodeSessionRowDatabase()
  databases.push(database)
  const faults = { publish: false, afterCommit: false }
  const largest = { batch: 0, request: 0, response: 0 }
  bridge.open.mockResolvedValue(undefined)
  bridge.execute.mockImplementation((sql: string) => database.execute(sql))
  bridge.query.mockImplementation(async (sql: string, params: SessionRowSqlBindValue[] = []) => {
    const values = await database.query(sql, params)
    largest.request = Math.max(largest.request, bytes({ statement: sql, values: params }))
    largest.response = Math.max(largest.response, bytes({ values }))
    return { values }
  })
  bridge.executeSet.mockImplementation(async (batch: NativeBatch) => {
    largest.batch = Math.max(largest.batch, bytes(batch))
    const statements = batch.map((row) => ({ sql: row.statement, params: row.values }))
    const publication = statements.some((row) => publishesSyncRecord(row.sql))
    if (publication && faults.publish) {
      faults.publish = false
      statements.push({ sql: FAILING_STATEMENT, params: [] })
    }
    await database.executeBatch(statements)
    if (publication && faults.afterCommit) {
      faults.afterCommit = false
      throw new Error('bridge lost the reply')
    }
    return { changes: { changes: 1 } }
  })
  return { database, faults, largest, store: () => new SQLiteSessionRowStore() }
}

function chat(id: string, texts: string[]) {
  const snapshot = storageRowFixture(
    projectRowFixture({
      revision: 1,
      record: { id, type: 'chat', name: `name of ${id}`, activeThreadId: 't', storageFormat: 'rows' },
      rows: {
        sessionId: id,
        threads: [
          {
            sessionId: id,
            threadId: 't',
            threadOrder: -1,
            name: 't',
            createdAt: 1,
            rootMessageId: 'm0',
            activeLeafMessageId: `m${texts.length - 1}`,
            compactionPoints: [],
          },
        ],
        messages: texts.map((text, index) => ({
          sessionId: id,
          threadId: 't',
          messageId: `m${index}`,
          parentMessageId: index ? `m${index - 1}` : null,
          activeChildId: index === texts.length - 1 ? null : `m${index + 1}`,
          siblingOrder: index,
          kind: 'message' as const,
          status: 'settled' as const,
          createdAt: index,
          updatedAt: index,
          branchId: null,
          message: { id: `m${index}`, role: 'user' as const, contentParts: [{ type: 'text' as const, text }] },
        })),
      },
    })
  )
  return { session: snapshot.record, rows: snapshot.rows }
}

const texts = (messages: Array<{ message: { contentParts: unknown[] } }>) =>
  messages.map((row) => (row.message.contentParts[0] as { text: string }).text)

describe('SQLiteSessionRowStore sync through the Capacitor bridge: shared contract', () => {
  const factory = () => {
    const { database, faults, store } = open()
    return sqlSyncHarness(database, store, () => {
      faults.publish = true
    })
  }
  for (const contractCase of createSessionSyncStoreContract(factory)) {
    it(contractCase.name, contractCase.run, 30_000)
  }
})

describe('SQLiteSessionRowStore sync through the Capacitor bridge', () => {
  it('keeps every bridge call small for a large chat with a long history', async () => {
    const { largest, store } = open()
    const rows = store()
    const large = [
      'a'.repeat(700 * 1024),
      'é"\\'.repeat(150 * 1024),
      ...Array.from({ length: 400 }, (_, index) => `${index} ${'b'.repeat(1024)}`),
    ]
    const history = Array.from({ length: 25_000 }, (_, index) => `history-${String(index).padStart(100, '0')}`)
    const record: VersionRecord = { format: 1, heads: ['h1'], history, hash: 'one', merged: history.slice(0, 2000) }
    const created = await rows.sync.apply({
      sessionId: 'c',
      expectedRevision: null,
      expectedRecordToken: null,
      change: { kind: 'replace', ...chat('c', large) },
      record,
      contentHash: 'one',
      saveRecovery: null,
    })
    const replaced = await rows.sync.apply({
      sessionId: 'c',
      expectedRevision: 1,
      expectedRecordToken: created.recordToken,
      change: { kind: 'replace', ...chat('c', ['small']) },
      record: { ...record, heads: ['h2'], history: [...history.slice(10_000), 'h1'], hash: 'two' },
      contentHash: 'two',
      saveRecovery: { reason: 'take', savedAt: 1 },
    })
    const read = await rows.sync.readForSync('c')
    expect(read.record && 'history' in read.record && read.record.history.length).toBe(15_001)
    const copy = await rows.sync.readRecovery(replaced.recoveryId!)
    expect(texts(copy!.rows.messages.sort((a, b) => a.siblingOrder - b.siblingOrder))).toEqual(large)
    expect(await rows.sync.listChats()).toHaveLength(1)
    // The wrapper aims at 480 KiB per batch and refuses a statement above 512 KiB.
    expect(largest.batch).toBeLessThanOrEqual(480 * 1024)
    expect(largest.request).toBeLessThanOrEqual(480 * 1024)
    expect(largest.response).toBeLessThanOrEqual(480 * 1024)
  }, 60_000)

  it('does not report a failure for a publication that committed', async () => {
    const { faults, store } = open()
    const rows = store()
    faults.afterCommit = true
    const applied = await rows.sync.apply({
      sessionId: 'c',
      expectedRevision: null,
      expectedRecordToken: null,
      change: { kind: 'replace', ...chat('c', ['text']) },
      record: { format: 1, heads: ['h'], history: [], hash: 'x', merged: [] },
      contentHash: 'x',
      saveRecovery: null,
    })
    expect(faults.afterCommit).toBe(false)
    expect((await rows.sync.readForSync('c')).recordToken).toBe(applied.recordToken)
  })
})
