/**
 * The messages of one sync. The phone asks and the PC answers; every request can be repeated.
 * Transport-independent: a message is a JSON value. The transport must also limit its size in bytes,
 * because what arrives here has already been parsed.
 */
import { z } from 'zod'
import { CONTENT_FINGERPRINT_VERSION } from '../content-fingerprint'
import { parseVersionRecord, VERSION_RECORD_LIMITS, type VersionRecord } from '../version-record'

export const SYNC_PROTOCOL = 1

export interface SyncLimits {
  /** Chats in one heads exchange. */
  chats: number
  /** Objects, arrays and values in one chat. */
  nodes: number
  /** Characters of all strings and keys in one chat. */
  chars: number
  depth: number
}

export const DEFAULT_SYNC_LIMITS: SyncLimits = {
  chats: 20_000,
  nodes: 3_000_000,
  chars: 64 * 1024 * 1024,
  depth: 200,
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
  /** Attachments are not transferred yet. */
  | 'attachments'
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
  /** The whole chat without device-only fields. Null for a deleted chat, or when `withheld` says why. */
  content: unknown
  withheld?: 'same' | 'attachments' | 'local-path'
}

export type SyncRequest =
  | { type: 'heads' }
  /** The full record of one chat, to tell whether a deletion would really be applied. */
  | { type: 'record'; chatId: string }
  | { type: 'chat'; chatId: string; allowDelete: boolean; mine: SyncChatPayload | null }

export type SyncResponse =
  | { type: 'heads'; chats: SyncHead[]; skipped: SyncSkip[] }
  | { type: 'record'; chatId: string; record: VersionRecord | null; skipped: SyncSkip[] }
  | {
      type: 'chat'
      chatId: string
      /** Conflict copies first: apply in this order. */
      chats: SyncChatPayload[]
      /** Chats whose content the PC changed or deleted while handling this request. */
      changed: string[]
      deleted: string[]
      copies: string[]
      skipped: SyncSkip[]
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
  withheld: z.enum(['same', 'attachments', 'local-path']).optional(),
})

const version = { protocol: z.literal(SYNC_PROTOCOL), fingerprint: z.literal(CONTENT_FINGERPRINT_VERSION) }

const requestSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...version, type: z.literal('heads') }),
  z.strictObject({ ...version, type: z.literal('record'), chatId }),
  z.strictObject({
    ...version,
    type: z.literal('chat'),
    chatId,
    allowDelete: z.boolean(),
    mine: payload.nullable(),
  }),
])

function responseSchema(limits: SyncLimits) {
  const skipped = z.array(z.strictObject({ chatId, reason: z.enum(SKIP_REASONS) })).max(limits.chats)
  const ids = z.array(chatId).max(1_000)
  return z.discriminatedUnion('type', [
    z.strictObject({
      ...version,
      type: z.literal('heads'),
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
    z.strictObject({ ...version, type: z.literal('record'), chatId, record: versionRecord.nullable(), skipped }),
    z.strictObject({
      ...version,
      type: z.literal('chat'),
      chatId,
      chats: z.array(payload).max(16),
      changed: ids,
      deleted: ids,
      copies: ids,
      skipped,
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
