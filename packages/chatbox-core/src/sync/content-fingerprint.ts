import { forkTailStartIndex } from '@shared/session/message-forks'
import { migrateMessage } from '@shared/utils/message'
import { normalizeSessionV1 } from '../session/session-tree/normalize'
import type { Message, Session } from '../types/session'
import { CanonicalHasher } from './content-fingerprint-encoding'
import {
  EXCLUDED_COMPACTION_POINT_FIELDS,
  EXCLUDED_FILE_FIELDS,
  EXCLUDED_FORK_FIELDS,
  EXCLUDED_FORK_LIST_FIELDS,
  EXCLUDED_LINK_FIELDS,
  EXCLUDED_MESSAGE_FIELDS,
  EXCLUDED_PART_FIELDS,
  EXCLUDED_PICTURE_FIELDS,
  EXCLUDED_SESSION_FIELDS,
  EXCLUDED_SETTINGS_FIELDS,
  EXCLUDED_THREAD_FIELDS,
  FALSE_IS_ABSENT_FIELDS,
  STORAGE_KEY_FIELDS,
} from './content-fingerprint-fields'

export const CONTENT_FINGERPRINT_VERSION = 'v1'

/** Returns the content hash of a stored blob, or nothing when it is not known yet. */
export type ContentHashResolver = (storageKey: string) => string | null | undefined

export type ContentFingerprintResult =
  | { ok: true; fingerprint: string }
  /** Some attachment has no content hash yet, so the chat cannot be fingerprinted yet. */
  | { ok: false; reason: 'unresolved-attachments'; storageKeys: string[] }
  /** The session is damaged in a way the app's own normalisation cannot read. */
  | { ok: false; reason: 'invalid-session'; detail: string }

type Fields = Record<string, unknown>
type Forks = NonNullable<Session['messageForksHash']>

interface Context {
  resolve: ContentHashResolver
  unresolved: Set<string>
  forks: Forks
}

/**
 * A stable fingerprint of what the user would miss in a chat. It does not depend
 * on object key order, the selected branch, the selected thread or the storage
 * the chat was read from. See docs/technical/lan-sync-fingerprint.md.
 *
 * Pass the whole session, as the repository loads it.
 */
export function fingerprintSessionContent(session: Session, resolve: ContentHashResolver): ContentFingerprintResult {
  try {
    const normalized = normalizeSessionV1(migrateLegacyMessages(session))
    if (!normalized.ok) return { ok: false, reason: 'invalid-session', detail: normalized.reason }
    const chat = normalized.session
    const {
      messages,
      threads = [],
      threadName,
      messageForksHash: forks = {},
      compactionPoints,
      settings,
      ...header
    } = chat
    const context: Context = { resolve, unresolved: new Set(), forks }

    // Threads are hashed one by one and sorted: switching threads reorders them.
    const conversations: string[] = []
    const addConversation = (name: unknown, list: Message[], points: unknown, extra: Fields) => {
      const info: Fields = { ...extra }
      // Archiving an unnamed thread gives it the chat's name.
      if (typeof name === 'string' && name !== '' && name !== chat.name) info.name = name
      if (Array.isArray(points) && points.length > 0) {
        info.compactionPoints = points.map((point) => without(point, EXCLUDED_COMPACTION_POINT_FIELDS))
      }
      if (list.length === 0 && Object.keys(info).length === 0) return
      const hasher = new CanonicalHasher()
      hasher.value(info)
      writeMessages(hasher, list, context)
      conversations.push(hasher.digestHex())
    }
    addConversation(threadName, messages, compactionPoints, {})
    for (const thread of threads) {
      const { name, messages: list, compactionPoints: points, ...extra } = thread
      addConversation(name, list, points, without(extra, EXCLUDED_THREAD_FIELDS))
    }
    conversations.sort()

    const hasher = new CanonicalHasher()
    hasher.value(canonicalHeader(header, settings, context))
    hasher.count(conversations.length)
    for (const digest of conversations) hasher.value(digest)
    const digest = hasher.digestHex()

    if (context.unresolved.size > 0) {
      return { ok: false, reason: 'unresolved-attachments', storageKeys: [...context.unresolved].sort() }
    }
    return { ok: true, fingerprint: `${CONTENT_FINGERPRINT_VERSION}:${digest}` }
  } catch (error) {
    return { ok: false, reason: 'invalid-session', detail: error instanceof Error ? error.message : String(error) }
  }
}

/** Chats that never passed through row storage may still hold `content` instead of parts. */
function migrateLegacyMessages(session: Session): Session {
  const list = (messages: Message[]) =>
    messages.map((message) => (message.contentParts?.length ? message : migrateMessage(message)))
  return {
    ...session,
    messages: list(session.messages),
    ...(session.threads
      ? { threads: session.threads.map((thread) => ({ ...thread, messages: list(thread.messages) })) }
      : {}),
    ...(session.messageForksHash
      ? {
          messageForksHash: Object.fromEntries(
            Object.entries(session.messageForksHash).map(([id, fork]) => [
              id,
              { ...fork, lists: fork.lists.map((branch) => ({ ...branch, messages: list(branch.messages) })) },
            ])
          ),
        }
      : {}),
  }
}

function canonicalHeader(header: object, settings: Session['settings'], context: Context): Fields {
  const result: Fields = {}
  for (const [key, value] of Object.entries(header)) {
    // Removing an avatar or background stores `null`.
    if (EXCLUDED_SESSION_FIELDS.has(key) || value === null || isFalseFlag(key, value)) continue
    result[key] = value
  }
  if (result.assistantAvatarKey !== undefined) {
    result.assistantAvatarKey = contentHash(result.assistantAvatarKey, context)
  }
  if (result.backgroundImage !== undefined) {
    result.backgroundImage = canonicalRecord(result.backgroundImage as object, new Set(), context)
  }
  if (settings) {
    const kept = without(settings, EXCLUDED_SETTINGS_FIELDS)
    if (Object.values(kept).some((value) => value !== undefined)) result.settings = kept
  }
  return result
}

/**
 * Writes a conversation as the tree of its branches. The selected branch lives
 * after the pivot in `messages` and the others in the fork's lists; both are put
 * back in list order, so which one is selected does not show. Empty branches
 * hold nothing, and a single remaining branch is written as plain messages.
 */
function writeMessages(hasher: CanonicalHasher, root: Message[], context: Context): void {
  // An explicit stack, because branches can nest very deeply.
  const pending: Array<{ messages: Message[] } | { branch: Fields } | 'end'> = ['end', { messages: root }]
  while (pending.length > 0) {
    const task = pending.pop()
    if (task === undefined) break
    if (task === 'end') {
      hasher.tag('E')
      continue
    }
    if ('branch' in task) {
      hasher.tag('B')
      hasher.value(task.branch)
      continue
    }
    let messages = task.messages
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      hasher.tag('M')
      hasher.value(canonicalMessage(message, context))
      const fork = Object.hasOwn(context.forks, message.id) ? context.forks[message.id] : undefined
      if (!fork) continue

      const tailStart = forkTailStartIndex(messages, index)
      // Summaries after the pivot belong to every branch.
      for (let summary = index + 1; summary < tailStart; summary += 1) {
        hasher.tag('M')
        hasher.value(canonicalMessage(messages[summary], context))
      }
      const { lists, ...forkFields } = fork
      const branches = lists
        .map((list, position) => {
          const { messages: saved, ...fields } = list
          return {
            messages: position === fork.position ? messages.slice(tailStart) : saved,
            fields: without(fields, EXCLUDED_FORK_LIST_FIELDS),
          }
        })
        .filter((branch) => branch.messages.length > 0 || Object.keys(branch.fields).length > 0)
      const extra = without(forkFields, EXCLUDED_FORK_FIELDS)

      if (branches.length <= 1 && Object.keys(extra).length === 0 && !hasFields(branches[0]?.fields)) {
        messages = branches[0]?.messages ?? []
        index = -1
        continue
      }
      hasher.tag('K')
      hasher.value(extra)
      hasher.count(branches.length)
      for (let branch = branches.length - 1; branch >= 0; branch -= 1) {
        pending.push('end', { messages: branches[branch].messages }, { branch: branches[branch].fields })
      }
      break
    }
  }
}

function canonicalMessage(message: Message, context: Context): Fields {
  const result: Fields = {}
  for (const [key, value] of Object.entries(message as Fields)) {
    if (EXCLUDED_MESSAGE_FIELDS.has(key) || value === undefined || isFalseFlag(key, value)) continue
    if (key === 'errorExtra' && value !== null && Object.keys(value as object).length === 0) continue
    if (key === 'contentParts') {
      result[key] = (value as Message['contentParts']).map((part) =>
        canonicalRecord(part, EXCLUDED_PART_FIELDS[part.type] ?? new Set(), context)
      )
    } else if (key === 'files' || key === 'compactedFiles') {
      addList(result, key, value, EXCLUDED_FILE_FIELDS, context)
    } else if (key === 'links' || key === 'compactedLinks') {
      addList(result, key, value, EXCLUDED_LINK_FIELDS, context)
    } else if (key === 'pictures') {
      addList(result, key, value, EXCLUDED_PICTURE_FIELDS, context)
    } else {
      result[key] = value
    }
  }
  return result
}

function addList(target: Fields, key: string, value: unknown, excluded: ReadonlySet<string>, context: Context): void {
  if (!Array.isArray(value)) {
    if (value !== null) target[key] = value
    return
  }
  if (value.length > 0) target[key] = value.map((item) => canonicalRecord(item, excluded, context))
}

/** Drops excluded fields and replaces blob keys. Nested values are left as they are. */
function canonicalRecord(record: object, excluded: ReadonlySet<string>, context: Context): Fields {
  const result: Fields = {}
  for (const [key, value] of Object.entries(record)) {
    if (excluded.has(key) || value === undefined) continue
    if (!STORAGE_KEY_FIELDS.has(key)) result[key] = value
    // Remote pictures migrated from older versions have an empty key.
    else if (value !== '' && value !== null) result[key] = contentHash(value, context)
  }
  return result
}

function contentHash(storageKey: unknown, context: Context): string {
  const key = String(storageKey)
  const hash = context.resolve(key)
  if (hash) return hash
  context.unresolved.add(key)
  return ''
}

function without(record: object, excluded: ReadonlySet<string>): Fields {
  return Object.fromEntries(Object.entries(record).filter(([key, value]) => !excluded.has(key) && value !== undefined))
}

function isFalseFlag(key: string, value: unknown): boolean {
  return value === false && FALSE_IS_ABSENT_FIELDS.has(key)
}

function hasFields(fields: Fields | undefined): boolean {
  return fields !== undefined && Object.keys(fields).length > 0
}
