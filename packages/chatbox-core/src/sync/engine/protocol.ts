/**
 * The messages of one sync. The phone asks and the PC answers; every request can be repeated.
 * Transport-independent: a message is a JSON value. The transport must also limit its size in bytes,
 * because what arrives here has already been parsed.
 */
import { z } from 'zod'
import { CONTENT_FINGERPRINT_VERSION } from '../content-fingerprint'
import {
  type CommonLayout,
  commonLayoutSchema,
  type Filing,
  type FolderLayout,
  filingSchema,
  folderLayoutSchema,
  folderSetShape,
  MAX_FILINGS,
  type SyncFolder,
} from '../folder-layout'
import { parseVersionRecord, VERSION_RECORD_LIMITS, type VersionRecord } from '../version-record'
import { BLOB_HASH_PATTERN, type SyncBlobKind } from './blobs'

export const SYNC_PROTOCOL = 5

/** What a `heads`, `record` or `chat` message is about. Chats keep their field names for both. */
export type SyncKind = 'chat' | 'character'

/** Hashes in one `blobs` request. */
export const MAX_BLOB_HASHES = 1_000
/** UTF-16 units of a file in one message. */
export const MAX_PIECE_CHARS = 1_000_000

export interface SyncLimits {
  /** Chats in one heads exchange. */
  chats: number
  /** Objects, arrays and values in one chat. */
  nodes: number
  /** Characters of all strings and keys in one chat. */
  chars: number
  depth: number
  /** UTF-16 units of one picture or file. */
  blobChars: number
  /** UTF-16 units of all files the PC keeps in memory while phones fetch them. */
  servingChars: number
  /** UTF-16 units sent in one piece; at most `MAX_PIECE_CHARS`. */
  pieceChars: number
}

export const DEFAULT_SYNC_LIMITS: SyncLimits = {
  chats: 20_000,
  nodes: 3_000_000,
  chars: 64 * 1024 * 1024,
  depth: 200,
  blobChars: 128 * 1024 * 1024,
  pieceChars: MAX_PIECE_CHARS,
  servingChars: 200 * 1024 * 1024,
}

export type SyncSkipReason =
  | 'busy:generating'
  | 'busy:queued'
  | 'busy:editing'
  | 'busy:awaiting-approval'
  | 'busy:unmigrated'
  | 'busy:locked'
  /** No rows, no deletion marker, but the record says there was content. */
  | 'missing'
  | 'corrupt'
  | 'damaged'
  | 'unresolved-attachments'
  /** A picture or file could not be transferred or stored. */
  | 'attachments'
  | 'attachment-too-large'
  /** A storage key starting with `local:`. */
  | 'local-path'
  | 'hash-mismatch'
  | 'id-mismatch'
  | 'invalid-content'
  /** Kept changing while the sync planned it. */
  | 'conflict'
  | 'delete-unconfirmed'
  /** A conflict copy of this chat could not be applied first. */
  | 'copy-first'
  | 'failed'

export const SKIP_REASONS = [
  'busy:generating',
  'busy:queued',
  'busy:editing',
  'busy:awaiting-approval',
  'busy:unmigrated',
  'busy:locked',
  'missing',
  'corrupt',
  'damaged',
  'unresolved-attachments',
  'attachments',
  'attachment-too-large',
  'local-path',
  'hash-mismatch',
  'id-mismatch',
  'invalid-content',
  'conflict',
  'delete-unconfirmed',
  'copy-first',
  'failed',
] as const satisfies readonly SyncSkipReason[]

export interface SyncSkip {
  chatId: string
  reason: SyncSkipReason
}

export interface SyncHead {
  chatId: string
  heads: string[]
  hash: string | null
}

/** One chat as it travels. */
export interface SyncChatPayload {
  chatId: string
  record: VersionRecord
  /** The whole chat without device-only fields, files under travelling keys. Null for a deleted chat, or when `withheld` says why. */
  content: unknown
  /** `attachments`: the phone cannot send a file of this chat. */
  withheld?: 'same' | 'local-path' | 'attachments'
}

export type SyncRequest =
  | { type: 'heads'; kind: SyncKind }
  /** The full record of one chat, to tell whether a deletion would really be applied. */
  | { type: 'record'; kind: SyncKind; chatId: string }
  | { type: 'chat'; kind: SyncKind; chatId: string; allowDelete: boolean; mine: SyncChatPayload | null }
  /** Which of these files does the PC lack? */
  | { type: 'blobs'; hashes: string[] }
  | { type: 'blob-put'; hash: string; kind: SyncBlobKind; total: number; offset: number; data: string }
  | { type: 'blob-get'; hash: string; offset: number }
  /** `common` and `epoch`: what was kept from the last answer. */
  | { type: 'folders'; layout: FolderLayout; common: CommonLayout | null; epoch: string | null }

export type SyncResponse =
  /** `unsupported`: the PC has no store for this kind, so there is nothing to send it. */
  | { type: 'heads'; kind: SyncKind; chats: SyncHead[]; skipped: SyncSkip[]; unsupported?: true }
  | { type: 'record'; kind: SyncKind; chatId: string; record: VersionRecord | null; skipped: SyncSkip[] }
  | {
      type: 'chat'
      kind: SyncKind
      chatId: string
      /** Conflict copies first: apply in this order. */
      chats: SyncChatPayload[]
      /** Chats whose content the PC changed or deleted while handling this request. */
      changed: string[]
      deleted: string[]
      copies: string[]
      skipped: SyncSkip[]
    }
  | { type: 'blobs'; missing: string[] }
  /** `received`: the next offset the PC expects. */
  | { type: 'blob-put'; hash: string; status: 'more' | 'stored' | 'refused'; received: number }
  /** `total` is null if the PC cannot read the file. */
  | { type: 'blob-get'; hash: string; total: number | null; offset: number; data: string }
  | {
      type: 'folders'
      epoch: string
      folders: SyncFolder[]
      /** The new folder of each chat the phone has to move. */
      chats: Filing
      common: CommonLayout
      /** What the PC changed for this request. */
      changedFolders: string[]
      movedChats: string[]
      /** The PC has no store for folders. */
      unsupported?: true
    }
  | { type: 'error'; code: 'incompatible' | 'invalid-request' | 'too-many-chats' | 'failed' }

export type SyncMessage<T> = T & { protocol: typeof SYNC_PROTOCOL; fingerprint: string }

export const envelope = <T extends object>(body: T): SyncMessage<T> => ({
  protocol: SYNC_PROTOCOL,
  fingerprint: CONTENT_FINGERPRINT_VERSION,
  ...body,
})

const chatId = z
  .string()
  .min(1)
  .max(512)
  .refine((id) => id !== '__proto__', 'reserved id')
const hash = z.string().min(1).max(VERSION_RECORD_LIMITS.hashLength).nullable()
const versionRecord = z.unknown().transform((input, context): VersionRecord => {
  const parsed = parseVersionRecord(input)
  if (parsed.ok) return parsed.record
  context.addIssue({ code: 'custom', message: 'invalid version record' })
  return z.NEVER
})

/** `content` is checked separately, chat by chat, so that one bad chat does not refuse the whole message. */
const payload = z.strictObject({
  chatId,
  record: versionRecord,
  content: z.unknown(),
  withheld: z.enum(['same', 'local-path', 'attachments']).optional(),
})

const blobHash = z.string().regex(BLOB_HASH_PATTERN)
const blobHashes = z.array(blobHash).max(MAX_BLOB_HASHES)
const size = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const piece = z.string().max(MAX_PIECE_CHARS)

const version = { protocol: z.literal(SYNC_PROTOCOL), fingerprint: z.literal(CONTENT_FINGERPRINT_VERSION) }

const kind = z.enum(['chat', 'character'])

const requestSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...version, type: z.literal('heads'), kind }),
  z.strictObject({ ...version, type: z.literal('record'), kind, chatId }),
  z.strictObject({
    ...version,
    type: z.literal('chat'),
    kind,
    chatId,
    allowDelete: z.boolean(),
    mine: payload.nullable(),
  }),
  z.strictObject({ ...version, type: z.literal('blobs'), hashes: blobHashes }),
  z.strictObject({
    ...version,
    type: z.literal('blob-put'),
    hash: blobHash,
    kind: z.enum(['picture', 'tool-result', 'file']),
    total: size,
    offset: size,
    data: piece,
  }),
  z.strictObject({ ...version, type: z.literal('blob-get'), hash: blobHash, offset: size }),
  z.strictObject({
    ...version,
    type: z.literal('folders'),
    layout: folderLayoutSchema,
    common: commonLayoutSchema.nullable(),
    epoch: z.string().max(512).nullable(),
  }),
])

function responseSchema(limits: SyncLimits) {
  const skipped = z.array(z.strictObject({ chatId, reason: z.enum(SKIP_REASONS) })).max(limits.chats)
  const ids = z.array(chatId).max(1_000)
  return z.discriminatedUnion('type', [
    z.strictObject({
      ...version,
      type: z.literal('heads'),
      kind,
      unsupported: z.literal(true).optional(),
      chats: z
        .array(
          z.strictObject({
            chatId,
            heads: z.array(z.string().min(1).max(VERSION_RECORD_LIMITS.idLength)).max(VERSION_RECORD_LIMITS.heads),
            hash,
          })
        )
        .max(limits.chats)
        .refine((chats) => new Set(chats.map((chat) => chat.chatId)).size === chats.length, 'duplicate chat id'),
      skipped,
    }),
    z.strictObject({ ...version, type: z.literal('record'), kind, chatId, record: versionRecord.nullable(), skipped }),
    z.strictObject({
      ...version,
      type: z.literal('chat'),
      kind,
      chatId,
      chats: z.array(payload).max(16),
      changed: ids,
      deleted: ids,
      copies: ids,
      skipped,
    }),
    z.strictObject({ ...version, type: z.literal('blobs'), missing: blobHashes }),
    z.strictObject({
      ...version,
      type: z.literal('blob-put'),
      hash: blobHash,
      status: z.enum(['more', 'stored', 'refused']),
      received: size,
    }),
    z.strictObject({
      ...version,
      type: z.literal('blob-get'),
      hash: blobHash,
      total: size.nullable(),
      offset: size,
      data: piece,
    }),
    z.strictObject({
      ...version,
      type: z.literal('folders'),
      epoch: z.string().max(512),
      folders: folderSetShape.folders,
      chats: filingSchema,
      common: commonLayoutSchema,
      changedFolders: z.array(chatId).max(MAX_FILINGS),
      movedChats: z.array(chatId).max(MAX_FILINGS),
      unsupported: z.literal(true).optional(),
    }),
    z.strictObject({
      ...version,
      type: z.literal('error'),
      code: z.enum(['incompatible', 'invalid-request', 'too-many-chats', 'failed']),
    }),
  ])
}

export type ParsedRequest = { ok: true; request: SyncRequest } | { ok: false; code: 'incompatible' | 'invalid-request' }

const otherVersion = (input: unknown): boolean => {
  if (typeof input !== 'object' || input === null) return false
  const { protocol, fingerprint } = input as { protocol?: unknown; fingerprint?: unknown }
  return (
    (typeof protocol === 'number' && protocol !== SYNC_PROTOCOL) ||
    (typeof fingerprint === 'string' && fingerprint !== CONTENT_FINGERPRINT_VERSION)
  )
}

export function parseRequest(input: unknown): ParsedRequest {
  if (otherVersion(input)) return { ok: false, code: 'incompatible' }
  const parsed = requestSchema.safeParse(input)
  return parsed.success ? { ok: true, request: parsed.data as SyncRequest } : { ok: false, code: 'invalid-request' }
}

/** Null if the answer is not one this version understands. */
export function parseResponse(input: unknown, limits: SyncLimits): SyncResponse | null {
  if (otherVersion(input)) return { type: 'error', code: 'incompatible' }
  // Told apart from a malformed answer: the PC's limit can be higher than this device's.
  const { type, chats } = (input ?? {}) as { type?: unknown; chats?: unknown }
  if (type === 'heads' && Array.isArray(chats) && chats.length > limits.chats) {
    return { type: 'error', code: 'too-many-chats' }
  }
  const parsed = responseSchema(limits).safeParse(input)
  return parsed.success ? (parsed.data as SyncResponse) : null
}
