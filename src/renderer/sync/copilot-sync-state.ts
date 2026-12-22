/**
 * The key-value entries of character sync and how they are read and written. Every function here, apart
 * from reading earlier versions, must run inside the definitions lock of the character list.
 */
import { isCopilotDetail, MY_COPILOTS_STORAGE_KEY } from '@chatbox/core/application/copilots'
import type { CopilotRecovery, CopilotRecoverySummary } from '@chatbox/core/ports'
import { collectGlobalResourceReferences } from '@chatbox/core/resources'
import { CHARACTER_COMPARED_FIELDS } from '@chatbox/core/sync/character-content'
import {
  deriveId,
  parseStoredVersionRecord,
  type StoredVersionRecord,
  type WriteReason,
} from '@chatbox/core/sync/version-record'
import type { CopilotDetail } from '@shared/types'
import { StorageKey } from '@/storage/storage-key'

export interface CopilotSyncStorage {
  getItemRaw<T>(key: string): Promise<T | null>
  setItemNow<T>(key: string, value: T): Promise<void>
  /** The content of earlier versions, one file or row each. */
  getBlob(key: string): Promise<string | null>
  setBlob(key: string, value: string): Promise<void>
  delBlob(key: string): Promise<unknown>
}

export interface CopilotSyncState {
  /** As stored; `parseRecord` checks one. */
  records: Map<string, unknown>
  deleted: Set<string>
}

/** What `copilot-sync-recovery` holds of one earlier version. */
export interface RecoveryIndexEntry extends CopilotRecoverySummary {
  /** Of the content, to see that a write tried again brings the same one. */
  hash: string
  /** So that the clean-up of unused files need not read every content. */
  pictureKeys: string[]
}

/** The clean-up of unused files removes only known prefixes, and this is none of them. */
export const recoveryBlobKey = (recoveryId: string): string => `copilot-recovery:${recoveryId}`

const RESET = { format: 1, reset: true } as const

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, child: unknown) =>
    isObject(child) ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => (a < b ? -1 : 1))) : child
  )
}

/** True if nothing that counts as a change for sync differs. A star or a use count does not. */
export const sameDefinition = (a: CopilotDetail, b: CopilotDetail): boolean =>
  CHARACTER_COMPARED_FIELDS.every((field) => stable(a[field]) === stable(b[field]))

/** Null if the entry cannot be read. An optional field stored as null counts as absent. */
function readEntry(entry: unknown): CopilotDetail | null {
  if (!isObject(entry)) return null
  const cleaned = Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null))
  return isCopilotDetail(cleaned) && cleaned.id ? cleaned : null
}

const readableEntries = (stored: unknown): CopilotDetail[] =>
  Array.isArray(stored) ? stored.map(readEntry).filter((entry) => entry !== null) : []

/**
 * The stored character list. Throws if anything in it cannot be read, so that a damaged list is never
 * taken for a list without some characters. No value at all is an empty list.
 */
export function parseCopilotList(stored: unknown): CopilotDetail[] {
  if (stored === null || stored === undefined) return []
  if (Array.isArray(stored)) {
    const list = readableEntries(stored)
    if (list.length === stored.length && new Set(list.map((copilot) => copilot.id)).size === list.length) return list
  }
  throw new Error('The saved characters cannot be read')
}

export function parseRecord(value: unknown): StoredVersionRecord | null | 'corrupt' {
  if (value === undefined) return null
  const parsed = parseStoredVersionRecord(value)
  return parsed.ok ? parsed.record : 'corrupt'
}

function parseSyncState(stored: unknown): CopilotSyncState | null {
  if (!isObject(stored) || stored.format !== 1) return null
  const { records, deleted } = stored
  if (!Array.isArray(records) || !Array.isArray(deleted)) return null
  if (!records.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string')) return null
  if (!deleted.every((id) => typeof id === 'string')) return null
  return { records: new Map(records as [string, unknown][]), deleted: new Set(deleted as string[]) }
}

/**
 * Damaged content does not stop sync: it is replaced by reset records, with which a difference between the
 * devices becomes a second copy. The same is done for a single damaged record of a character that is here.
 * A read that fails still rejects.
 */
export async function readSyncState(storage: CopilotSyncStorage): Promise<CopilotSyncState> {
  const stored = await storage.getItemRaw<unknown>(StorageKey.CopilotSync)
  if (stored === null) return { records: new Map(), deleted: new Set() }
  const parsed = parseSyncState(stored)
  const state = parsed ?? { records: new Map(), deleted: new Set<string>() }
  const damaged = [...state.records].filter(([, record]) => parseRecord(record) === 'corrupt').map(([id]) => id)
  if (parsed && !damaged.length) return state

  const present = readableEntries(await storage.getItemRaw<unknown>(MY_COPILOTS_STORAGE_KEY)).map((item) => item.id)
  const reset = parsed ? present.filter((id) => damaged.includes(id)) : present
  if (parsed && !reset.length) return state
  for (const id of reset) state.records.set(id, RESET)
  console.warn('Damaged character sync records were reset')
  await writeSyncState(storage, state)
  return state
}

export function writeSyncState(storage: CopilotSyncStorage, state: CopilotSyncState): Promise<void> {
  return storage.setItemNow(StorageKey.CopilotSync, {
    format: 1,
    records: [...state.records],
    deleted: [...state.deleted],
  })
}

export async function setDeletedMark(storage: CopilotSyncStorage, copilotId: string, deleted: boolean) {
  const state = await readSyncState(storage)
  if (state.deleted.has(copilotId) === deleted) return
  if (deleted) state.deleted.add(copilotId)
  else state.deleted.delete(copilotId)
  await writeSyncState(storage, state)
}

/** The stored index, readable entries or not, so that writing never drops one that cannot be read. */
async function readStoredIndex(storage: CopilotSyncStorage): Promise<unknown[]> {
  const stored = await storage.getItemRaw<unknown>(StorageKey.CopilotSyncRecovery)
  if (stored === null) return []
  if (!Array.isArray(stored)) throw new Error('The earlier versions of characters cannot be read')
  return stored
}

/** As `readStoredIndex`, but an index that is no list is first moved aside, so that a new one can begin. */
async function writableIndex(storage: CopilotSyncStorage): Promise<unknown[]> {
  const stored = await storage.getItemRaw<unknown>(StorageKey.CopilotSyncRecovery)
  if (stored === null) return []
  if (Array.isArray(stored)) return stored
  const aside = await storage.getItemRaw<unknown>(StorageKey.CopilotSyncRecoveryDamaged)
  await storage.setItemNow(StorageKey.CopilotSyncRecoveryDamaged, [
    ...(Array.isArray(aside) ? aside : aside === null ? [] : [aside]),
    stored,
  ])
  console.warn('The list of earlier versions of characters was damaged and has been set aside')
  return []
}

function isIndexEntry(value: unknown): value is RecoveryIndexEntry {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.copilotId === 'string' &&
    typeof value.name === 'string' &&
    typeof value.reason === 'string' &&
    typeof value.savedAt === 'number' &&
    typeof value.hash === 'string' &&
    Array.isArray(value.pictureKeys)
  )
}

const summaryOf = ({ id, copilotId, name, reason, savedAt }: RecoveryIndexEntry): CopilotRecoverySummary => ({
  id,
  copilotId,
  name,
  reason,
  savedAt,
})

/** Newest first. */
export async function listRecoveries(storage: CopilotSyncStorage): Promise<CopilotRecoverySummary[]> {
  return (
    (await readStoredIndex(storage))
      .filter(isIndexEntry)
      .map(summaryOf)
      // Of those saved in the same instant, the later one first.
      .reverse()
      .sort((a, b) => b.savedAt - a.savedAt)
  )
}

async function readContent(storage: CopilotSyncStorage, recoveryId: string): Promise<CopilotDetail | null> {
  const stored = await storage.getBlob(recoveryBlobKey(recoveryId))
  if (stored === null) return null
  try {
    return readEntry(JSON.parse(stored))
  } catch {
    return null
  }
}

/** Null if there is no such version. Throws if its content is gone or cannot be read. */
export async function readRecovery(storage: CopilotSyncStorage, recoveryId: string): Promise<CopilotRecovery | null> {
  const entry = (await readStoredIndex(storage)).filter(isIndexEntry).find((saved) => saved.id === recoveryId)
  if (!entry) return null
  const copilot = await readContent(storage, recoveryId)
  if (!copilot) throw new Error('The content of this earlier version is missing or damaged')
  return { ...summaryOf(entry), copilot }
}

/**
 * The content first, then the index: an entry never names content that was not written. Nothing is ever
 * dropped here; only the user deletes earlier versions.
 */
export async function saveRecovery(
  storage: CopilotSyncStorage,
  copilot: CopilotDetail,
  { id, reason, savedAt }: { id: string; reason: WriteReason; savedAt: number }
): Promise<void> {
  const index = await writableIndex(storage)
  const hash = deriveId([stable(copilot)])
  const last = index
    .filter(isIndexEntry)
    .filter((saved) => saved.copilotId === copilot.id)
    .at(-1)
  // A write tried again keeps the same content only once, and puts it back if it has been lost.
  if (last?.hash === hash) {
    if (!(await readContent(storage, last.id))) {
      await storage.setBlob(recoveryBlobKey(last.id), JSON.stringify(copilot))
    }
    return
  }
  await storage.setBlob(recoveryBlobKey(id), JSON.stringify(copilot))
  const entry: RecoveryIndexEntry = {
    id,
    copilotId: copilot.id,
    name: copilot.name,
    reason,
    savedAt,
    hash,
    pictureKeys: collectGlobalResourceReferences(undefined, [copilot]).map((reference) => reference.storageKey),
  }
  await storage.setItemNow(StorageKey.CopilotSyncRecovery, [...index, entry])
}

/** The index first, then the content. */
export async function removeRecovery(storage: CopilotSyncStorage, recoveryId: string): Promise<void> {
  const index = await readStoredIndex(storage)
  const next = index.filter((saved) => !(isObject(saved) && saved.id === recoveryId))
  if (next.length === index.length) return
  await storage.setItemNow(StorageKey.CopilotSyncRecovery, next)
  // Content left behind takes space only.
  await storage.delBlob(recoveryBlobKey(recoveryId)).catch(() => undefined)
}

/**
 * Before a backup import replaces the list: keeps what the import changes, then forgets every version, so
 * that the imported characters do not look like the newest edit. Damaged entries do not stop an import.
 */
export async function resetCopilotSyncForImport(
  storage: CopilotSyncStorage,
  { current, imported, now, newId }: { current: unknown; imported: unknown; now: number; newId: () => string }
): Promise<void> {
  const state = await readSyncState(storage)
  const before = readableEntries(current)
  const incoming = new Map(readableEntries(imported).map((copilot) => [copilot.id, copilot]))

  for (const copilot of before) {
    const next = incoming.get(copilot.id)
    if (!state.records.has(copilot.id) || (next && sameDefinition(copilot, next))) continue
    await saveRecovery(storage, copilot, { id: newId(), reason: 'import-reset', savedAt: now })
  }

  let marks = 0
  // A mark left over for a character that is here now or comes back would later count as a deletion.
  for (const id of [...before.map((copilot) => copilot.id), ...incoming.keys()]) {
    if (state.deleted.delete(id)) marks += 1
  }
  // The imported ones too: without a record an old copy would get the version its content had before.
  for (const id of [...state.records.keys(), ...incoming.keys()]) state.records.set(id, RESET)
  if (marks || state.records.size) await writeSyncState(storage, state)
}
