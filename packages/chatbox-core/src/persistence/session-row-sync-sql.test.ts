import { afterEach, describe, expect, it } from 'vitest'
import { SessionSyncConflictError, SessionSyncStoreError } from '../ports/session-sync-store'
import { projectRowFixture, storageRowFixture } from '../ports/testing/session-row-fixtures'
import { createSessionSyncStoreContract } from '../ports/testing/session-sync-store-contract'
import { COPY_SEPARATOR } from '../sync/clash-plan'
import type { VersionRecord } from '../sync/version-record'
import { type NodeSessionRowSqlDatabase, openNodeSessionRowDatabase } from './node-sqlite.test-support'
import { SqlSessionRowStore } from './session-row-sql'
import type { SessionRowSqlBatchOptions, SessionRowSqlStatement } from './session-row-sql-encoding'
import { SESSION_SYNC_SCHEMA_SQL } from './session-row-sync-sql'
import { FAILING_STATEMENT, importChat, publishesSyncRecord, sqlSyncHarness } from './session-row-sync-sql.test-support'

const databases: NodeSessionRowSqlDatabase[] = []
afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

interface Faults {
  /** Fail the next publication with a last statement that errors. */
  publish: boolean
  /** Throw after the next publication committed, as a broken bridge would. */
  afterCommit: boolean
  /** Fail every batch that deletes staged rows. */
  cleanup: boolean
}

function open() {
  const database = openNodeSessionRowDatabase()
  databases.push(database)
  const faults: Faults = { publish: false, afterCommit: false, cleanup: false }
  const run = database.executeBatch.bind(database)
  database.executeBatch = async (input: Iterable<SessionRowSqlStatement>, options?: SessionRowSqlBatchOptions) => {
    const statements = [...input]
    if (faults.cleanup && statements[0]?.sql.startsWith('DELETE FROM session_row_local_metadata'))
      throw new Error('cleanup unavailable')
    const publication = statements.some((statement) => publishesSyncRecord(statement.sql))
    if (publication && faults.publish) {
      faults.publish = false
      return run([...statements, { sql: FAILING_STATEMENT, params: [] }], options)
    }
    await run(statements, options)
    if (publication && faults.afterCommit) {
      faults.afterCommit = false
      throw new Error('bridge lost the reply')
    }
  }
  const store = () => new SqlSessionRowStore(database)
  const count = async (table: string) =>
    Number((await database.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n)
  return { database, faults, store, count }
}

const record = (head: string, history: string[] = [], hash: string | null = `hash-${head}`): VersionRecord => ({
  format: 1,
  heads: [head],
  history,
  hash,
  merged: [],
})

function chat(id: string, text = 'first') {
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
            rootMessageId: 'm',
            activeLeafMessageId: 'm',
            compactionPoints: [],
          },
        ],
        messages: [
          {
            sessionId: id,
            threadId: 't',
            messageId: 'm',
            parentMessageId: null,
            activeChildId: null,
            siblingOrder: 0,
            kind: 'message',
            status: 'settled',
            createdAt: 1,
            updatedAt: 1,
            branchId: null,
            message: { id: 'm', role: 'user', contentParts: [{ type: 'text', text }] },
          },
        ],
      },
    })
  )
  return { session: snapshot.record, rows: snapshot.rows }
}

async function create(store: SqlSessionRowStore, id: string) {
  return store.sync.apply({
    sessionId: id,
    expectedRevision: null,
    expectedRecordToken: null,
    change: { kind: 'replace', ...chat(id) },
    record: record('v1'),
    contentHash: 'hash-v1',
    saveRecovery: null,
  })
}

const STAGING_TABLES = [
  'session_messages_staging',
  'session_threads_staging',
  'session_row_local_metadata',
  'session_row_staging_mutations',
  'session_sync_ids_staging',
  'session_sync_staging_mutations',
]

describe('SqlSessionSyncStore shared contract', () => {
  const factory = () => {
    const { database, faults, store } = open()
    return sqlSyncHarness(database, store, () => {
      faults.publish = true
    })
  }
  for (const contractCase of createSessionSyncStoreContract(factory)) {
    it(contractCase.name, contractCase.run)
  }
})

describe('SqlSessionSyncStore', () => {
  it('opens a database made without the sync tables and keeps its chats', async () => {
    const { database, store, count } = open()
    const execute = database.execute.bind(database)
    database.execute = (sql) => execute(sql.replace(SESSION_SYNC_SCHEMA_SQL, ''))
    const old = chat('old')
    await store().writeRows({ record: old.session, rows: old.rows, revision: 1 }, null)
    await expect(count('session_sync_records')).rejects.toThrow('no such table')
    const before = await store().readSnapshot('old')

    database.execute = execute
    const upgraded = store()
    expect(await upgraded.readSnapshot('old')).toEqual(before)
    expect(await upgraded.sync.listChats()).toEqual([
      {
        sessionId: 'old',
        revision: 1,
        rowState: 'present',
        checkedRevision: null,
        recordState: 'none',
        recordToken: null,
      },
    ])
    const applied = await upgraded.sync.apply({
      sessionId: 'old',
      expectedRevision: 1,
      expectedRecordToken: null,
      change: { kind: 'keep' },
      record: record('v1'),
      contentHash: 'hash-v1',
      saveRecovery: { reason: 'take', savedAt: 1 },
    })
    expect((await upgraded.sync.readRecovery(applied.recoveryId!))?.rows.messages[0].message).toEqual(
      before!.rows.messages[0].message
    )
  })

  it('reports no failure when the commit happened but the reply was lost', async () => {
    const { faults, store, count } = open()
    const rows = store()
    faults.afterCommit = true
    const created = await create(rows, 'c')
    expect(created.revision).toBe(1)
    expect((await rows.sync.readForSync('c')).recordToken).toBe(created.recordToken)
    faults.afterCommit = true
    const removed = await rows.sync.apply({
      sessionId: 'c',
      expectedRevision: 1,
      expectedRecordToken: created.recordToken,
      change: { kind: 'delete' },
      record: record('gone', ['v1'], null),
      contentHash: null,
      saveRecovery: { reason: 'take', savedAt: 1 },
    })
    expect((await rows.sync.readForSync('c')).state).toBe('deleted')
    expect(await rows.sync.listRecovery()).toHaveLength(1)
    expect(removed.revision).toBe(2)
    for (const table of STAGING_TABLES) expect(await count(table)).toBe(0)
  })

  it('leaves nothing staged after a failed or rejected write', async () => {
    const { faults, store, count } = open()
    const rows = store()
    faults.publish = true
    await expect(create(rows, 'c')).rejects.toBeInstanceOf(SessionSyncStoreError)
    for (const table of STAGING_TABLES) expect(await count(table)).toBe(0)
  })

  it('reports a write that lands during publication as a conflict', async () => {
    const { database, store } = open()
    const rows = store()
    const created = await create(rows, 'c')
    const run = database.executeBatch.bind(database)
    database.executeBatch = async (input, options) => {
      const statements = [...input]
      if (statements.some((statement) => publishesSyncRecord(statement.sql)))
        await run([{ sql: 'UPDATE session_row_heads SET revision=revision+1 WHERE session_id=?', params: ['c'] }])
      return run(statements, options)
    }
    await expect(
      rows.sync.apply({
        sessionId: 'c',
        expectedRevision: 1,
        expectedRecordToken: created.recordToken,
        change: { kind: 'keep' },
        record: record('v2'),
        contentHash: 'hash-v2',
        saveRecovery: null,
      })
    ).rejects.toBeInstanceOf(SessionSyncConflictError)
  })

  it('gives up when the chat keeps changing while it is read', async () => {
    const { database, store } = open()
    const rows = store()
    await create(rows, 'c')
    const query = database.query.bind(database)
    let heads = 0
    database.query = async (sql, params) => {
      if (sql.includes('r.record_json AS record_json\n'))
        await database.executeBatch([{ sql: 'UPDATE session_sync_records SET token=?', params: [`t${heads++}`] }])
      return query(sql, params)
    }
    await expect(rows.sync.readForSync('c')).rejects.toBeInstanceOf(SessionSyncStoreError)
    expect(heads).toBe(6)
  })

  it('keeps staged leftovers of a crash invisible and sweeps them after a day', async () => {
    const { database, faults, store, count } = open()
    const rows = store()
    await create(rows, 'c')
    const { recordToken } = await rows.sync.readForSync('c')
    faults.publish = true
    faults.cleanup = true
    await expect(
      rows.sync.apply({
        sessionId: 'c',
        expectedRevision: 1,
        expectedRecordToken: recordToken,
        change: { kind: 'replace', ...chat('c', 'never published') },
        record: record('v2', ['v1']),
        contentHash: 'hash-v2',
        saveRecovery: { reason: 'take', savedAt: 1 },
      })
    ).rejects.toBeInstanceOf(SessionSyncStoreError)
    faults.cleanup = false
    const leftovers = ['session_messages_staging', 'session_row_staging_mutations', 'session_sync_ids_staging']
    for (const table of leftovers) expect(await count(table), table).toBeGreaterThan(0)
    expect((await rows.sync.readForSync('c')).snapshot?.rows.messages[0].message.contentParts).toEqual([
      { type: 'text', text: 'first' },
    ])
    expect(await rows.sync.listRecovery()).toEqual([])
    expect(await rows.listSessionIds()).toEqual(['c'])

    await store().initialize()
    expect(await count('session_messages_staging')).toBeGreaterThan(0)
    await database.executeBatch([{ sql: 'UPDATE session_sync_staging_mutations SET created_at=1', params: [] }])
    await store().initialize()
    for (const table of STAGING_TABLES) expect(await count(table), table).toBe(0)
  })

  it('lists chats with one query that reads no bodies or histories', async () => {
    const { database, store } = open()
    const rows = store()
    for (let index = 0; index < 5; index++) await create(rows, `c${index}`)
    database.reset()
    await rows.sync.listChats()
    expect(database.executed).toHaveLength(1)
    await create(rows, 'another')
    database.reset()
    expect(await rows.sync.listChats()).toHaveLength(6)
    expect(database.executed).toHaveLength(1)
    expect(database.executed[0]).not.toMatch(/message_json|session_sync_ids/)
  })

  it('normal deletes and cleanup leave the sync tables alone', async () => {
    const { store, count } = open()
    const rows = store()
    const created = await create(rows, 'c')
    await rows.sync.apply({
      sessionId: 'c',
      expectedRevision: 1,
      expectedRecordToken: created.recordToken,
      change: { kind: 'keep' },
      record: record('v2', ['v1']),
      contentHash: 'hash-v2',
      saveRecovery: { reason: 'take', savedAt: 1 },
    })
    const tables = [
      'session_sync_records',
      'session_sync_ids',
      'session_sync_recovery',
      'session_sync_recovery_threads',
      'session_sync_recovery_messages',
      'session_sync_journal',
    ]
    const before = await Promise.all(tables.map(count))
    await rows.deleteRows('c', 1)
    await store().initialize()
    expect(await Promise.all(tables.map(count))).toEqual(before)
  })

  it('applies the import effect for every candidate of a shared batch', async () => {
    const { store } = open()
    const rows = store()
    const parent = 'p'
    const copies = [`p${COPY_SEPARATOR}x`, `p${COPY_SEPARATOR}y`]
    await importChat(rows, chat(parent).session, chat(parent).rows)
    const write = async (id: string, next: VersionRecord) => {
      const read = await rows.sync.readForSync(id)
      await rows.sync.apply({
        sessionId: id,
        expectedRevision: read.revision,
        expectedRecordToken: read.recordToken,
        change: { kind: 'replace', ...chat(id) },
        record: next,
        contentHash: next.hash,
        saveRecovery: null,
      })
    }
    await write(parent, record('p2', ['hx', 'hy', 'kept']))
    await write(copies[0], record('hx'))
    await write(copies[1], record('hy'))

    const batch = rows.createImportBatch('job')
    const publications: Promise<void>[] = []
    for (const id of copies) {
      const imported = chat(id, 'backup')
      const writer = await batch.stageImportRows(imported.session)
      await writer.appendThread(imported.rows.threads[0])
      await writer.appendMessage(imported.rows.messages[0])
      await writer.prepare()
      publications.push(writer.publish())
    }
    // A candidate joins the shared batch a task after publish() is called.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await batch.commit()
    await Promise.all(publications)

    expect((await rows.sync.readForSync(parent)).record).toMatchObject({ history: ['kept'] })
    for (const id of copies) expect((await rows.sync.readForSync(id)).record).toEqual({ format: 1, reset: true })
    expect((await rows.sync.listRecovery()).map((entry) => [entry.sessionId, entry.name]).sort()).toEqual(
      copies.map((id) => [id, `name of ${id}`])
    )
  })
})
