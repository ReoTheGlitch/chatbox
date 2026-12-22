/**
 * `SessionSyncStorePort` over the same SQLite database as the session rows.
 *
 * Publication is one `executeBatch` transaction that starts with guard statements on the row revision and the
 * record token. Everything large is staged in invisible tables first, and recovery copies are made with
 * `INSERT ... SELECT`, so the publishing batch stays small however large the chat or its history is.
 *
 * Every id, hash and name that SQLite or a native bridge could damage (NUL, lone surrogates) is stored JSON
 * encoded. A record is `record_json` (format, heads, hash, or the reset marker) plus one row per history,
 * merged and head id in `session_sync_ids`.
 */
import { v4 as uuid } from 'uuid'
import type { SessionRowSnapshot, SessionRows } from '../ports/session-row-store'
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
  type SessionSyncStoreOperation,
  type SessionSyncStorePort,
} from '../ports/session-sync-store'
import type { SessionRecordV2 } from '../session/session-tree/types'
import { parentChatId } from '../sync/clash-plan'
import {
  isVersioned,
  type ParseResult,
  parseStoredVersionRecord,
  type StoredVersionRecord,
  type WriteReason,
} from '../sync/version-record'
import { deleteResourceLibraryStatements } from './session-resource-library-sql'
import type { SessionRowSqlDatabase, SessionRowSqlStatement } from './session-row-sql-encoding'
import { createSqlRowWriter, transferColumns } from './session-row-transfer-sql'
import { textTokenCleanupStatement } from './session-text-token-sql'

/** `session_sync_ids.kind` */
const HISTORY = 0
const MERGED = 1
const HEADS = 2
const ADD = 1
const REMOVE = 0

const ID_PAGE_ROWS = 500
/** Four parameters a row, below SQLite's historical limit of 999. */
const ID_STAGE_ROWS = 200

const columnsWithoutPayloadId = transferColumns.messages.replace(',payload_id,', ',')

const STALE_STAGING =
  "SELECT mutation_id FROM session_sync_staging_mutations WHERE created_at < CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 86400000"

/**
 * Additive: existing databases only gain empty tables. Apply after the row and projection schemas, whose
 * staging tables the last statements clear. Staged rows older than a day are left over from a crash; a younger
 * mutation may still be running.
 */
export const SESSION_SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_sync_records (
  session_id TEXT PRIMARY KEY NOT NULL,
  token TEXT NOT NULL,
  record_json TEXT NOT NULL,
  checked_revision INTEGER
);

CREATE TABLE IF NOT EXISTS session_sync_ids (
  session_id TEXT NOT NULL,
  kind INTEGER NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (session_id, kind, value)
);

CREATE TABLE IF NOT EXISTS session_sync_ids_staging (
  mutation_id TEXT NOT NULL,
  op INTEGER NOT NULL,
  kind INTEGER NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (mutation_id, op, kind, value)
);

CREATE TABLE IF NOT EXISTS session_sync_staging_mutations (
  mutation_id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_sync_recovery (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_sync_recovery_threads (
  recovery_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  threadOrder INTEGER NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL,
  root_message_id TEXT,
  active_leaf_message_id TEXT,
  compaction_points_json TEXT NOT NULL,
  session_prompt_context_snapshot_json TEXT,
  session_record_json TEXT,
  commit_revision INTEGER,
  projection_json TEXT,
  PRIMARY KEY (recovery_id, thread_id)
);

CREATE TABLE IF NOT EXISTS session_sync_recovery_messages (
  recovery_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  parent_message_id TEXT,
  active_child_id TEXT,
  siblingOrder INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  branch_id TEXT,
  payload_id TEXT NOT NULL,
  message_json TEXT NOT NULL,
  payload_utf8_length INTEGER NOT NULL,
  row_metadata_json TEXT,
  PRIMARY KEY (recovery_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_session_sync_recovery_messages_order
ON session_sync_recovery_messages(recovery_id, thread_id, siblingOrder, message_id);

CREATE INDEX IF NOT EXISTS idx_session_sync_recovery_messages_payload
ON session_sync_recovery_messages(payload_id);

CREATE TABLE IF NOT EXISTS session_sync_journal (
  session_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL
);

DELETE FROM session_messages_staging WHERE mutation_id IN (${STALE_STAGING});

DELETE FROM session_threads_staging WHERE mutation_id IN (${STALE_STAGING});

DELETE FROM session_row_local_metadata WHERE mutation_id IN (${STALE_STAGING});

DELETE FROM session_row_staging_mutations WHERE mutation_id IN (${STALE_STAGING});

DELETE FROM session_sync_ids_staging WHERE mutation_id IN (${STALE_STAGING});

DELETE FROM session_sync_staging_mutations WHERE mutation_id IN (${STALE_STAGING});
`

/** Copies the chat's current rows; does nothing for a chat without rows. */
function recoveryStatements(
  recoveryId: string,
  sessionId: string,
  reason: WriteReason,
  savedAt: number
): SessionRowSqlStatement[] {
  return [
    {
      sql: 'INSERT INTO session_sync_recovery(id,session_id,reason,saved_at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM session_threads WHERE session_id=?) OR EXISTS(SELECT 1 FROM session_messages WHERE session_id=?)',
      params: [recoveryId, sessionId, reason, savedAt, sessionId, sessionId],
    },
    {
      sql: `INSERT INTO session_sync_recovery_threads(recovery_id,${transferColumns.threads}) SELECT ?,${transferColumns.threads} FROM session_threads WHERE session_id=?`,
      params: [recoveryId, sessionId],
    },
    {
      // The copy gets its own payload ids, so payload reads by id never mix it with live rows.
      sql: `INSERT INTO session_sync_recovery_messages(recovery_id,payload_id,${columnsWithoutPayloadId}) SELECT ?,?||':'||payload_id,${columnsWithoutPayloadId} FROM session_messages WHERE session_id=?`,
      params: [recoveryId, recoveryId, sessionId],
    },
  ]
}

/** A record whose summary can be read. History damage does not matter to the statements that use this. */
const READABLE_RECORD =
  "CASE WHEN json_valid(record_json) THEN json_extract(record_json,'$.format')=1 AND json_type(record_json,'$.heads')='array' ELSE 0 END"
const HAS_READABLE_RECORD = `EXISTS(SELECT 1 FROM session_sync_records WHERE session_id=? AND ${READABLE_RECORD})`
const RESET_JSON = JSON.stringify({ format: 1, reset: true })

/**
 * The effect of a backup import on sync data (see the port), as statements of the import's publishing
 * transaction. They must run before the live rows are replaced, and read everything they need from the
 * database, so several candidates can share one batch.
 */
export function syncImportStatements(sessionId: string): SessionRowSqlStatement[] {
  const parentId = parentChatId(sessionId)
  const importedHeads = `SELECT value FROM session_sync_ids WHERE session_id=? AND kind=${HEADS}`
  return [
    ...recoveryStatements(uuid(), sessionId, 'import-reset', Date.now()),
    ...(parentId === null
      ? []
      : [
          {
            sql: `UPDATE session_sync_records SET token=? WHERE session_id=? AND ${READABLE_RECORD} AND ${HAS_READABLE_RECORD} AND EXISTS(SELECT 1 FROM session_sync_ids WHERE session_id=? AND kind=${HISTORY} AND value IN (${importedHeads}))`,
            params: [uuid(), parentId, sessionId, parentId, sessionId],
          },
          {
            sql: `DELETE FROM session_sync_ids WHERE session_id=? AND kind=${HISTORY} AND value IN (${importedHeads}) AND ${HAS_READABLE_RECORD} AND ${HAS_READABLE_RECORD}`,
            params: [parentId, sessionId, parentId, sessionId],
          },
        ]),
    { sql: 'DELETE FROM session_sync_ids WHERE session_id=?', params: [sessionId] },
    {
      sql: 'INSERT OR REPLACE INTO session_sync_records(session_id,token,record_json,checked_revision) VALUES (?,?,?,NULL)',
      params: [sessionId, uuid(), RESET_JSON],
    },
  ]
}

/** What the sync store needs from the row store that owns the database. */
export interface SessionSyncRowAccess {
  database: SessionRowSqlDatabase
  initialize(): Promise<void>
  readSnapshot(sessionId: string): Promise<SessionRowSnapshot | null>
  readRecoveryRows(recoveryId: string, sessionId: string): Promise<{ session: SessionRecordV2; rows: SessionRows }>
  /** Drops cached reads of a chat that sync wrote. */
  invalidate(sessionId: string): void
}

interface HeadState {
  revision: number | null
  mutationId: string | null
  token: string | null
  recordJson: string | null
}

interface IdRow {
  kind: number
  value: string
}

function parseSummary(recordJson: string, history: string[], merged: string[]): ParseResult<StoredVersionRecord> {
  try {
    const stored = JSON.parse(recordJson) as Record<string, unknown>
    return parseStoredVersionRecord('reset' in stored ? stored : { ...stored, history, merged })
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

const guard = (failingSelect: string, params: SessionRowSqlStatement['params']): SessionRowSqlStatement => ({
  sql: `INSERT INTO session_row_revision_guard(value) SELECT 1 WHERE ${failingSelect}`,
  params,
})

/** Fail the whole transaction unless the chat is still at this revision and record token. */
function guardStatements(sessionId: string, revision: number | null, token: string | null): SessionRowSqlStatement[] {
  return [
    revision === null
      ? guard('EXISTS(SELECT 1 FROM session_row_heads WHERE session_id=? AND revision IS NOT NULL)', [sessionId])
      : guard('NOT EXISTS(SELECT 1 FROM session_row_heads WHERE session_id=? AND revision=?)', [sessionId, revision]),
    token === null
      ? guard('EXISTS(SELECT 1 FROM session_sync_records WHERE session_id=?)', [sessionId])
      : guard('NOT EXISTS(SELECT 1 FROM session_sync_records WHERE session_id=? AND token=?)', [sessionId, token]),
  ]
}

export class SqlSessionSyncStore implements SessionSyncStorePort {
  private journalTail: Promise<unknown> = Promise.resolve()

  constructor(private readonly access: SessionSyncRowAccess) {}

  private get database(): SessionRowSqlDatabase {
    return this.access.database
  }

  readForSync(sessionId: string): Promise<SessionSyncRead> {
    return this.run('read', sessionId, async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = await this.readHead(sessionId)
        let parsed: ParseResult<StoredVersionRecord> | null = null
        let snapshot: SessionRowSnapshot | null
        try {
          if (before.recordJson !== null) parsed = await this.readRecord(sessionId, before.recordJson)
          snapshot = await this.access.readSnapshot(sessionId)
        } catch (error) {
          if (this.moved(before, await this.readHead(sessionId))) continue
          throw error
        }
        if (this.moved(before, await this.readHead(sessionId))) continue
        if (snapshot && snapshot.revision !== before.revision) continue
        if (parsed && !parsed.ok) throw new SessionSyncCorruptRecordError(sessionId, parsed.reason, before.token!)
        const common = {
          sessionId,
          revision: before.revision,
          record: parsed?.ok ? parsed.record : null,
          recordToken: before.token,
        }
        if (snapshot) return { ...common, state: 'present', snapshot }
        return { ...common, state: before.mutationId === 'deleted' ? 'deleted' : 'missing', snapshot: null }
      }
      throw new Error(`session ${sessionId} changed repeatedly while it was being read`)
    })
  }

  apply(request: SessionSyncApply): Promise<SessionSyncApplied> {
    const { sessionId, change, saveRecovery, expectedRevision, expectedRecordToken } = request
    return this.run('apply', sessionId, async () => {
      const parsed = parseStoredVersionRecord(request.record)
      if (!parsed.ok) throw new Error(`invalid version record: ${parsed.reason}`)
      const record = parsed.record
      this.assertExpected(sessionId, await this.readHead(sessionId), expectedRevision, expectedRecordToken)

      let present: boolean | null = null
      if (saveRecovery || change.kind === 'delete') present = await this.hasRows(sessionId)
      if (saveRecovery && !present) throw new Error('there is no chat to keep a recovery copy of')
      if (change.kind === 'delete' && (!present || expectedRevision === null))
        throw new Error('there is no chat to delete')

      const mutationId = uuid()
      const token = uuid()
      const recoveryId = saveRecovery ? uuid() : null
      const revision =
        change.kind === 'keep'
          ? expectedRevision
          : change.kind === 'replace'
            ? (expectedRevision ?? 0) + 1
            : expectedRevision! + 1
      const checkedRevision = isVersioned(record) && record.hash === request.contentHash ? revision : null
      const cleanup: SessionRowSqlStatement[] = [
        'session_row_local_metadata',
        'session_messages_staging',
        'session_threads_staging',
        'session_row_staging_mutations',
        'session_sync_ids_staging',
        'session_sync_staging_mutations',
      ].map((table) => ({ sql: `DELETE FROM ${table} WHERE mutation_id=?`, params: [mutationId] }))
      let published = false
      try {
        await this.database.executeBatch([
          {
            sql: 'INSERT INTO session_sync_staging_mutations(mutation_id,created_at) VALUES (?,?)',
            params: [mutationId, Date.now()],
          },
        ])
        const publication: SessionRowSqlStatement[] = [
          ...guardStatements(sessionId, expectedRevision, expectedRecordToken),
        ]
        if (recoveryId && saveRecovery)
          publication.push(...recoveryStatements(recoveryId, sessionId, saveRecovery.reason, saveRecovery.savedAt))
        if (change.kind === 'replace') {
          publication.push(...(await this.stageReplacement(request, change, mutationId)))
        } else if (change.kind === 'delete') {
          publication.push(
            {
              sql: 'INSERT INTO session_row_revision_guard(value) SELECT 1 FROM session_row_heads WHERE session_id=? AND revision>=?',
              params: [sessionId, Number.MAX_SAFE_INTEGER],
            },
            {
              sql: "UPDATE session_row_heads SET revision=revision+1,mutation_id='deleted' WHERE session_id=?",
              params: [sessionId],
            },
            { sql: 'DELETE FROM session_threads WHERE session_id=?', params: [sessionId] },
            { sql: 'DELETE FROM session_messages WHERE session_id=?', params: [sessionId] },
            textTokenCleanupStatement(sessionId),
            ...deleteResourceLibraryStatements(sessionId)
          )
        }
        publication.push(...(await this.stageRecord(sessionId, mutationId, record)), {
          sql: 'INSERT OR REPLACE INTO session_sync_records(session_id,token,record_json,checked_revision) VALUES (?,?,?,?)',
          params: [
            sessionId,
            token,
            JSON.stringify(
              'reset' in record ? record : { format: record.format, heads: record.heads, hash: record.hash }
            ),
            checkedRevision,
          ],
        })
        if (change.kind !== 'keep')
          publication.push({
            sql: 'INSERT OR REPLACE INTO session_sync_journal(session_id,revision) VALUES (?,?)',
            params: [sessionId, revision],
          })
        publication.push(...cleanup)
        // 'local-diff' makes a bridge driver send the batch as one transaction or refuse it.
        await this.database.executeBatch(publication, { sessionId, mode: 'local-diff' })
        published = true
      } catch (error) {
        // The bridge can fail after the commit; only this write could have stored this token.
        const after = await this.readHead(sessionId).catch(() => null)
        if (after?.token !== token) {
          if (after) this.assertExpected(sessionId, after, expectedRevision, expectedRecordToken)
          throw error
        }
        published = true
      } finally {
        if (!published) await this.database.executeBatch(cleanup).catch(() => {})
      }
      if (change.kind !== 'keep') this.access.invalidate(sessionId)
      return { revision, recordToken: token, recoveryId }
    })
  }

  markChecked({ sessionId, expectedRevision, expectedRecordToken }: SessionSyncMark): Promise<void> {
    return this.run('mark', sessionId, async () => {
      const head = await this.readHead(sessionId)
      this.assertExpected(sessionId, head, expectedRevision, expectedRecordToken)
      const parsed = await this.readRecord(sessionId, head.recordJson!)
      if (!parsed.ok || !isVersioned(parsed.record)) throw new Error('there is no readable versioned record')
      try {
        await this.database.executeBatch(
          [
            ...guardStatements(sessionId, expectedRevision, expectedRecordToken),
            {
              sql: 'UPDATE session_sync_records SET checked_revision=? WHERE session_id=?',
              params: [expectedRevision, sessionId],
            },
          ],
          { sessionId, mode: 'local-diff' }
        )
      } catch (error) {
        this.assertExpected(sessionId, await this.readHead(sessionId), expectedRevision, expectedRecordToken)
        const [row] = await this.database.query<{ checked_revision: number | null }>(
          'SELECT checked_revision FROM session_sync_records WHERE session_id=?',
          [sessionId]
        )
        if ((row?.checked_revision ?? null) !== expectedRevision) throw error
      }
    })
  }

  listChats(): Promise<SessionSyncChat[]> {
    return this.run('read', undefined, async () => {
      const rows = await this.database.query<{
        session_id: string
        revision: number | null
        mutation_id: string | null
        present: number
        token: string | null
        record_json: string | null
        checked_revision: number | null
      }>(`WITH chats(session_id) AS (
          SELECT session_id FROM session_threads UNION SELECT session_id FROM session_messages
          UNION SELECT session_id FROM session_row_heads UNION SELECT session_id FROM session_sync_records
        )
        SELECT c.session_id AS session_id, h.revision AS revision, h.mutation_id AS mutation_id,
          (EXISTS(SELECT 1 FROM session_threads t WHERE t.session_id=c.session_id)
            OR EXISTS(SELECT 1 FROM session_messages m WHERE m.session_id=c.session_id)) AS present,
          r.token AS token, r.record_json AS record_json, r.checked_revision AS checked_revision
        FROM chats c
        LEFT JOIN session_row_heads h ON h.session_id=c.session_id
        LEFT JOIN session_sync_records r ON r.session_id=c.session_id`)
      return rows.map((row): SessionSyncChat => {
        const common = {
          sessionId: row.session_id,
          revision: row.revision === null ? null : Number(row.revision),
          rowState: row.present
            ? ('present' as const)
            : row.mutation_id === 'deleted'
              ? ('deleted' as const)
              : ('missing' as const),
          checkedRevision: null,
        }
        const recordToken = row.token
        if (recordToken === null || row.record_json === null)
          return { ...common, recordState: 'none', recordToken: null }
        const parsed = parseSummary(row.record_json, [], [])
        if (!parsed.ok) return { ...common, recordState: 'corrupt', recordToken, reason: parsed.reason }
        if (!isVersioned(parsed.record)) return { ...common, recordState: 'reset', recordToken }
        const { heads, hash } = parsed.record
        const checkedRevision = row.checked_revision === null ? null : Number(row.checked_revision)
        return { ...common, checkedRevision, recordState: 'versioned', recordToken, heads, hash }
      })
    })
  }

  listRecovery(): Promise<SessionSyncRecoverySummary[]> {
    return this.run('recovery', undefined, async () => {
      const rows = await this.database.query<RecoveryHeader>(
        'SELECT id,session_id,reason,saved_at FROM session_sync_recovery ORDER BY saved_at DESC, id'
      )
      const summaries: SessionSyncRecoverySummary[] = []
      for (const row of rows) summaries.push(await this.toRecoverySummary(row))
      return summaries
    })
  }

  readRecovery(id: string): Promise<SessionSyncRecovery | null> {
    return this.run('recovery', undefined, async () => {
      const header = async () =>
        (
          await this.database.query<RecoveryHeader>(
            'SELECT id,session_id,reason,saved_at FROM session_sync_recovery WHERE id=?',
            [id]
          )
        )[0]
      const found = await header()
      if (!found) return null
      try {
        const content = await this.access.readRecoveryRows(id, found.session_id)
        const summary = await this.toRecoverySummary(found)
        return (await header()) ? { ...summary, ...content } : null
      } catch (error) {
        if (!(await header())) return null
        throw error
      }
    })
  }

  deleteRecovery(id: string): Promise<void> {
    return this.run('recovery', undefined, () =>
      this.database.executeBatch(
        [
          { sql: 'DELETE FROM session_sync_recovery_messages WHERE recovery_id=?', params: [id] },
          { sql: 'DELETE FROM session_sync_recovery_threads WHERE recovery_id=?', params: [id] },
          { sql: 'DELETE FROM session_sync_recovery WHERE id=?', params: [id] },
        ],
        { sessionId: id, mode: 'local-diff' }
      )
    )
  }

  listJournal(): Promise<SessionSyncJournalEntry[]> {
    return this.run('journal', undefined, async () => {
      const rows = await this.database.query<{ session_id: string; revision: number }>(
        'SELECT session_id,revision FROM session_sync_journal'
      )
      return rows.map((row) => ({ sessionId: row.session_id, revision: Number(row.revision) }))
    })
  }

  clearJournal(sessionId: string, revision: number): Promise<boolean> {
    // One at a time: the bridge reports no change count, so the answer comes from a read before the delete.
    const result = this.journalTail.then(() =>
      this.run('journal', sessionId, async () => {
        const rows = await this.database.query(
          'SELECT 1 AS found FROM session_sync_journal WHERE session_id=? AND revision=?',
          [sessionId, revision]
        )
        if (!rows.length) return false
        await this.database.executeBatch([
          { sql: 'DELETE FROM session_sync_journal WHERE session_id=? AND revision=?', params: [sessionId, revision] },
        ])
        return true
      })
    )
    this.journalTail = result.catch(() => {})
    return result
  }

  private async run<T>(
    operation: SessionSyncStoreOperation,
    sessionId: string | undefined,
    task: () => Promise<T>
  ): Promise<T> {
    try {
      await this.access.initialize()
      return await task()
    } catch (error) {
      if (error instanceof SessionSyncConflictError || error instanceof SessionSyncCorruptRecordError) throw error
      throw new SessionSyncStoreError(operation, error, sessionId)
    }
  }

  private async readHead(sessionId: string): Promise<HeadState> {
    const [row] = await this.database.query<{
      revision: number | null
      mutation_id: string | null
      token: string | null
      record_json: string | null
    }>(
      `SELECT h.revision AS revision, h.mutation_id AS mutation_id, r.token AS token, r.record_json AS record_json
      FROM (SELECT ? AS session_id) c
      LEFT JOIN session_row_heads h ON h.session_id=c.session_id
      LEFT JOIN session_sync_records r ON r.session_id=c.session_id`,
      [sessionId]
    )
    return {
      revision: row.revision === null ? null : Number(row.revision),
      mutationId: row.mutation_id,
      token: row.token,
      recordJson: row.record_json,
    }
  }

  private moved(before: HeadState, after: HeadState): boolean {
    return before.revision !== after.revision || before.token !== after.token
  }

  private assertExpected(sessionId: string, head: HeadState, revision: number | null, token: string | null): void {
    if (head.revision !== revision) throw new SessionSyncConflictError(sessionId, 'revision')
    if (head.token !== token) throw new SessionSyncConflictError(sessionId, 'record')
  }

  private async readIds(sessionId: string): Promise<IdRow[]> {
    const rows: IdRow[] = []
    let last: IdRow = { kind: -1, value: '' }
    for (;;) {
      const page: IdRow[] = await this.database.query<IdRow>(
        'SELECT kind,value FROM session_sync_ids WHERE session_id=? AND (kind,value)>(?,?) ORDER BY kind,value LIMIT ?',
        [sessionId, last.kind, last.value, ID_PAGE_ROWS]
      )
      for (const row of page) rows.push(row)
      if (page.length < ID_PAGE_ROWS) return rows
      last = page[page.length - 1]
    }
  }

  private async readRecord(sessionId: string, recordJson: string): Promise<ParseResult<StoredVersionRecord>> {
    const history: string[] = []
    const merged: string[] = []
    try {
      for (const row of await this.readIds(sessionId)) {
        if (Number(row.kind) === HEADS) continue
        ;(Number(row.kind) === HISTORY ? history : merged).push(JSON.parse(row.value) as string)
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return { ok: false, reason: error.message }
    }
    return parseSummary(recordJson, history, merged)
  }

  /** Stages the difference to the stored ids and returns the statements that publish it. */
  private async stageRecord(
    sessionId: string,
    mutationId: string,
    record: StoredVersionRecord
  ): Promise<SessionRowSqlStatement[]> {
    const next = new Map<string, IdRow>()
    if (!('reset' in record)) {
      for (const [kind, ids] of [
        [HISTORY, record.history],
        [MERGED, record.merged],
        [HEADS, record.heads],
      ] as const)
        for (const id of ids) {
          const value = JSON.stringify(id)
          next.set(`${kind}${value}`, { kind, value })
        }
    }
    const changes: [number, IdRow][] = []
    for (const row of await this.readIds(sessionId))
      if (!next.delete(`${row.kind}${row.value}`)) changes.push([REMOVE, row])
    for (const row of next.values()) changes.push([ADD, row])
    const statements: SessionRowSqlStatement[] = []
    for (let offset = 0; offset < changes.length; offset += ID_STAGE_ROWS) {
      const page = changes.slice(offset, offset + ID_STAGE_ROWS)
      statements.push({
        sql: `INSERT INTO session_sync_ids_staging(mutation_id,op,kind,value) VALUES ${page.map(() => '(?,?,?,?)').join(',')}`,
        params: page.flatMap(([op, row]) => [mutationId, op, row.kind, row.value]),
      })
    }
    if (!statements.length) return []
    await this.database.executeBatch(statements)
    return [
      {
        sql: `DELETE FROM session_sync_ids WHERE session_id=? AND (kind,value) IN (SELECT kind,value FROM session_sync_ids_staging WHERE mutation_id=? AND op=${REMOVE})`,
        params: [sessionId, mutationId],
      },
      {
        sql: `INSERT INTO session_sync_ids(session_id,kind,value) SELECT ?,kind,value FROM session_sync_ids_staging WHERE mutation_id=? AND op=${ADD}`,
        params: [sessionId, mutationId],
      },
    ]
  }

  private async stageReplacement(
    { sessionId, expectedRevision }: SessionSyncApply,
    change: Extract<SessionSyncApply['change'], { kind: 'replace' }>,
    mutationId: string
  ): Promise<SessionRowSqlStatement[]> {
    if (change.session.id !== sessionId || change.rows.sessionId !== sessionId)
      throw new Error('replacement does not belong to the chat')
    const writer = await createSqlRowWriter(
      this.database,
      { record: change.session, revision: (expectedRevision ?? 0) + 1 },
      expectedRevision,
      () => mutationId
    )
    for (const thread of change.rows.threads) await writer.appendThread(thread)
    for (const message of change.rows.messages) await writer.appendMessage(message)
    return writer.stage()
  }

  private async hasRows(sessionId: string): Promise<boolean> {
    const rows = await this.database.query(
      'SELECT 1 AS found FROM session_threads WHERE session_id=? UNION ALL SELECT 1 FROM session_messages WHERE session_id=? LIMIT 1',
      [sessionId, sessionId]
    )
    return rows.length > 0
  }

  private async toRecoverySummary(row: RecoveryHeader): Promise<SessionSyncRecoverySummary> {
    return {
      id: row.id,
      sessionId: row.session_id,
      name: await this.readRecoveryName(row.id),
      reason: row.reason as WriteReason,
      savedAt: Number(row.saved_at),
    }
  }

  /**
   * The chat name in a copy's session record, read in slices and parsed here: SQL JSON functions would damage
   * lone surrogates. '' if the copied rows have no readable record.
   */
  private async readRecoveryName(recoveryId: string): Promise<string> {
    let json = ''
    const size = 32 * 1024
    for (let offset = 1; ; offset += size) {
      const [row] = await this.database.query<{ part: string | null; length: number | null }>(
        'SELECT substr(session_record_json,?,?) AS part, length(session_record_json) AS length FROM session_sync_recovery_threads WHERE recovery_id=? AND threadOrder=-1 LIMIT 1',
        [offset, size, recoveryId]
      )
      if (!row || row.part === null) return ''
      json += row.part
      if (offset + size > Number(row.length)) break
    }
    try {
      const name = (JSON.parse(json) as { name?: unknown }).name
      return typeof name === 'string' ? name : ''
    } catch {
      return ''
    }
  }
}

interface RecoveryHeader {
  id: string
  session_id: string
  reason: string
  saved_at: number
}
