/**
 * Version history of one chat for LAN sync: the record, commit, compare, take and unite.
 * Rules: docs/technical/lan-sync-design.md, "Detecting a clash".
 *
 * Pure: no storage, network, clock or randomness. Results are plans; the storage layer executes them.
 */
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import { z } from 'zod'

export const VERSION_RECORD_FORMAT = 1
export const VERSION_RECORD_LIMITS = {
  idLength: 128,
  hashLength: 256,
  heads: 64,
  history: 200_000,
  merged: 200_000,
} as const

export interface VersionRecord {
  format: typeof VERSION_RECORD_FORMAT
  /** Version ids that all stand for the current content. */
  heads: string[]
  /** Version ids the current content supersedes. Never overlaps heads. */
  history: string[]
  /** Fingerprint of the content at this version; null means the chat was deleted. */
  hash: string | null
  /** Set on conflict copies: heads of the original chat that had already been merged against this copy. */
  merged: string[]
}

/** Left behind by a backup import: ancestry is forgotten and the next commit starts a new line. Never sent. */
export interface ResetRecord {
  format: typeof VERSION_RECORD_FORMAT
  reset: true
}

export type StoredVersionRecord = VersionRecord | ResetRecord

/** What the storage layer read, in one consistent read. */
export interface ChatState {
  chatId: string
  /** Fingerprint of the content now; null if there is no content. */
  hash: string | null
  record: StoredVersionRecord | null
}

export type WriteReason =
  | 'commit'
  | 'take'
  | 'unite'
  | 'copy-created'
  | 'copy-moved-forward'
  | 'copy-merged'
  | 'clash-settled'
  | 'import-parent'
  | 'import-reset'

/**
 * One atomic unit: record, content and recovery entry of one chat are written together or not at all,
 * and only if the chat still matches `expect`. If it does not, drop the rest of the plan and plan again.
 */
export interface ChatWrite {
  chatId: string
  reason: WriteReason
  expect: { hash: string | null; record: StoredVersionRecord | null }
  record: StoredVersionRecord
  /** 'incoming' is the content that came with the other side's record (or the imported file). */
  content: 'keep' | 'incoming' | 'delete'
  /** Keep the current content in the recovery list, in the same atomic unit. */
  saveRecovery: boolean
}

export type IdGenerator = () => string

const versionId = z.string().min(1).max(VERSION_RECORD_LIMITS.idLength)

const idSet = (max: number) =>
  z
    .array(versionId)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate version id')

const versionRecordSchema = z
  .strictObject({
    format: z.literal(VERSION_RECORD_FORMAT),
    heads: idSet(VERSION_RECORD_LIMITS.heads).min(1),
    history: idSet(VERSION_RECORD_LIMITS.history),
    hash: z.string().min(1).max(VERSION_RECORD_LIMITS.hashLength).nullable(),
    merged: idSet(VERSION_RECORD_LIMITS.merged),
  })
  .refine((record) => {
    const history = new Set(record.history)
    return !record.heads.some((id) => history.has(id))
  }, 'heads and history overlap')

const storedVersionRecordSchema = z.union([
  versionRecordSchema,
  z.strictObject({ format: z.literal(VERSION_RECORD_FORMAT), reset: z.literal(true) }),
])

export type ParseResult<T> = { ok: true; record: T } | { ok: false; reason: string }

function parseWith<T>(schema: z.ZodType<T>, input: unknown): ParseResult<T> {
  const result = schema.safeParse(input)
  return result.success
    ? { ok: true, record: result.data }
    : { ok: false, reason: result.error.issues.map((issue) => issue.message).join('; ') }
}

/** For records from another device. Rejects, never repairs. */
export const parseVersionRecord = (input: unknown): ParseResult<VersionRecord> => parseWith(versionRecordSchema, input)

/** For records read from local storage, which may also be a reset record. */
export const parseStoredVersionRecord = (input: unknown): ParseResult<StoredVersionRecord> =>
  parseWith(storedVersionRecordSchema, input)

export const isVersioned = (record: StoredVersionRecord | null): record is VersionRecord =>
  record !== null && !('reset' in record)

export const unionIds = (...lists: (readonly string[])[]): string[] => [...new Set(lists.flat())].sort()

export const withoutIds = (ids: readonly string[], remove: readonly string[]): string[] => {
  const removed = new Set(remove)
  return ids.filter((id) => !removed.has(id))
}

export const sharesId = (a: readonly string[], b: readonly string[]): boolean => {
  const set = new Set(b)
  return a.some((id) => set.has(id))
}

/** 128 bits over a JSON array, so no two different inputs encode to the same bytes. */
export const deriveId = (parts: readonly unknown[]): string =>
  bytesToHex(sha256(utf8ToBytes(JSON.stringify(parts)))).slice(0, 32)

/** Builds a record in canonical form: sorted ids, heads taken out of history. */
export function buildRecord(
  heads: readonly string[],
  history: readonly string[],
  hash: string | null,
  merged: readonly string[]
): VersionRecord {
  return {
    format: VERSION_RECORD_FORMAT,
    heads: unionIds(heads),
    history: withoutIds(unionIds(history), heads),
    hash,
    merged: unionIds(merged),
  }
}

/** A write that replaces the chat's record, and its content if `hash` differs from the current one. */
export function buildWrite(chat: ChatState, reason: WriteReason, record: VersionRecord): ChatWrite {
  const changed = record.hash !== chat.hash
  return {
    chatId: chat.chatId,
    reason,
    expect: { hash: chat.hash, record: chat.record },
    record,
    content: !changed ? 'keep' : record.hash === null ? 'delete' : 'incoming',
    saveRecovery: changed && chat.hash !== null,
  }
}

export type CommitResult =
  | { status: 'absent' }
  | { status: 'unchanged'; record: VersionRecord }
  | { status: 'new'; record: VersionRecord; write: ChatWrite }

/**
 * Gives changed content a new version. Reading the content, hashing it and applying the write are one atomic unit.
 * The first version's id is derived from the content, so clones and old backups taken before any commit agree.
 */
export function commitVersion(chat: ChatState, newId: IdGenerator): CommitResult {
  const { record, hash, chatId } = chat
  if (record === null && hash === null) {
    return { status: 'absent' }
  }
  if (isVersioned(record) && record.hash === hash) {
    return { status: 'unchanged', record }
  }
  const id = record === null ? `f:${deriveId(['first', chatId, hash])}` : newId()
  const previous = isVersioned(record) ? record : null
  const next = buildRecord([id], previous ? [...previous.history, ...previous.heads] : [], hash, previous?.merged ?? [])
  return { status: 'new', record: next, write: buildWrite(chat, 'commit', next) }
}

export interface Comparison {
  /** ahead: the other side takes mine. behind: I take theirs. same: join the histories. */
  relation: 'ahead' | 'behind' | 'same' | 'clash'
  /** Heads of each side that the other has not superseded. */
  mineOnly: string[]
  theirsOnly: string[]
}

export function compareVersions(mine: VersionRecord | null, theirs: VersionRecord): Comparison {
  if (!mine) {
    return { relation: 'behind', mineOnly: [], theirsOnly: theirs.heads }
  }
  const mineOnly = withoutIds(mine.heads, theirs.history)
  const theirsOnly = withoutIds(theirs.heads, mine.history)
  let relation: Comparison['relation']
  if (mineOnly.length && !theirsOnly.length) {
    relation = 'ahead'
  } else if (theirsOnly.length && !mineOnly.length) {
    relation = 'behind'
  } else {
    relation = sharesId(mine.heads, theirs.heads) || mine.hash === theirs.hash ? 'same' : 'clash'
  }
  return { relation, mineOnly, theirsOnly }
}

/** I am behind: their content replaces mine. `chat` must already be committed. */
export function planTake(chat: ChatState, theirs: VersionRecord): ChatWrite {
  const mine = isVersioned(chat.record) ? chat.record : null
  const { theirsOnly } = compareVersions(mine, theirs)
  const record = buildRecord(
    theirsOnly.length ? theirsOnly : theirs.heads,
    [...theirs.history, ...(mine?.history ?? []), ...(mine?.heads ?? [])],
    theirs.hash,
    [...(mine?.merged ?? []), ...theirs.merged]
  )
  return buildWrite(chat, 'take', record)
}

/** Same version or same content: join the histories and keep my content. `chat` must already be committed. */
export function planUnite(chat: ChatState, theirs: VersionRecord): ChatWrite {
  const mine = chat.record
  if (!isVersioned(mine)) {
    throw new Error('planUnite needs a committed chat')
  }
  const { mineOnly, theirsOnly } = compareVersions(mine, theirs)
  const open = unionIds(mineOnly, theirsOnly)
  const record = buildRecord(
    open.length ? open : unionIds(mine.heads, theirs.heads),
    [...mine.history, ...theirs.history],
    mine.hash,
    [...mine.merged, ...theirs.merged]
  )
  return buildWrite(chat, 'unite', record)
}
