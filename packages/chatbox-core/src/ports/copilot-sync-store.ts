/**
 * The storage side of character sync. Rules: docs/technical/lan-sync-characters.md.
 *
 * The characters are one list in key-value storage, so there are no rows and revisions as for chats. Instead
 * `run` holds the list's lock: nothing read inside it can change before it ends.
 */
import type { CopilotDetail } from '@shared/types'
import type { StoredVersionRecord, WriteReason } from '../sync/version-record'

/**
 * - `present`: the character is in the list. A left-over deletion mark means nothing then.
 * - `deleted`: not in the list, and marked as deleted by the user or by sync.
 * - `missing`: not in the list and not marked. Never a deletion. Its record is forgotten when it is taken again.
 */
export type CopilotSyncRead = {
  copilotId: string
  /** `corrupt`: a stored record that does not pass `parseStoredVersionRecord`. */
  record: StoredVersionRecord | null | 'corrupt'
} & ({ state: 'present'; copilot: CopilotDetail } | { state: 'deleted' | 'missing'; copilot: null })

export type CopilotSyncChange =
  /** Clears the deletion mark of a character that is in the list. */
  | { kind: 'keep' }
  /** Stored exactly as given, in its old place in the list, or first if it is new. Clears a deletion mark. */
  | { kind: 'replace'; copilot: CopilotDetail }
  /** Removes it, if it is there, and sets the deletion mark in any case. The character's memories stay. */
  | { kind: 'delete' }

export interface CopilotSyncApply {
  change: CopilotSyncChange
  record: StoredVersionRecord
  /** Keep the character as it is now. Written before the change. */
  saveRecovery: { reason: WriteReason; savedAt: number } | null
}

export interface CopilotSyncTransaction {
  read(): Promise<CopilotSyncRead>
  /** In this order: earlier version, list, record. Throws if any of them fails; the rest is then not written. */
  apply(request: CopilotSyncApply): Promise<void>
}

export type CopilotSyncRun<T> = { status: 'done'; value: T } | { status: 'busy'; reason: 'editing' }

/** Never changes an object it has handed out: the engine remembers fingerprints by object. */
export interface CopilotSyncStorePort {
  /** Every character that is in the list or has a record. One consistent read. Rejects if the list is unreadable. */
  list(): Promise<CopilotSyncRead[]>
  /** Never nest calls. */
  run<T>(copilotId: string, work: (transaction: CopilotSyncTransaction) => Promise<T>): Promise<CopilotSyncRun<T>>
}

export interface CopilotRecoverySummary {
  id: string
  copilotId: string
  name: string
  reason: WriteReason
  savedAt: number
}

export interface CopilotRecovery extends CopilotRecoverySummary {
  copilot: CopilotDetail
}
