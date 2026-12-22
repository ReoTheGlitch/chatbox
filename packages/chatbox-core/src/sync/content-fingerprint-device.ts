import type { SessionPromptContextSnapshot } from '../types/agent-persona'
import type { Message, MessageFile, MessageLink, Session } from '../types/session'
import type { ContentHashResolver } from './content-fingerprint'
import {
  FILE_FIELD_SPLIT,
  LINK_FIELD_SPLIT,
  SESSION_FIELD_SPLIT,
  SETTINGS_FIELD_SPLIT,
} from './content-fingerprint-device-fields'

/** Blob keys are local, so each side needs its own resolver: equal keys do not prove equal content. */
export interface DeviceContentResolvers {
  incoming: ContentHashResolver
  current: ContentHashResolver
}

type Fields = Record<string, unknown>
type FileList = 'files' | 'compactedFiles'
type LinkList = 'links' | 'compactedLinks'

/**
 * The chat to store when `incoming` replaces `current` (null when the chat is
 * new here). Device-only fields of the other device are dropped and this
 * device's kept, so permissions and local paths never travel. Only excluded
 * fields change: the result has the fingerprint of `incoming`.
 *
 * Neither input is changed; the result shares unchanged values with them.
 */
export function keepDeviceOnlyFields(
  incoming: Session,
  current: Session | null,
  resolvers: DeviceContentResolvers
): Session {
  // Another chat's permissions must not be picked up by mistake.
  const local = current?.id === incoming.id ? current : null
  const localMessages = messagesById(local)
  const snapshots = snapshotsByFirstMessage(local)

  const messages = (list: Message[]) =>
    list.map((message) => mergeMessage(message, localMessages.get(message.id) ?? [], resolvers))

  const result: Session = { ...incoming, messages: messages(incoming.messages) }
  replaceFields(result, local, SESSION_FIELD_SPLIT.deviceOnly)

  const settings: Fields = { ...incoming.settings }
  replaceFields(settings, local?.settings, SETTINGS_FIELD_SPLIT.deviceOnly)
  // The snapshot belongs to a conversation, which may not be the active one on this device.
  setSnapshot(settings, snapshots.get(incoming.messages[0]?.id))
  if (incoming.settings || Object.keys(settings).length > 0) result.settings = settings

  if (incoming.threads) {
    result.threads = incoming.threads.map((thread) => {
      const next = { ...thread, messages: messages(thread.messages) }
      setSnapshot(next, snapshots.get(thread.messages[0]?.id))
      return next
    })
  }
  if (incoming.messageForksHash) {
    result.messageForksHash = Object.fromEntries(
      Object.entries(incoming.messageForksHash).map(([pivot, fork]) => [
        pivot,
        { ...fork, lists: fork.lists.map((branch) => ({ ...branch, messages: messages(branch.messages) })) },
      ])
    )
  }
  return result
}

/** Removes the listed fields, then takes them from this device's copy. */
function replaceFields(target: object, source: object | null | undefined, fields: readonly string[]): void {
  const to = target as Fields
  const from = (source ?? {}) as Fields
  for (const field of fields) {
    delete to[field]
    if (from[field] !== undefined) to[field] = from[field]
  }
}

function setSnapshot(target: object, snapshot: SessionPromptContextSnapshot | undefined): void {
  const record = target as Fields
  delete record.sessionPromptContextSnapshot
  if (snapshot) record.sessionPromptContextSnapshot = snapshot
}

function allMessages(session: Session): Message[] {
  return [
    ...session.messages,
    ...(session.threads ?? []).flatMap((thread) => thread.messages),
    ...Object.values(session.messageForksHash ?? {}).flatMap((fork) => fork.lists.flatMap((list) => list.messages)),
  ]
}

function messagesById(session: Session | null): Map<string, Message[]> {
  const result = new Map<string, Message[]>()
  for (const message of session ? allMessages(session) : []) {
    result.set(message.id, [...(result.get(message.id) ?? []), message])
  }
  return result
}

/** A conversation is recognised by its first message. Ambiguous ones are left out. */
function snapshotsByFirstMessage(session: Session | null): Map<string | undefined, SessionPromptContextSnapshot> {
  const result = new Map<string | undefined, SessionPromptContextSnapshot>()
  if (!session) return result
  const seen = new Set<string>()
  const conversations = [
    { messages: session.messages, snapshot: session.settings?.sessionPromptContextSnapshot },
    ...(session.threads ?? []).map((thread) => ({
      messages: thread.messages,
      snapshot: thread.sessionPromptContextSnapshot,
    })),
  ]
  for (const { messages, snapshot } of conversations) {
    const first = messages[0]?.id
    if (first === undefined) continue
    if (seen.has(first)) result.delete(first)
    else if (snapshot) result.set(first, snapshot)
    seen.add(first)
  }
  return result
}

function mergeMessage(message: Message, local: Message[], resolvers: DeviceContentResolvers): Message {
  const result = { ...message }
  for (const list of ['files', 'compactedFiles'] satisfies FileList[]) {
    const files = message[list]
    if (files) {
      result[list] = mergeAttachments<MessageFile>(
        files,
        local.flatMap((entry) => entry[list] ?? []),
        FILE_FIELD_SPLIT.deviceOnly,
        resolvers,
        (file, resolve) => contentIdentity(file.name, [file.storageKey, file.rawStorageKey], resolve)
      )
    }
  }
  for (const list of ['links', 'compactedLinks'] satisfies LinkList[]) {
    const links = message[list]
    if (links) {
      result[list] = mergeAttachments<MessageLink>(
        links,
        local.flatMap((entry) => entry[list] ?? []),
        LINK_FIELD_SPLIT.deviceOnly,
        resolvers,
        (link, resolve) => contentIdentity(link.url, [link.storageKey], resolve)
      )
    }
  }
  return result
}

/** A match is certain only when exactly one attachment on each side has the identity. */
function mergeAttachments<T extends object>(
  incoming: T[],
  local: T[],
  deviceOnly: readonly string[],
  resolvers: DeviceContentResolvers,
  identify: (item: T, resolve: ContentHashResolver) => string | null
): T[] {
  const incomingIds = incoming.map((item) => identify(item, resolvers.incoming))
  const localIds = local.map((item) => identify(item, resolvers.current))
  return incoming.map((item, index) => {
    const id = incomingIds[index]
    const matches = local.filter((_, other) => id !== null && localIds[other] === id)
    const certain = matches.length === 1 && incomingIds.filter((other) => other === id).length === 1
    const next = { ...item }
    replaceFields(next, certain ? matches[0] : null, deviceOnly)
    return next
  })
}

/** Null when there is no stored content to compare, or its hash is unknown. */
function contentIdentity(label: string, keys: (string | undefined)[], resolve: ContentHashResolver): string | null {
  const hashes = keys.map((key) => (key ? resolve(key) || null : ''))
  if (hashes.includes(null) || hashes.every((hash) => hash === '')) return null
  return JSON.stringify([label, ...hashes])
}
