/** Invented devices on the in-memory stores, with the app's normal edits, for the engine tests. */
import { convertLegacyTreeToRowFormat, legacyActiveThreadId } from '../../application/session/compatibility/row-format'
import { InMemorySessionRowStore } from '../../persistence/memory-session-row-store'
import {
  createInMemorySessionSyncData,
  type InMemorySessionSyncData,
  InMemorySessionSyncStore,
} from '../../persistence/memory-session-sync-store'
import type { SessionRowSnapshot } from '../../ports/session-row-store'
import type { SessionSyncStorePort } from '../../ports/session-sync-store'
import { encodeSessionTree } from '../../session/session-tree/encode'
import type { Message, Session } from '../../types/session'
import { fingerprintSessionContent } from '../content-fingerprint'
import type { SyncBusyReason, SyncChatAccess } from './chat-access'
import { createSyncClient, type SyncClient, type SyncClientOptions, type SyncResult, type SyncSend } from './client'
import { decodeSnapshot } from './content'
import { createSyncHost, type SyncHost } from './host'

export const noBlobs = () => undefined

export const message = (id: string, text: string, role: 'user' | 'assistant' = 'user'): Message => ({
  id,
  role,
  contentParts: [{ type: 'text', text }],
})

export const chat = (id: string, messages: Message[], extra: Partial<Session> = {}): Session => ({
  id,
  name: `chat ${id}`,
  messages,
  ...extra,
})

function encode(session: Session, activeThreadId?: string) {
  const encoded = encodeSessionTree(session, {
    activeThreadId: activeThreadId ?? legacyActiveThreadId(session),
    now: 0,
  })
  if (!encoded.ok) throw new Error(encoded.reason)
  const tree = convertLegacyTreeToRowFormat(encoded.tree, encoded.normalized.messageForksHash)
  return { record: tree.session, rows: { sessionId: session.id, threads: tree.threads, messages: tree.messages } }
}

interface DeviceImage {
  chats: { sessionId: string; revision: number; snapshot: SessionRowSnapshot | null }[]
  data: InMemorySessionSyncData
}

export class Device {
  rows = new InMemorySessionRowStore()
  sync = new InMemorySessionSyncStore(this.rows)
  readonly busy = new Map<string, SyncBusyReason>()
  /** Calls of `readForSync` that returned chat content. */
  contentReads = 0
  applies = 0
  /** The device dies at this apply, counted from now, and stays dead until revived. */
  fuse = Number.POSITIVE_INFINITY
  dead = false
  /** Runs before the lock is taken, like a save that wins the race. */
  beforeRun: ((chatId: string) => unknown) | null = null
  readonly access: SyncChatAccess
  private locked = false
  private engines: { host: SyncHost; client: SyncClient } | null = null

  constructor(
    readonly name: string,
    private readonly options: Partial<SyncClientOptions> = {}
  ) {
    this.access = {
      run: async (sessionId, work) => {
        await this.beforeRun?.(sessionId)
        const reason = this.busy.get(sessionId)
        if (reason) return { status: 'busy', reason }
        if (this.locked) throw new Error('nested run')
        this.locked = true
        try {
          return { status: 'done', value: await work(this.store()) }
        } finally {
          this.locked = false
        }
      },
      listChats: () => this.sync.listChats(),
    }
    this.hook()
  }

  private hook() {
    this.sync.beforeCommit = () => {
      if (this.dead || this.fuse <= 1) {
        this.dead = true
        throw new Error('killed')
      }
      this.fuse -= 1
      this.applies += 1
    }
  }

  private store(): SessionSyncStorePort {
    const sync = this.sync
    return {
      readForSync: async (id) => {
        const read = await sync.readForSync(id)
        if (read.state === 'present') this.contentReads += 1
        return read
      },
      apply: (request) => sync.apply(request),
      markChecked: (request) => sync.markChecked(request),
      listChats: () => sync.listChats(),
      listRecovery: () => sync.listRecovery(),
      readRecovery: (id) => sync.readRecovery(id),
      deleteRecovery: (id) => sync.deleteRecovery(id),
      listJournal: () => sync.listJournal(),
      clearJournal: (id, revision) => sync.clearJournal(id, revision),
    }
  }

  revive() {
    this.dead = false
    this.fuse = Number.POSITIVE_INFINITY
  }

  engine() {
    const options = {
      access: this.access,
      newId: (() => {
        let next = 0
        return () => `${this.name}-${this.applies}-${next++}-${Math.random().toString(36).slice(2, 8)}`
      })(),
      ...this.options,
    }
    this.engines ??= { host: createSyncHost(options), client: createSyncClient(options) }
    return this.engines
  }

  async get(chatId: string): Promise<Session | null> {
    const snapshot = await this.rows.readSnapshot(chatId)
    return snapshot && decodeSnapshot(snapshot)
  }

  async all(): Promise<Session[]> {
    const ids = (await this.rows.listSessionIds()).sort()
    return (await Promise.all(ids.map((id) => this.get(id)))).filter((session) => session !== null)
  }

  /** A normal save by the app. */
  async save(session: Session) {
    const current = await this.rows.readSnapshot(session.id)
    const { record, rows } = encode(session, current?.record.activeThreadId)
    const revision = ((await this.rows.getRevision(session.id)) ?? 0) + 1
    await this.rows.writeRows({ record, rows, revision })
  }

  async edit(chatId: string, change: (session: Session) => void) {
    const session = structuredClone(await this.get(chatId))
    if (!session) throw new Error(`${this.name} has no chat ${chatId}`)
    change(session)
    await this.save(session)
  }

  remove(chatId: string) {
    return this.rows.deleteRows(chatId)
  }

  async importBackup(session: Session) {
    const { record, rows } = encode(session)
    await this.sync.importChat(record, rows)
  }

  /** Loses a chat's rows without a deletion marker, as damage would. */
  async loseRows(chatId: string) {
    const snapshot = await this.rows.readSnapshot(chatId)
    if (!snapshot) throw new Error(`${this.name} has no chat ${chatId}`)
    await this.rows.applyDiff(
      {
        sessionId: chatId,
        threads: { upsert: [], delete: snapshot.rows.threads.map((row) => row.threadId) },
        messages: { upsert: [], delete: snapshot.rows.messages.map((row) => row.messageId) },
      },
      { record: snapshot.record, revision: snapshot.revision + 1 },
      snapshot.revision
    )
  }

  /** Chat id to content fingerprint. */
  async view(): Promise<Record<string, string>> {
    const view: Record<string, string> = {}
    for (const session of await this.all()) {
      const result = fingerprintSessionContent(session, noBlobs)
      view[session.id] = result.ok ? result.fingerprint : result.reason
    }
    return view
  }

  /** Everything on disk, to put back later: a restored or cloned device. */
  async image(): Promise<DeviceImage> {
    const chats: DeviceImage['chats'] = []
    for (const entry of this.rows.listRowStates()) {
      if (entry.revision === null) continue
      chats.push({
        sessionId: entry.sessionId,
        revision: entry.revision,
        snapshot: await this.rows.readSnapshot(entry.sessionId),
      })
    }
    return structuredClone({ chats, data: this.sync.data })
  }

  async restore(image: DeviceImage) {
    const { chats, data } = structuredClone(image)
    this.rows = new InMemorySessionRowStore()
    for (const { sessionId, revision, snapshot } of chats) {
      if (snapshot) await this.rows.writeRows(snapshot)
      else {
        const placeholder = encode({ id: sessionId, name: 'x', messages: [] })
        await this.rows.writeRows({ ...placeholder, revision: revision - 1 || 1 })
        await this.rows.deleteRows(sessionId)
      }
    }
    this.sync = new InMemorySessionSyncStore(this.rows, { ...createInMemorySessionSyncData(), ...data })
    this.hook()
  }
}

/** A wire that serialises, like a real one. A dead PC answers nothing. */
export function wire(pc: Device, log?: string[]): SyncSend {
  return async (request) => {
    if (pc.dead) throw new Error('no answer')
    const sent = JSON.stringify(request)
    const response = JSON.stringify(await pc.engine().host.handle(JSON.parse(sent)))
    if (pc.dead) throw new Error('no answer')
    log?.push(sent, response)
    return JSON.parse(response)
  }
}

export const syncOnce = (phone: Device, pc: Device, log?: string[]): Promise<SyncResult> =>
  phone.engine().client.sync(wire(pc, log))
