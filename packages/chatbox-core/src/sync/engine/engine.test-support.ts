/** Invented devices on the in-memory stores, with the app's normal edits, for the engine tests. */
import { createHash } from 'node:crypto'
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
import type { SyncBlobPort } from './blobs'
import type { SyncBusyReason, SyncChatAccess } from './chat-access'
import { createSyncClient, type SyncClient, type SyncClientOptions, type SyncResult, type SyncSend } from './client'
import { blobKeys, decodeSnapshot } from './content'
import { createSyncHost, type SyncHost } from './host'

export const noBlobs = () => undefined

export const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

/** The app's blob storage: hashes are remembered until a key is written or forgotten. */
export class MemoryBlobs implements SyncBlobPort {
  files = new Map<string, string>()
  remembered = new Map<string, string>()
  readonly protected = new Set<string>()
  readonly broken = new Set<string>()
  /** Times a file's content was read. */
  reads = 0

  /** A write by the app. */
  put(key: string, value: string) {
    this.files.set(key, value)
    this.remembered.delete(key)
    this.broken.delete(key)
  }

  /** Damage: the remembered hash stays. */
  lose(key: string) {
    this.files.delete(key)
  }

  corrupt(key: string, value: string) {
    this.files.set(key, value)
  }

  /** The clean-up job: removes what no chat names and nothing protects. */
  clean(referenced: ReadonlySet<string>) {
    for (const key of this.files.keys()) {
      if (!referenced.has(key) && !this.protected.has(key)) this.files.delete(key)
    }
  }

  hashes(keys: readonly string[]) {
    const result = new Map<string, string>()
    for (const key of keys) {
      if (key.startsWith('local:')) throw new Error('a local: key was asked for')
      const value = this.files.get(key)
      if (!this.remembered.has(key) && value !== undefined) {
        this.reads += 1
        this.remembered.set(key, sha(value))
      }
      const hash = this.remembered.get(key)
      if (hash) result.set(key, hash)
    }
    return Promise.resolve(result)
  }

  has(key: string) {
    return Promise.resolve(this.files.has(key) && !this.broken.has(key))
  }

  read(key: string) {
    this.reads += 1
    return Promise.resolve(this.broken.has(key) ? null : (this.files.get(key) ?? null))
  }

  find(hash: string) {
    const keys = [...this.remembered].filter(
      ([key, held]) => held === hash && this.files.has(key) && !this.broken.has(key)
    )
    return Promise.resolve(keys.map(([key]) => key))
  }

  hash(value: string) {
    return Promise.resolve(sha(value))
  }

  write(key: string, value: string, hash: string) {
    if (hash !== sha(value)) throw new Error('unchecked write')
    this.files.set(key, value)
    this.broken.delete(key)
    this.remembered.set(key, hash)
    return Promise.resolve()
  }

  damaged(key: string, hash: string) {
    if (this.remembered.get(key) === hash) this.broken.add(key)
  }

  protect(keys: readonly string[]) {
    for (const key of keys) this.protected.add(key)
  }
}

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
  files: Map<string, string>
  remembered: Map<string, string>
}

export class Device {
  rows = new InMemorySessionRowStore()
  sync = new InMemorySessionSyncStore(this.rows)
  readonly blobs = new MemoryBlobs()
  /** Chats the sync stored while one of their files could not be read. */
  readonly broken: string[] = []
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
      apply: async (request) => {
        const result = await sync.apply(request)
        if (request.change.kind === 'replace' && !(await this.readable(request.sessionId))) {
          this.broken.push(request.sessionId)
        }
        return result
      },
      markChecked: (request) => sync.markChecked(request),
      listChats: () => sync.listChats(),
      listRecovery: () => sync.listRecovery(),
      readRecovery: (id) => sync.readRecovery(id),
      deleteRecovery: (id) => sync.deleteRecovery(id),
      listJournal: () => sync.listJournal(),
      clearJournal: (id, revision) => sync.clearJournal(id, revision),
    }
  }

  /** The app restarted: what it held in memory is gone. */
  restart() {
    this.engines = null
    this.blobs.protected.clear()
  }

  /** Every blob key any stored chat names. */
  async referenced(): Promise<Set<string>> {
    return new Set((await this.all()).flatMap((session) => blobKeys(session) ?? []))
  }

  private async readable(chatId: string) {
    const session = await this.get(chatId)
    return !!session && (blobKeys(session) ?? []).every((key) => this.blobs.files.has(key))
  }

  revive() {
    this.dead = false
    this.fuse = Number.POSITIVE_INFINITY
  }

  engine() {
    const options = {
      access: this.access,
      blobs: this.blobs,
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

  /** Chat id to content fingerprint, by what its files really hold. */
  async view(): Promise<Record<string, string>> {
    const view: Record<string, string> = {}
    for (const session of await this.all()) {
      const result = fingerprintSessionContent(session, (key) => {
        const value = this.blobs.files.get(key)
        return value === undefined ? undefined : sha(value)
      })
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
    const { files, remembered } = this.blobs
    return structuredClone({ chats, data: this.sync.data, files, remembered })
  }

  async restore(image: DeviceImage) {
    const { chats, data, files, remembered } = structuredClone(image)
    this.blobs.files = files
    this.blobs.remembered = remembered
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
