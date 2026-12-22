/** One chat on this device: read it, give it a version, plan it into a payload, execute a planned write. */

import { v4 as uuid } from 'uuid'
import type { CopilotSyncStorePort } from '../../ports/copilot-sync-store'
import type { FolderSyncStore } from '../../ports/folder-sync-store'
import type { SessionSyncRead, SessionSyncStorePort } from '../../ports/session-sync-store'
import type { Session } from '../../types/session'
import {
  CONTENT_FINGERPRINT_VERSION,
  type ContentHashResolver,
  fingerprintSessionContent,
} from '../content-fingerprint'
import { isUntouchedStarterChat } from '../content-fingerprint-starter'
import { type ChatState, type ChatWrite, commitVersion, isVersioned, type VersionRecord } from '../version-record'
import { parseSyncBlobKey, type SyncBlobPort } from './blobs'
import type { SyncChatAccess } from './chat-access'
import {
  blobKeys,
  buildReplacement,
  checkIncomingContent,
  decodeSnapshot,
  outgoingContent,
  SyncSkipChat,
  withKeys,
} from './content'
import {
  localiseKeys,
  requireExpected,
  retrying,
  type SyncItemDevice,
  type SyncListedItem,
  skipReason,
  type WriteOutcome,
} from './device'
import { DEFAULT_SYNC_LIMITS, type SyncChatPayload, type SyncLimits, type SyncSkipReason } from './protocol'

export interface SyncDeviceOptions {
  access: SyncChatAccess
  /** This device's pictures and files. Without it no chat that has any can be read. */
  blobs?: SyncBlobPort
  /** This device's characters. Without it they are left out of the sync. */
  characters?: CopilotSyncStorePort
  /** The app's starter chats, every language together. */
  starters?: readonly Session[]
  newId?: () => string
  now?: () => number
  limits?: Partial<SyncLimits>
  /** Folders are not synced without it. */
  folders?: FolderSyncStore
}

export interface LoadedChat {
  read: SessionSyncRead
  state: ChatState
  session: Session | null
  /** This chat's own blob keys and their content hashes. */
  keys: ReadonlyMap<string, string>
  resolve: ContentHashResolver
  /** Still exactly a starter chat, and never given a version: not sent, and replaced without a clash. */
  starter: boolean
}

export class SyncDevice implements SyncItemDevice<SessionSyncStorePort, LoadedChat, Session> {
  readonly kind = 'chat'
  readonly movesCopies = true
  readonly retrying = retrying
  readonly access: SyncChatAccess
  readonly blobs: SyncBlobPort | undefined
  readonly limits: SyncLimits
  readonly newId: () => string
  private readonly starters: readonly Session[]
  private readonly now: () => number
  /** Chats found to be untouched starters, so an unchanged one is not read again. */
  private readonly starterCache = new Map<string, string>()

  constructor(options: SyncDeviceOptions) {
    this.access = options.access
    this.blobs = options.blobs
    this.starters = options.starters ?? []
    this.newId = options.newId ?? uuid
    this.now = options.now ?? Date.now
    this.limits = { ...DEFAULT_SYNC_LIMITS, ...options.limits }
  }

  async list(): Promise<SyncListedItem[]> {
    return (await this.access.listChats()).map((entry) => {
      const versioned = entry.recordState === 'versioned' ? entry : null
      return {
        id: entry.sessionId,
        recordState: entry.recordState,
        heads: versioned?.heads ?? [],
        hash: versioned?.hash ?? null,
        present: entry.rowState === 'present',
      }
    })
  }

  checkIncoming(input: unknown, chatId: string, hash: string): Session {
    return checkIncomingContent(input, chatId, hash, this.limits)
  }

  blobKeys(session: Session): string[] {
    return blobKeys(session) ?? []
  }

  /** Runs `work` under the chat's lock; a busy chat is a skip. */
  async run<T>(chatId: string, work: (store: SessionSyncStorePort) => Promise<T>): Promise<T> {
    const result = await this.access.run(chatId, work)
    if (result.status === 'busy') throw new SyncSkipChat(`busy:${result.reason}`, chatId)
    return result.value
  }

  async load(store: SessionSyncStorePort, chatId: string): Promise<LoadedChat> {
    const read = await store.readForSync(chatId)
    const record = read.record
    let session: Session | null = null
    let hash: string | null = null
    let starter = false
    let hashes: ReadonlyMap<string, string> = new Map()
    const keys = new Map<string, string>()
    const resolve: ContentHashResolver = (key) => hashes.get(key)
    if (read.state === 'present') {
      session = decodeSnapshot(read.snapshot)
      if (!session) throw new SyncSkipChat('damaged', chatId)
      const own = blobKeys(session) ?? []
      // Such a key is read from disk by the app. It is never hashed and never sent.
      if (own.some((key) => key.startsWith('local:'))) throw new SyncSkipChat('local-path', chatId)
      const starters = this.starters.filter((other) => other.id === chatId).flatMap((other) => blobKeys(other) ?? [])
      const wanted = [...new Set([...own, ...starters])].filter((key) => !key.startsWith('local:'))
      if (wanted.length && this.blobs) hashes = await this.blobs.hashes(wanted)
      for (const key of own) {
        const found = hashes.get(key)
        if (found) keys.set(key, found)
      }
      const result = fingerprintSessionContent(session, resolve)
      if (!result.ok) {
        throw new SyncSkipChat(
          result.reason === 'unresolved-attachments' ? 'unresolved-attachments' : 'damaged',
          chatId
        )
      }
      hash = result.fingerprint
      starter = !isVersioned(record) && isUntouchedStarterChat(session, this.starters, resolve)
    } else if (read.state === 'missing') {
      // Never a deletion. Only a chat this device has never held, or one remembered as deleted, may go on.
      const unknown = record === null && read.revision === null
      const rememberedDeleted = isVersioned(record) && record.hash === null
      if (!unknown && !rememberedDeleted) throw new SyncSkipChat('missing', chatId)
    }
    return { read, state: { chatId, hash, record }, session, keys, resolve, starter }
  }

  /** Gives changed content a new version. Returns the chat's record, or null if it has none to send. */
  async commit(store: SessionSyncStorePort, chat: LoadedChat): Promise<VersionRecord | null> {
    const { read, state } = chat
    if (chat.starter) {
      this.starterCache.set(state.chatId, `${read.revision}:${read.recordToken}`)
      return null
    }
    const result = commitVersion(state, this.newId)
    if (result.status === 'absent') return null
    if (result.status === 'new') {
      await store.apply({
        sessionId: state.chatId,
        expectedRevision: read.revision,
        expectedRecordToken: read.recordToken,
        change: { kind: 'keep' },
        record: result.record,
        contentHash: state.hash,
        saveRecovery: null,
      })
    } else if (read.state !== 'missing' && read.recordToken !== null) {
      await store.markChecked({
        sessionId: state.chatId,
        expectedRevision: read.revision,
        expectedRecordToken: read.recordToken,
      })
    }
    return result.record
  }

  /**
   * Commits every chat that changed since its last check, reading no other chat. Returns the chats that
   * could not be, and why.
   */
  async commitAll(): Promise<Map<string, SyncSkipReason>> {
    const skipped = new Map<string, SyncSkipReason>()
    for (const entry of await this.access.listChats()) {
      const { sessionId: chatId, rowState } = entry
      if (entry.recordState === 'corrupt') {
        skipped.set(chatId, 'corrupt')
        continue
      }
      const versioned = entry.recordState === 'versioned'
      if (rowState === 'missing') {
        const unknown = entry.recordState === 'none' && entry.revision === null
        if (!unknown && !(versioned && entry.hash === null)) skipped.set(chatId, 'missing')
        continue
      }
      if (entry.recordState === 'none' && rowState === 'deleted') continue
      if (
        versioned &&
        entry.checkedRevision === entry.revision &&
        (rowState === 'deleted') === (entry.hash === null) &&
        (entry.hash === null || entry.hash.startsWith(`${CONTENT_FINGERPRINT_VERSION}:`))
      ) {
        continue
      }
      if (this.starterCache.get(chatId) === `${entry.revision}:${entry.recordToken}`) continue
      try {
        await this.run(chatId, async (store) => this.commit(store, await this.load(store, chatId)))
      } catch (error) {
        skipped.set(chatId, skipReason(error))
      }
    }
    return skipped
  }

  payload(chat: LoadedChat, record: VersionRecord): SyncChatPayload {
    const chatId = chat.state.chatId
    if (!chat.session || chat.state.hash === null) return { chatId, record, content: null }
    const outgoing = outgoingContent(chat.session, chat.resolve, chat.state.hash)
    return 'content' in outgoing
      ? { chatId, record, content: outgoing.content }
      : { chatId, record, content: null, withheld: outgoing.withheld }
  }

  /**
   * Executes one write of a plan on a chat read under the same lock. `incoming` supplies the other side's
   * content and is only asked for when the write needs it.
   */
  async execute(
    store: SessionSyncStorePort,
    chat: LoadedChat,
    write: ChatWrite,
    incoming: () => Session,
    allowDelete: boolean
  ): Promise<WriteOutcome> {
    const { read, state, session } = chat
    requireExpected(state, write)
    const chatId = state.chatId
    const next = 'reset' in write.record ? null : write.record.hash
    let change: Parameters<SessionSyncStorePort['apply']>[0]['change'] = { kind: 'keep' }
    if (write.content === 'delete') {
      // An untouched starter holds nothing of the user's.
      if (!allowDelete && !chat.starter) throw new SyncSkipChat('delete-unconfirmed', chatId)
      change = { kind: 'delete' }
    } else if (write.content === 'incoming' && next !== null) {
      const threadId = read.state === 'present' ? read.snapshot.record.activeThreadId : undefined
      const local = await this.localise(chat, incoming())
      change = {
        kind: 'replace',
        ...buildReplacement(chatId, local.session, session, threadId, next, local.resolve),
      }
    }
    await store.apply({
      sessionId: chatId,
      expectedRevision: read.revision,
      expectedRecordToken: read.recordToken,
      change,
      record: write.record,
      contentHash: change.kind === 'keep' ? state.hash : next,
      saveRecovery:
        write.saveRecovery && read.state === 'present' ? { reason: write.reason, savedAt: this.now() } : null,
    })
    return { changed: change.kind === 'replace', deleted: change.kind === 'delete' }
  }

  /** Gives incoming content this device's keys for the chat it is about to replace. */
  private async localise(
    chat: LoadedChat,
    incoming: Session
  ): Promise<{ session: Session; resolve: ContentHashResolver }> {
    const wanted = blobKeys(incoming) ?? []
    if (!wanted.length) return { session: incoming, resolve: chat.resolve }
    // A `picture:` key of the app's chats is not written again.
    const fixed = (key: string) => key.startsWith('picture:') || parseSyncBlobKey(key) !== null
    const { local, hashes } = await localiseKeys(this.blobs, chat.state.chatId, wanted, chat.keys, fixed)
    return {
      session: withKeys(incoming, (key) => local.get(key)),
      resolve: (key) => hashes.get(key) ?? chat.resolve(key),
    }
  }
}
