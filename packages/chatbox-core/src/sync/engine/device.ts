/** What the host and client need of one kind of thing that syncs, and what both kinds share. */
import { SessionSyncConflictError, SessionSyncCorruptRecordError } from '../../ports/session-sync-store'
import {
  type ChatState,
  type ChatWrite,
  isVersioned,
  type StoredVersionRecord,
  type VersionRecord,
} from '../version-record'
import { blobKind, parseSyncBlobKey, readBlob, type SyncBlobKind, type SyncBlobPort, syncBlobKey } from './blobs'
import { SyncSkipChat } from './content'
import type { SyncChatPayload, SyncKind, SyncLimits, SyncSkipReason } from './protocol'

export interface SyncListedItem {
  id: string
  recordState: 'none' | 'versioned' | 'reset' | 'corrupt'
  heads: string[]
  hash: string | null
  /** The content is here. */
  present: boolean
}

export interface LoadedItem {
  state: ChatState
  /** Not sent, and replaced without a clash. */
  starter: boolean
  /** This item's own blob keys and their content hashes. */
  keys: ReadonlyMap<string, string>
}

export interface WriteOutcome {
  changed: boolean
  deleted: boolean
}

/** One device's items of one kind. `Store` is what `run` holds the lock with, `Content` what travels. */
export interface SyncItemDevice<Store, Loaded extends LoadedItem, Content> {
  readonly kind: SyncKind
  /** See `HubInput.movesCopies`. */
  readonly movesCopies: boolean
  readonly blobs: SyncBlobPort | undefined
  readonly limits: SyncLimits
  readonly newId: () => string
  list(): Promise<SyncListedItem[]>
  /** Runs `work` under the item's lock; a busy item is a skip. Never nest calls. */
  run<T>(id: string, work: (store: Store) => Promise<T>): Promise<T>
  load(store: Store, id: string): Promise<Loaded>
  /** Gives changed content a new version. Returns the record, or null if there is none to send. */
  commit(store: Store, item: Loaded): Promise<VersionRecord | null>
  /** Commits everything that changed. Returns what could not be, and why. */
  commitAll(): Promise<Map<string, SyncSkipReason>>
  payload(item: Loaded, record: VersionRecord): SyncChatPayload
  execute(
    store: Store,
    item: Loaded,
    write: ChatWrite,
    incoming: () => Content,
    allowDelete: boolean
  ): Promise<WriteOutcome>
  retrying<T>(work: () => Promise<T>): Promise<T>
  /** Refuses content from another device; never repairs it. */
  checkIncoming(input: unknown, id: string, hash: string): Content
  /** The blob keys of content. */
  blobKeys(content: Content): string[]
}

const ATTEMPTS = 3

/** The item is no longer what a write expects. */
export class StaleWrite extends Error {
  readonly name = 'StaleWrite'
}

export const isConflict = (error: unknown): boolean =>
  error instanceof SessionSyncConflictError || error instanceof StaleWrite

export function skipReason(error: unknown): SyncSkipReason {
  if (error instanceof SyncSkipChat) return error.reason
  if (error instanceof SessionSyncCorruptRecordError) return 'corrupt'
  if (isConflict(error)) return 'conflict'
  return 'failed'
}

const recordKey = (record: StoredVersionRecord | null): string =>
  JSON.stringify(
    !isVersioned(record)
      ? record
      : [record.hash, [...record.heads].sort(), [...record.history].sort(), [...record.merged].sort()]
  )

export function requireExpected(state: ChatState, write: ChatWrite): void {
  if (state.hash !== write.expect.hash || recordKey(state.record) !== recordKey(write.expect.record)) {
    throw new StaleWrite()
  }
}

/** Plans again while the item keeps moving under the plan; then leaves it for the next sync. */
export async function retrying<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (!isConflict(error) || attempt >= ATTEMPTS) throw error
    }
  }
}

/**
 * Finds this device's keys for incoming travelling keys, storing copies where needed. All of them are stored and
 * protected on return. `fixed` says whether another item's key can be shared: only if its content never changes.
 */
export async function localiseKeys(
  blobs: SyncBlobPort | undefined,
  id: string,
  wanted: readonly string[],
  own: ReadonlyMap<string, string>,
  fixed: (key: string) => boolean
): Promise<{ local: Map<string, string>; hashes: Map<string, string> }> {
  const local = new Map<string, string>()
  const hashes = new Map<string, string>()
  if (!wanted.length) return { local, hashes }
  const unusable = new SyncSkipChat('attachments', id)
  if (!blobs) throw unusable
  for (const travelling of wanted) {
    const parsed = parseSyncBlobKey(travelling)
    if (!parsed) throw unusable
    const key = await localKey(blobs, own, fixed, parsed.kind, parsed.hash)
    if (key === null) throw unusable
    local.set(travelling, key)
    hashes.set(key, parsed.hash)
  }
  blobs.protect([...hashes.keys()])
  for (const key of hashes.keys()) if (!(await blobs.has(key))) throw unusable
  return { local, hashes }
}

/** The key to store content of this kind under. Copies it there if needed; null if it is not here. */
async function localKey(
  blobs: SyncBlobPort,
  own: ReadonlyMap<string, string>,
  fixed: (key: string) => boolean,
  kind: SyncBlobKind,
  hash: string
): Promise<string | null> {
  for (const [key, held] of own) {
    if (held === hash && blobKind(key) === kind && (await blobs.has(key))) return key
  }
  const found = await blobs.find(hash)
  const shared = found.find((key) => blobKind(key) === kind && fixed(key))
  if (shared !== undefined) return shared
  const target = syncBlobKey(kind, hash)
  if (found.includes(target)) return target
  const value = await readBlob(blobs, hash, found)
  if (value === null) return null
  await blobs.write(target, value, hash)
  return target
}
