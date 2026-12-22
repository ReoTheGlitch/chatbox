/** The characters on this device, as the second kind of thing that syncs. */
import type { CopilotDetail, ImageSource } from '@shared/types'
import { v4 as uuid } from 'uuid'
import type {
  CopilotRecovery,
  CopilotSyncChange,
  CopilotSyncRead,
  CopilotSyncStorePort,
  CopilotSyncTransaction,
} from '../../ports/copilot-sync-store'
import {
  CHARACTER_COMPARED_FIELDS,
  CHARACTER_PICTURE_FIELDS,
  characterBlobKeys,
  fingerprintCharacter,
  isSoundCharacter,
} from '../character-content'
import { type ChatState, type ChatWrite, commitVersion, isVersioned, type VersionRecord } from '../version-record'
import { parseSyncBlobKey, syncBlobKey } from './blobs'
import type { SyncDeviceOptions } from './chat'
import { SyncSkipChat, withinLimits } from './content'
import {
  type LoadedItem,
  localiseKeys,
  requireExpected,
  retrying,
  type SyncItemDevice,
  type SyncListedItem,
  skipReason,
  type WriteOutcome,
} from './device'
import { DEFAULT_SYNC_LIMITS, type SyncChatPayload, type SyncLimits, type SyncSkipReason } from './protocol'

export interface LoadedCharacter extends LoadedItem {
  read: CopilotSyncRead
}

/** Fields a character may have when it travels. `createdAt` is not compared. */
const TRAVELLING = ['id', ...CHARACTER_COMPARED_FIELDS, 'createdAt'] as const
const TRAVELLING_FIELDS: ReadonlySet<string> = new Set(TRAVELLING)
/** Replaced by what comes in, or removed if it lacks them. */
const REPLACED_FIELDS = TRAVELLING.filter((field) => field !== 'id')

type Fields = Record<string, unknown>

/** `copilot` with every stored picture under another key. Only the known fields of a picture are kept. */
function withPictureKeys(copilot: CopilotDetail, replace: (key: string) => string | undefined): CopilotDetail {
  const image = (source: ImageSource): ImageSource =>
    source.type === 'url'
      ? { type: 'url', url: source.url }
      : { type: 'storage-key', storageKey: source.storageKey && (replace(source.storageKey) ?? '') }
  const next: CopilotDetail = { ...copilot }
  for (const field of CHARACTER_PICTURE_FIELDS) {
    const source = next[field]
    if (source) next[field] = image(source)
  }
  if (next.screenshots) next.screenshots = next.screenshots.map(image)
  return next
}

/** A picture from another device has these fields and nothing else. */
function exactPicture(source: ImageSource): boolean {
  const names = Object.keys(source).sort().join()
  return source.type === 'url' ? names === 'type,url' : names === 'storageKey,type'
}

export class SyncCharacterDevice implements SyncItemDevice<CopilotSyncTransaction, LoadedCharacter, CopilotDetail> {
  readonly kind = 'character'
  /** The list and the record are separate writes. */
  readonly movesCopies = false
  readonly retrying = retrying
  readonly blobs: SyncDeviceOptions['blobs']
  readonly limits: SyncLimits
  readonly newId: () => string
  private readonly now: () => number
  /**
   * Fingerprints by object, so an unchanged character is not hashed again. A store never changes an object it
   * has handed out. A picture can change under its key, so the pictures' hashes are asked for every time.
   */
  private readonly fingerprints = new WeakMap<CopilotDetail, { pictures: string; hash: string }>()

  constructor(
    private readonly store: CopilotSyncStorePort,
    options: SyncDeviceOptions
  ) {
    this.blobs = options.blobs
    this.newId = options.newId ?? uuid
    this.now = options.now ?? Date.now
    this.limits = { ...DEFAULT_SYNC_LIMITS, ...options.limits }
  }

  async list(): Promise<SyncListedItem[]> {
    return (await this.store.list()).map((read): SyncListedItem => {
      const id = read.copilotId
      const none = { id, heads: [], hash: null, present: read.state === 'present' }
      // Nothing is known of a missing one.
      if (read.state === 'missing' || read.record === null) return { ...none, recordState: 'none' }
      if (read.record === 'corrupt') return { ...none, recordState: 'corrupt' }
      if (!isVersioned(read.record)) return { ...none, recordState: 'reset' }
      const { heads, hash } = read.record
      return { ...none, recordState: 'versioned', heads, hash }
    })
  }

  async run<T>(id: string, work: (transaction: CopilotSyncTransaction) => Promise<T>): Promise<T> {
    const result = await this.store.run(id, work)
    if (result.status === 'busy') throw new SyncSkipChat(`busy:${result.reason}`, id)
    return result.value
  }

  /** The fingerprint of a stored character and the hashes of its pictures. Throws the reason it has none. */
  private async fingerprint(id: string, copilot: CopilotDetail) {
    if (!isSoundCharacter(copilot)) throw new SyncSkipChat('damaged', id)
    const wanted = characterBlobKeys(copilot)
    // Such a key is read from disk by the app. It is never hashed and never sent.
    if (wanted.some((key) => key.startsWith('local:'))) throw new SyncSkipChat('local-path', id)
    const keys: ReadonlyMap<string, string> =
      wanted.length && this.blobs ? await this.blobs.hashes(wanted) : new Map<string, string>()
    const pictures = JSON.stringify(wanted.map((key) => keys.get(key) ?? null))
    const cached = this.fingerprints.get(copilot)
    if (cached?.pictures === pictures) return { hash: cached.hash, keys }
    const result = fingerprintCharacter(copilot, (key) => keys.get(key))
    if (!result.ok) throw new SyncSkipChat(result.reason, id)
    this.fingerprints.set(copilot, { pictures, hash: result.fingerprint })
    return { hash: result.fingerprint, keys }
  }

  async load(transaction: CopilotSyncTransaction, id: string): Promise<LoadedCharacter> {
    const read = await transaction.read()
    const state: ChatState = { chatId: id, hash: null, record: null }
    let keys: ReadonlyMap<string, string> = new Map()
    // A missing one is taken back from the other side: what was known of it does not count.
    if (read.state !== 'missing') {
      if (read.record === 'corrupt') throw new SyncSkipChat('corrupt', id)
      state.record = read.record
      if (read.state === 'present') ({ hash: state.hash, keys } = await this.fingerprint(id, read.copilot))
    }
    return { read, state, keys, starter: false }
  }

  async commit(transaction: CopilotSyncTransaction, item: LoadedCharacter): Promise<VersionRecord | null> {
    const result = commitVersion(item.state, this.newId)
    if (result.status === 'absent') return null
    if (result.status === 'new') {
      await transaction.apply({ change: { kind: 'keep' }, record: result.record, saveRecovery: null })
    }
    return result.record
  }

  async commitAll(): Promise<Map<string, SyncSkipReason>> {
    const skipped = new Map<string, SyncSkipReason>()
    for (const read of await this.store.list()) {
      const { copilotId: id, record, state } = read
      if (state === 'missing') continue
      if (record === 'corrupt') {
        skipped.set(id, 'corrupt')
        continue
      }
      // Deleted and never given a version, or its deletion already has one.
      if (state === 'deleted' && (record === null || (isVersioned(record) && record.hash === null))) continue
      try {
        if (read.state === 'present' && isVersioned(record)) {
          if ((await this.fingerprint(id, read.copilot)).hash === record.hash) continue
        }
        await this.run(id, async (transaction) => this.commit(transaction, await this.load(transaction, id)))
      } catch (error) {
        skipped.set(id, skipReason(error))
      }
    }
    return skipped
  }

  payload(item: LoadedCharacter, record: VersionRecord): SyncChatPayload {
    const { chatId, hash } = item.state
    if (item.read.state !== 'present' || hash === null) return { chatId, record, content: null }
    const stored = item.read.copilot
    const known: Fields = {}
    for (const field of TRAVELLING) if (stored[field] !== undefined) known[field] = stored[field]
    const content = withPictureKeys(known as unknown as CopilotDetail, (key) => {
      const found = item.keys.get(key)
      return found && syncBlobKey('picture', found)
    })
    const result = fingerprintCharacter(content, (key) => parseSyncBlobKey(key)?.hash)
    if (!result.ok || result.fingerprint !== hash) throw new SyncSkipChat('hash-mismatch', chatId)
    return { chatId, record, content }
  }

  blobKeys(content: CopilotDetail): string[] {
    return characterBlobKeys(content)
  }

  checkIncoming(input: unknown, id: string, hash: string): CopilotDetail {
    const refuse = (reason: SyncSkipReason) => new SyncSkipChat(reason, id)
    if (!withinLimits(input, this.limits) || !isSoundCharacter(input)) throw refuse('invalid-content')
    if (Object.keys(input).some((field) => !TRAVELLING_FIELDS.has(field))) throw refuse('invalid-content')
    if (input.id !== id) throw refuse('id-mismatch')
    const images = [input.avatar, input.backgroundImage, ...(input.screenshots ?? [])]
    if (images.some((image) => image !== undefined && !exactPicture(image))) throw refuse('invalid-content')
    const keys = characterBlobKeys(input)
    if (keys.some((key) => key.startsWith('local:'))) throw refuse('local-path')
    if (keys.some((key) => parseSyncBlobKey(key)?.kind !== 'picture')) throw refuse('invalid-content')
    const result = fingerprintCharacter(input, (key) => parseSyncBlobKey(key)?.hash)
    if (!result.ok || result.fingerprint !== hash) throw refuse('hash-mismatch')
    return input
  }

  async execute(
    transaction: CopilotSyncTransaction,
    item: LoadedCharacter,
    write: ChatWrite,
    incoming: () => CopilotDetail,
    allowDelete: boolean
  ): Promise<WriteOutcome> {
    const { read, state } = item
    requireExpected(state, write)
    const id = state.chatId
    const next = 'reset' in write.record ? null : write.record.hash
    let change: CopilotSyncChange = { kind: 'keep' }
    if (write.content === 'delete') {
      if (!allowDelete) throw new SyncSkipChat('delete-unconfirmed', id)
      change = { kind: 'delete' }
    } else if (write.content === 'incoming' && next !== null) {
      change = { kind: 'replace', copilot: await this.replacement(item, incoming(), next) }
    } else if (next === null && read.state === 'missing') {
      // Learned of a deletion of something not here: it has to be marked, or the record would be forgotten.
      change = { kind: 'delete' }
    }
    await transaction.apply({
      change,
      record: write.record,
      saveRecovery:
        write.saveRecovery && read.state === 'present' ? { reason: write.reason, savedAt: this.now() } : null,
    })
    return { changed: change.kind === 'replace', deleted: write.content === 'delete' }
  }

  /**
   * `incoming` as this device stores it: under its own picture keys, with the star, the use count and the fields
   * this version does not know of the character it replaces. All pictures are stored on return.
   */
  private async replacement(item: LoadedCharacter, incoming: CopilotDetail, hash: string): Promise<CopilotDetail> {
    const id = item.state.chatId
    // A picture key of a character is written again when its picture is changed, so only travelling keys are shared.
    const { local, hashes } = await localiseKeys(
      this.blobs,
      id,
      characterBlobKeys(incoming),
      item.keys,
      (key) => parseSyncBlobKey(key) !== null
    )
    const kept: Fields = { ...item.read.copilot }
    for (const field of REPLACED_FIELDS) delete kept[field]
    const copilot = {
      ...kept,
      ...withPictureKeys(incoming, (key) => local.get(key)),
      id,
      updatedAt: this.now(),
    } as CopilotDetail
    const result = fingerprintCharacter(copilot, (key) => hashes.get(key))
    if (!result.ok || result.fingerprint !== hash) throw new SyncSkipChat('hash-mismatch', id)
    return copilot
  }
}

/** An independent new character from a saved version: a new id, no star and no use count. */
export function characterForRestore(recovery: CopilotRecovery, newId: () => string, now: number): CopilotDetail {
  const { starred: _starred, usedCount: _usedCount, ...copilot } = recovery.copilot
  return { ...copilot, id: newId(), createdAt: now, updatedAt: now }
}
