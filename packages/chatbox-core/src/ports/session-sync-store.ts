/**
 * The storage side of LAN sync: it executes the plans of `sync/version-record` and `sync/clash-plan`.
 * Rules: docs/technical/lan-sync-design.md, "Applying a change safely".
 *
 * It works on the same data as `SessionRowStorePort`. Both real storages must pass
 * `ports/testing/session-sync-store-contract`.
 *
 * What a store keeps besides the rows, none of which a normal save or a normal delete may touch:
 * - one version record per chat, never removed through this port;
 * - per chat, `checkedRevision`: the row revision at which the record's hash is known to describe the rows;
 * - recovery copies, removed only by `deleteRecovery`;
 * - a journal of chats whose content sync changed, so the application can finish after a crash.
 *
 * The only other writer of this data is the backup import (`SessionRowStorePort.stageImportRows` and
 * `createImportBatch`). Its own publish transaction must also do what `planImport` says:
 * 1. if the chat is a conflict copy (`parentChatId`), the parent has a readable versioned record and that
 *    record's history holds any head of the chat's current record, remove those heads from the parent's
 *    history. The parent's heads, hash, merged, rows, recovery and journal stay as they are;
 * 2. replace the chat's record with a reset record, whether or not it had one, even a corrupt one;
 * 3. if the chat had rows, keep them as a recovery copy with reason `import-reset`;
 * 4. add no journal entry. The imported chat's `checkedRevision` becomes null; the parent's stays;
 * 5. never fail because a record (chat or parent) is corrupt.
 *
 * `checkedRevision` spares a sync from reading every chat: only chats whose `checkedRevision` differs from
 * their `revision` have to be read and hashed. Only `apply`, `markChecked` and the import change it, so a
 * normal save or delete makes the two differ. The store knows nothing about fingerprint versions: a record
 * hash with another version prefix than the caller's also needs a re-check, which is the caller's job.
 */
import type { SessionRecordV2 } from '../session/session-tree/types'
import type { StoredVersionRecord, WriteReason } from '../sync/version-record'
import type { SessionRowSnapshot, SessionRows } from './session-row-store'

export type { StoredVersionRecord, VersionRecord, WriteReason } from '../sync/version-record'

/**
 * One consistent read of a chat: rows, revision, record and token all belong to the same moment.
 *
 * - `present`: the chat has rows. `snapshot.revision` equals `revision`.
 * - `deleted`: an explicit deletion marker (revision tombstone) exists and there are no rows.
 * - `missing`: no rows and no marker. Never a deletion. The chat may be unknown (`revision` and `record`
 *   both null), not migrated to rows yet, or damaged. A caller must not plan from `hash: null` when the
 *   record still has a content hash, or the loss would sync to other devices as a deletion.
 */
export type SessionSyncRead = {
  sessionId: string
  revision: number | null
  record: StoredVersionRecord | null
  /** Changes with every write of the record. Null exactly when `record` is null. */
  recordToken: string | null
} & ({ state: 'present'; snapshot: SessionRowSnapshot } | { state: 'deleted' | 'missing'; snapshot: null })

export type SessionSyncChange =
  /** Rows, revision and deletion marker stay as they are. */
  | { kind: 'keep' }
  /** Replaces all rows. The store allocates the revision: `(expectedRevision ?? 0) + 1`, also after a delete. */
  | { kind: 'replace'; session: SessionRecordV2; rows: SessionRows }
  /** Removes all rows and sets the deletion marker at `expectedRevision + 1`. Needs a `present` chat. */
  | { kind: 'delete' }

export type SessionSyncRowState = 'present' | 'deleted' | 'missing'

export interface SessionSyncApply {
  sessionId: string
  /**
   * The `revision` of the read the plan was made from (or of the previous `apply`). The store does not hash
   * content: the caller hashes the snapshot of that revision, so this check stands in for the plan's
   * `expect.hash`.
   */
  expectedRevision: number | null
  /** The `recordToken` of that same read; stands in for the plan's `expect.record`. */
  expectedRecordToken: string | null
  change: SessionSyncChange
  /** Stored as given (arrays may come back in another order). Invalid records are rejected. */
  record: StoredVersionRecord
  /**
   * Hash of the content as it is after this write, null without content: a plan's `expect.hash` for `keep`,
   * the new record's hash otherwise. `checkedRevision` becomes the resulting revision if the record is
   * versioned with this hash, and null if not. They differ when a plan rewrites the record of a chat whose
   * content has not been committed yet (`copy-merged` can), which must be read again.
   */
  contentHash: string | null
  /**
   * Keep the rows as they were before this write, copied by the store itself, so that nothing large
   * crosses the storage bridge. Fails if the chat is not `present`. `savedAt` is stored as given.
   */
  saveRecovery: { reason: WriteReason; savedAt: number } | null
}

export interface SessionSyncApplied {
  /** Revision after the write; unchanged for `keep`. */
  revision: number | null
  recordToken: string
  recoveryId: string | null
}

/** One cheap entry of `listChats`. */
export type SessionSyncChat = {
  sessionId: string
  revision: number | null
  /** As in `SessionSyncRead.state`. */
  rowState: SessionSyncRowState
  /**
   * The revision at which the record's hash is known to describe the rows; null if none, always for a
   * reset, corrupt or absent record. Equal to `revision` (also null and null): nothing to read.
   */
  checkedRevision: number | null
} & (
  | { recordState: 'versioned'; recordToken: string; heads: string[]; hash: string | null }
  | { recordState: 'reset'; recordToken: string }
  /** `recordToken` still works as `expectedRecordToken`, so the record can be replaced. */
  | { recordState: 'corrupt'; recordToken: string; reason: string }
  | { recordState: 'none'; recordToken: null }
)

export interface SessionSyncMark {
  sessionId: string
  /** The revision whose content the caller hashed and found equal to the record's hash. */
  expectedRevision: number | null
  expectedRecordToken: string
}

export interface SessionSyncRecoverySummary {
  id: string
  sessionId: string
  /** The chat's name when the copy was made. */
  name: string
  reason: WriteReason
  savedAt: number
}

/** Enough to restore the whole chat with a `replace` change. */
export interface SessionSyncRecovery extends SessionSyncRecoverySummary {
  session: SessionRecordV2
  rows: SessionRows
}

export interface SessionSyncJournalEntry {
  sessionId: string
  /** The revision that write produced. */
  revision: number
}

export interface SessionSyncStorePort {
  /**
   * @throws SessionSyncCorruptRecordError if the stored record does not pass `parseStoredVersionRecord`.
   * Rows are not validated beyond what `SessionRowStorePort.readSnapshot` does.
   */
  readForSync(sessionId: string): Promise<SessionSyncRead>
  /**
   * All or nothing: rows, revision, record, recovery copy and journal entry. A `replace` or `delete` also
   * adds the chat's journal entry (replacing an older one); `keep` leaves the journal alone. A store may
   * stage data beforehand as long as nothing staged is ever visible.
   *
   * @throws SessionSyncConflictError if the revision or the record token differs; nothing changes.
   */
  apply(request: SessionSyncApply): Promise<SessionSyncApplied>
  /**
   * Sets `checkedRevision` to `expectedRevision` and changes nothing else: not the token, record, rows,
   * journal or recovery. For revisions that left the content as it was. Needs a readable versioned record.
   *
   * @throws SessionSyncConflictError as `apply` does; nothing changes.
   */
  markChecked(request: SessionSyncMark): Promise<void>
  /**
   * Every chat that has rows, a revision head (deleted ones included) or a record. Order is unspecified.
   * Reads no message bodies and no histories, and must not run one query per chat.
   */
  listChats(): Promise<SessionSyncChat[]>
  /** Newest `savedAt` first. */
  listRecovery(): Promise<SessionSyncRecoverySummary[]>
  readRecovery(id: string): Promise<SessionSyncRecovery | null>
  /** Permanent; only the caller decides. Unknown ids are ignored. */
  deleteRecovery(id: string): Promise<void>
  /** At most one entry per chat. Order is unspecified. */
  listJournal(): Promise<SessionSyncJournalEntry[]>
  /** Removes the chat's entry only if it still has that revision; says whether it did. */
  clearJournal(sessionId: string, revision: number): Promise<boolean>
}

/** The chat is not what the plan was made from. Drop the rest of the plan and plan again. */
export class SessionSyncConflictError extends Error {
  readonly name = 'SessionSyncConflictError'

  constructor(
    readonly sessionId: string,
    /** `revision` if both differ. */
    readonly mismatch: 'revision' | 'record'
  ) {
    super(`Session sync ${mismatch} conflict for ${sessionId}`)
  }
}

export class SessionSyncCorruptRecordError extends Error {
  readonly name = 'SessionSyncCorruptRecordError'

  constructor(
    readonly sessionId: string,
    readonly reason: string,
    readonly recordToken: string
  ) {
    super(`Corrupt version record for ${sessionId}: ${reason}`)
  }
}

export type SessionSyncStoreOperation = 'read' | 'apply' | 'mark' | 'recovery' | 'journal'

/** Any other failure, including an invalid request. An `apply` that threw changed nothing. */
export class SessionSyncStoreError extends Error {
  readonly name = 'SessionSyncStoreError'

  constructor(
    readonly operation: SessionSyncStoreOperation,
    readonly cause: unknown,
    readonly sessionId?: string
  ) {
    super(`Session sync store operation failed: ${operation}${sessionId ? ` (${sessionId})` : ''}`)
  }
}
