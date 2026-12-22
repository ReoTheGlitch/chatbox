/** One chat on this device: read it, give it a version, plan it into a payload, execute a planned write. */
import { v4 as uuid } from 'uuid'
import {
  SessionSyncConflictError,
  SessionSyncCorruptRecordError,
  type SessionSyncRead,
  type SessionSyncStorePort,
} from '../../ports/session-sync-store'
import type { Session } from '../../types/session'
import {
  CONTENT_FINGERPRINT_VERSION,
  type ContentHashResolver,
  fingerprintSessionContent,
} from '../content-fingerprint'
import { isUntouchedStarterChat } from '../content-fingerprint-starter'
import {
  type ChatState,
  type ChatWrite,
  commitVersion,
  isVersioned,
  type StoredVersionRecord,
  type VersionRecord,
} from '../version-record'
import type { SyncChatAccess } from './chat-access'
import { buildReplacement, decodeSnapshot, outgoingContent, SyncSkipChat } from './content'
import { DEFAULT_SYNC_LIMITS, type SyncChatPayload, type SyncLimits, type SyncSkipReason } from './protocol'

export interface SyncDeviceOptions {
  access: SyncChatAccess
  /** Content hash of a stored blob on this device. */
  resolveBlobHash?: ContentHashResolver
  /** The app's starter chats, every language together. */
  starters?: readonly Session[]
  newId?: () => string
  now?: () => number
  limits?: Partial<SyncLimits>
}

export interface LoadedChat {
  read: SessionSyncRead
  state: ChatState
  session: Session | null
  /** Still exactly a starter chat, and never given a version: not sent, and replaced without a clash. */
  starter: boolean
}

export interface WriteOutcome {
  changed: boolean
  deleted: boolean
}

const ATTEMPTS = 3

export const isConflict = (error: unknown): boolean =>
  error instanceof SessionSyncConflictError || error instanceof StaleWrite

/** The chat is no longer what a write expects. */
class StaleWrite extends Error {
  readonly name = 'StaleWrite'
}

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

export class SyncDevice {
  readonly access: SyncChatAccess
  readonly resolve: ContentHashResolver
  readonly limits: SyncLimits
  readonly newId: () => string
  private readonly starters: readonly Session[]
  private readonly now: () => number
  /** Chats found to be untouched starters, so an unchanged one is not read again. */
  private readonly starterCache = new Map<string, string>()

  constructor(options: SyncDeviceOptions) {
    this.access = options.access
    this.resolve = options.resolveBlobHash ?? (() => undefined)
    this.starters = options.starters ?? []
    this.newId = options.newId ?? uuid
    this.now = options.now ?? Date.now
    this.limits = { ...DEFAULT_SYNC_LIMITS, ...options.limits }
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
    if (read.state === 'present') {
      session = decodeSnapshot(read.snapshot)
      if (!session) throw new SyncSkipChat('damaged', chatId)
      const result = fingerprintSessionContent(session, this.resolve)
      if (!result.ok) {
        throw new SyncSkipChat(
          result.reason === 'unresolved-attachments' ? 'unresolved-attachments' : 'damaged',
          chatId
        )
      }
      hash = result.fingerprint
      starter = !isVersioned(record) && isUntouchedStarterChat(session, this.starters, this.resolve)
    } else if (read.state === 'missing') {
      // Never a deletion. Only a chat this device has never held, or one remembered as deleted, may go on.
      const unknown = record === null && read.revision === null
      const rememberedDeleted = isVersioned(record) && record.hash === null
      if (!unknown && !rememberedDeleted) throw new SyncSkipChat('missing', chatId)
    }
    return { read, state: { chatId, hash, record }, session, starter }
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
    if (!chat.session) return { chatId, record, content: null }
    const outgoing = outgoingContent(chat.session, this.resolve)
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
    if (state.hash !== write.expect.hash || recordKey(state.record) !== recordKey(write.expect.record)) {
      throw new StaleWrite()
    }
    const chatId = state.chatId
    const next = 'reset' in write.record ? null : write.record.hash
    let change: Parameters<SessionSyncStorePort['apply']>[0]['change'] = { kind: 'keep' }
    if (write.content === 'delete') {
      // An untouched starter holds nothing of the user's.
      if (!allowDelete && !chat.starter) throw new SyncSkipChat('delete-unconfirmed', chatId)
      change = { kind: 'delete' }
    } else if (write.content === 'incoming' && next !== null) {
      const threadId = read.state === 'present' ? read.snapshot.record.activeThreadId : undefined
      change = {
        kind: 'replace',
        ...buildReplacement(chatId, incoming(), session, threadId, next, this.resolve),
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

  /** Plans again while the chat keeps moving under the plan; then leaves it for the next sync. */
  async retrying<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work()
      } catch (error) {
        if (!isConflict(error) || attempt >= ATTEMPTS) throw error
      }
    }
  }
}
