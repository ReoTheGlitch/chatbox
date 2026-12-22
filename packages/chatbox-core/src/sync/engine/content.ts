/** Chat content on its way out of this device or into it. */
import { z } from 'zod'
import { convertLegacyTreeToRowFormat, legacyActiveThreadId } from '../../application/session/compatibility/row-format'
import type { SessionRowSnapshot, SessionRows } from '../../ports/session-row-store'
import { decodeSessionTree } from '../../session/session-tree/decode'
import { encodeSessionTree } from '../../session/session-tree/encode'
import type { SessionRecordV2 } from '../../session/session-tree/types'
import type { Message, Session } from '../../types/session'
import { cloneValue } from '../../utils/clone-value'
import { type ContentHashResolver, fingerprintSessionContent } from '../content-fingerprint'
import { keepDeviceOnlyFields } from '../content-fingerprint-device'
import { STORAGE_KEY_FIELDS } from '../content-fingerprint-fields'
import { blobKind, parseSyncBlobKey, syncBlobKey } from './blobs'
import type { SyncLimits, SyncSkipReason } from './protocol'

/** Skips one chat. Carries a reason only, never chat text. */
export class SyncSkipChat extends Error {
  readonly name = 'SyncSkipChat'

  constructor(
    readonly reason: SyncSkipReason,
    readonly chatId: string,
    /** The device at fault, if not the one that found it. */
    readonly side?: 'phone' | 'pc'
  ) {
    super(`Chat skipped by sync: ${reason}`)
  }
}

export function decodeSnapshot(snapshot: SessionRowSnapshot): Session | null {
  try {
    const decoded = decodeSessionTree({
      session: snapshot.record,
      threads: snapshot.rows.threads,
      messages: snapshot.rows.messages,
    })
    return decoded.ok ? decoded.session : null
  } catch {
    return null
  }
}

/** The blob keys the fingerprint of this chat depends on. */
export function blobKeys(session: Session): string[] | null {
  const keys = new Set<string>()
  const result = fingerprintSessionContent(session, (key) => {
    keys.add(key)
    return 'x'
  })
  return result.ok ? [...keys] : null
}

const allLists = (session: Session): Message[][] => [
  session.messages,
  ...(session.threads ?? []).map((thread) => thread.messages),
  ...Object.values(session.messageForksHash ?? {}).flatMap((fork) => fork.lists.map((list) => list.messages)),
]

/** Progress state of the sending device; a stale flag would make the receiver think a reply is being written. */
function dropProgress(session: Session): Session {
  const copy = cloneValue(session) as Session
  for (const list of allLists(copy)) {
    for (const message of list) {
      delete message.generating
      delete message.status
    }
  }
  return copy
}

type Fields = Record<string, unknown>

const records = (list: unknown): Fields[] =>
  Array.isArray(list) ? list.filter((item): item is Fields => typeof item === 'object' && item !== null) : []

/**
 * Every field that names a blob, in all lists, also those the fingerprint does not reach. Empty fields are
 * passed over.
 */
function forEachKey(session: Session, visit: (record: Fields, field: string, key: unknown) => void): void {
  const fields = (record: Fields, names: Iterable<string>) => {
    for (const name of names) {
      const key = record[name]
      if (key !== undefined && key !== null && key !== '') visit(record, name, key)
    }
  }
  fields(session as Fields, ['assistantAvatarKey'])
  for (const record of records([session.backgroundImage])) fields(record, STORAGE_KEY_FIELDS)
  for (const list of allLists(session)) {
    for (const message of list as unknown as Fields[]) {
      for (const name of ['contentParts', 'files', 'compactedFiles', 'links', 'compactedLinks', 'pictures']) {
        for (const record of records(message[name])) fields(record, STORAGE_KEY_FIELDS)
      }
    }
  }
}

/** The `id` of an attachment copies its key, which can hold a path. */
function nameAttachments(session: Session): void {
  for (const list of allLists(session)) {
    for (const message of list) {
      for (const file of [...records(message.files), ...records(message.compactedFiles)]) {
        file.id = file.storageKey || file.rawStorageKey || file.name
      }
      for (const link of [...records(message.links), ...records(message.compactedLinks)]) link.id = link.url
    }
  }
}

/** The hash a travelling key names. */
const travellingHash: ContentHashResolver = (key) => parseSyncBlobKey(key)?.hash

/** `session` with each key replaced; a key without a replacement is emptied. */
export function withKeys(session: Session, replace: (key: string) => string | undefined): Session {
  const copy = cloneValue(session) as Session
  forEachKey(copy, (record, field, key) => {
    record[field] = replace(String(key)) ?? ''
  })
  nameAttachments(copy)
  return copy
}

export type OutgoingContent = { content: Session } | { withheld: 'local-path' }

/**
 * What may leave this device: no permissions, local paths, prompt snapshots or storage keys of this device.
 * `hash` is the chat's fingerprint, which the result must still have.
 */
export function outgoingContent(session: Session, resolve: ContentHashResolver, hash: string): OutgoingContent {
  if (blobKeys(session)?.some((key) => key.startsWith('local:'))) return { withheld: 'local-path' }
  const kept = dropProgress(keepDeviceOnlyFields(session, null, { incoming: resolve, current: resolve }))
  const content = withKeys(kept, (key) => {
    const found = resolve(key)
    return found ? syncBlobKey(blobKind(key), found) : undefined
  })
  const fingerprint = fingerprintSessionContent(content, travellingHash)
  if (!fingerprint.ok || fingerprint.fingerprint !== hash) throw new SyncSkipChat('hash-mismatch', session.id)
  return { content }
}

/** Walks without recursion, before anything recursive sees the value. */
export function withinLimits(value: unknown, limits: SyncLimits): boolean {
  const pending: Array<[unknown, number]> = [[value, 0]]
  let nodes = 0
  let chars = 0
  while (pending.length > 0) {
    const [item, depth] = pending.pop() as [unknown, number]
    nodes += 1
    if (typeof item === 'string') chars += item.length
    else if (typeof item === 'object' && item !== null) {
      if (depth >= limits.depth) return false
      const entries: [string, unknown][] = Object.entries(item)
      if (nodes + pending.length + entries.length > limits.nodes) return false
      for (const [key, child] of entries) {
        if (key === '__proto__') return false
        if (!Array.isArray(item)) chars += key.length
        pending.push([child, depth + 1])
      }
    } else if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint') return false
    if (nodes > limits.nodes || chars > limits.chars) return false
  }
  return true
}

// Loose on purpose: a field from a newer app is part of the content and has to be kept.
const message = z.looseObject({
  id: z.string().min(1),
  role: z.string(),
  contentParts: z.array(z.looseObject({ type: z.string() })).optional(),
  files: z.array(z.looseObject({})).optional(),
  links: z.array(z.looseObject({})).optional(),
})
const messages = z.array(message)
const compactionPoints = z.array(z.looseObject({ summaryMessageId: z.string(), boundaryMessageId: z.string() }))
const sessionShape = z.looseObject({
  id: z.string(),
  name: z.string(),
  settings: z.looseObject({}).optional(),
  messages,
  threads: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        name: z.string(),
        createdAt: z.number(),
        messages,
        compactionPoints: compactionPoints.optional(),
      })
    )
    .optional(),
  messageForksHash: z
    .record(
      z.string(),
      z.looseObject({
        position: z.number(),
        createdAt: z.number(),
        lists: z.array(z.looseObject({ id: z.string(), messages })),
      })
    )
    .optional(),
  compactionPoints: compactionPoints.optional(),
})

/** Refuses a chat from another device; never repairs it. */
export function checkIncomingContent(input: unknown, chatId: string, hash: string, limits: SyncLimits): Session {
  const refuse = (reason: SyncSkipReason) => new SyncSkipChat(reason, chatId)
  if (!withinLimits(input, limits) || !sessionShape.safeParse(input).success) throw refuse('invalid-content')
  // The original value, not zod's copy.
  const session = input as Session
  if (session.id !== chatId) throw refuse('id-mismatch')
  const foreign: string[] = []
  forEachKey(session, (_record, _field, key) => {
    if (typeof key !== 'string' || !parseSyncBlobKey(key)) foreign.push(String(key))
  })
  if (foreign.some((key) => key.startsWith('local:'))) throw refuse('local-path')
  if (foreign.length || !blobKeys(session)) throw refuse('invalid-content')
  const fingerprint = fingerprintSessionContent(session, travellingHash)
  if (!fingerprint.ok || fingerprint.fingerprint !== hash) throw refuse('hash-mismatch')
  return session
}

export interface SyncReplacement {
  session: SessionRecordV2
  rows: SessionRows
}

/** The rows that store `incoming` as chat `chatId`, keeping this device's own fields from `current`. */
export function buildReplacement(
  chatId: string,
  incoming: Session,
  current: Session | null,
  currentThreadId: string | undefined,
  hash: string,
  resolve: ContentHashResolver
): SyncReplacement {
  const refuse = new SyncSkipChat('invalid-content', chatId)
  const session = keepDeviceOnlyFields(dropProgress({ ...incoming, id: chatId }), current, {
    incoming: resolve,
    current: resolve,
  })
  const taken = new Set(session.threads?.map((thread) => thread.id))
  const activeThreadId =
    currentThreadId && !taken.has(currentThreadId) ? currentThreadId : legacyActiveThreadId(session)
  let result: SyncReplacement
  try {
    const encoded = encodeSessionTree(session, { activeThreadId, now: 0 })
    if (!encoded.ok) throw refuse
    const tree = convertLegacyTreeToRowFormat(encoded.tree, encoded.normalized.messageForksHash)
    result = { session: tree.session, rows: { sessionId: chatId, threads: tree.threads, messages: tree.messages } }
  } catch {
    throw refuse
  }
  // What will be read back must be what the record's hash describes.
  const stored = decodeSnapshot({ record: result.session, rows: result.rows, revision: 1 })
  const fingerprint = stored && fingerprintSessionContent(stored, resolve)
  if (!fingerprint?.ok || fingerprint.fingerprint !== hash) throw new SyncSkipChat('hash-mismatch', chatId)
  return result
}
