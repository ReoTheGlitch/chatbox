/** The phone's side: it drives the sync, one chat at a time. */
import { COPY_SEPARATOR, orderCopiesFirst, planPhoneApply, rootChatId } from '../clash-plan'
import { buildRecord, buildWrite, compareVersions, type VersionRecord } from '../version-record'
import { parseSyncBlobKey, readBlob, type SyncBlobKind, syncBlobKey } from './blobs'
import { SyncCharacterDevice } from './character'
import { SyncDevice, type SyncDeviceOptions } from './chat'
import { SyncSkipChat } from './content'
import { type LoadedItem, type SyncItemDevice, skipReason } from './device'
import { forgetFilings, type SyncFolderCounts, syncFolders } from './folders'
import {
  envelope,
  MAX_BLOB_HASHES,
  MAX_PIECE_CHARS,
  parseResponse,
  type SyncChatPayload,
  type SyncHead,
  type SyncRequest,
  type SyncResponse,
  type SyncSkipReason,
} from './protocol'

export interface SyncDeletionLimits {
  /** More deletions than this on one side need confirmation. */
  max: number
  /** So do deletions of more than this share of a side's chats, */
  share: number
  /** once there are more than this many. */
  shareFloor: number
}

export const DEFAULT_DELETION_LIMITS: SyncDeletionLimits = { max: 20, share: 0.25, shareFloor: 3 }

export interface SyncClientOptions extends SyncDeviceOptions {
  deletionLimits?: Partial<SyncDeletionLimits>
}

/** Sends one request to the PC and returns its answer. Throws if it could not. */
export type SyncSend = (request: unknown) => Promise<unknown>

/** What happened to one kind. Ids and reasons only, never content. */
export interface SyncItems {
  /** Changed here, deletions excluded. */
  received: string[]
  /** Changed on the PC, deletions excluded. */
  sent: string[]
  /** Conflict copies the PC made. */
  copies: string[]
  deletedHere: string[]
  deletedThere: string[]
  skipped: { chatId: string; side: 'phone' | 'pc'; reason: SyncSkipReason }[]
  /** Deletions held back because there are too many. Pass their ids as confirmed to apply them. */
  needsConfirmation: { here: string[]; there: string[] } | null
}

/** The fields of `SyncItems` are about chats. */
export interface SyncResult extends SyncItems {
  /** `interrupted`: what was done stays done; sync again. `incompatible`: nothing was exchanged. */
  status: 'complete' | 'interrupted' | 'incompatible'
  /** `too-many-chats`: the PC has more than one sync handles; repeating it will not help. */
  error: 'transport' | 'invalid-response' | 'too-many-chats' | 'host' | 'local' | null
  characters: SyncItems
  /** Absent where folders were not synced. */
  folders?: SyncFolderCounts
}

const noItems = (): SyncItems => ({
  received: [],
  sent: [],
  copies: [],
  deletedHere: [],
  deletedThere: [],
  skipped: [],
  needsConfirmation: null,
})

/** Pictures and files finished, and their characters moved, in this run, both directions. */
export interface SyncProgress {
  files: number
  chars: number
}

export interface SyncRunOptions {
  confirmedDeletions?: readonly string[]
  confirmedCharacterDeletions?: readonly string[]
  onProgress?: (progress: SyncProgress) => void
}

export interface SyncClient {
  /** Never throws. A call made while a sync runs waits for it. */
  sync(send: SyncSend, options?: SyncRunOptions): Promise<SyncResult>
}

/** One sync run's file transfers. */
interface Transfers extends SyncProgress {
  /** Hashes the PC has. */
  onPc: Set<string>
  moved(chars: number, files?: number): void
}

class SyncStopped extends Error {
  constructor(
    readonly status: 'interrupted' | 'incompatible',
    readonly code: SyncResult['error']
  ) {
    super(`Sync stopped: ${code ?? status}`)
  }
}

const sameHead = (a: SyncHead | undefined, b: SyncHead | undefined): boolean =>
  !!a && !!b && a.hash === b.hash && JSON.stringify([...a.heads].sort()) === JSON.stringify([...b.heads].sort())

export function createSyncClient(options: SyncClientOptions): SyncClient {
  const chats = new SyncDevice(options)
  const characters = options.characters && new SyncCharacterDevice(options.characters, options)
  const { blobs, limits } = chats
  const deletionLimits = { ...DEFAULT_DELETION_LIMITS, ...options.deletionLimits }

  async function ask<T extends SyncResponse['type']>(
    send: SyncSend,
    request: SyncRequest,
    type: T
  ): Promise<Extract<SyncResponse, { type: T }>> {
    let raw: unknown
    try {
      raw = await send(envelope(request))
    } catch {
      throw new SyncStopped('interrupted', 'transport')
    }
    const response = parseResponse(raw, limits)
    if (response?.type === 'error') {
      if (response.code === 'incompatible') throw new SyncStopped('incompatible', null)
      throw new SyncStopped('interrupted', response.code === 'too-many-chats' ? 'too-many-chats' : 'host')
    }
    const otherKind = response && 'kind' in request && 'kind' in response && response.kind !== request.kind
    if (response?.type !== type || otherKind) throw new SyncStopped('interrupted', 'invalid-response')
    return response as Extract<SyncResponse, { type: T }>
  }

  const committed = <S, L extends LoadedItem, C>(device: SyncItemDevice<S, L, C>, chatId: string) =>
    device.run(chatId, async (store) => {
      const chat = await device.load(store, chatId)
      const record = await device.commit(store, chat)
      return record && { chat, record }
    })

  /** One entry per content, with the kind of a key that names it. */
  function namedBlobs(keys: readonly string[]): Map<string, SyncBlobKind> {
    const named = new Map<string, SyncBlobKind>()
    for (const key of keys) {
      const parsed = parseSyncBlobKey(key)
      if (parsed) named.set(parsed.hash, parsed.kind)
    }
    return named
  }

  const pieceChars = () => Math.min(limits.pieceChars, MAX_PIECE_CHARS)

  async function upload(
    send: SyncSend,
    chatId: string,
    { hash, kind }: { hash: string; kind: SyncBlobKind },
    value: string,
    run: Transfers
  ): Promise<void> {
    let offset = 0
    // Enough to send everything twice. A PC that does not advance ends the sync instead of looping.
    for (let left = 2 * Math.ceil(value.length / pieceChars()) + 4; left > 0; left--) {
      const data = value.slice(offset, offset + pieceChars())
      const request = { type: 'blob-put' as const, hash, kind, total: value.length, offset, data }
      const answer = await ask(send, request, 'blob-put')
      if (answer.hash !== hash) throw new SyncStopped('interrupted', 'invalid-response')
      if (answer.status === 'refused') throw new SyncSkipChat('attachments', chatId, 'pc')
      run.moved(data.length, answer.status === 'stored' ? 1 : 0)
      if (answer.status === 'stored') return
      offset = Math.min(answer.received, value.length)
    }
    throw new SyncStopped('interrupted', 'transport')
  }

  /** Sends the PC the files of a chat that it lacks. */
  async function sendFiles(
    send: SyncSend,
    chat: LoadedItem,
    named: Map<string, SyncBlobKind>,
    run: Transfers
  ): Promise<void> {
    const chatId = chat.state.chatId
    const wanted = [...named.keys()].filter((hash) => !run.onPc.has(hash))
    for (let start = 0; start < wanted.length; start += MAX_BLOB_HASHES) {
      const batch = wanted.slice(start, start + MAX_BLOB_HASHES)
      const { missing } = await ask(send, { type: 'blobs', hashes: batch }, 'blobs')
      const lacking = new Set(missing)
      for (const hash of batch) {
        if (lacking.has(hash)) {
          const own = [...chat.keys].filter(([, held]) => held === hash).map(([key]) => key)
          const value = blobs ? await readBlob(blobs, hash, own) : null
          if (value === null) throw new SyncSkipChat('unresolved-attachments', chatId)
          if (value.length > limits.blobChars) throw new SyncSkipChat('attachment-too-large', chatId)
          await upload(send, chatId, { hash, kind: named.get(hash) as SyncBlobKind }, value, run)
        }
        run.onPc.add(hash)
      }
    }
  }

  /** Fetches one file, checks it and stores it under its travelling key. */
  async function download(send: SyncSend, chatId: string, key: string, hash: string, run: Transfers): Promise<void> {
    if (!blobs) throw new SyncSkipChat('attachments', chatId)
    // Once more if what arrives is not the file asked for.
    for (let attempt = 0; attempt < 2; attempt++) {
      const pieces: string[] = []
      let received = 0
      let total: number | null = null
      for (;;) {
        const answer = await ask(send, { type: 'blob-get', hash, offset: received }, 'blob-get')
        if (answer.hash !== hash) throw new SyncStopped('interrupted', 'invalid-response')
        if (answer.total === null) throw new SyncSkipChat('unresolved-attachments', chatId, 'pc')
        if (answer.total > limits.blobChars) throw new SyncSkipChat('attachment-too-large', chatId)
        total ??= answer.total
        if (answer.total !== total || answer.offset !== received || received + answer.data.length > total) break
        if (answer.data.length === 0 && received < total) throw new SyncStopped('interrupted', 'transport')
        pieces.push(answer.data)
        received += answer.data.length
        run.moved(answer.data.length)
        if (received < total) continue
        const value = pieces.join('')
        if ((await blobs.hash(value)) !== hash) break
        blobs.protect([key])
        await blobs.write(key, value, hash)
        run.moved(0, 1)
        return
      }
    }
    throw new SyncSkipChat('attachments', chatId)
  }

  /** Makes sure the files of an incoming chat are stored here, before any lock is taken. */
  async function fetchFiles(send: SyncSend, chatId: string, keys: readonly string[], run: Transfers): Promise<void> {
    for (const [hash, kind] of namedBlobs(keys)) {
      const found = (await blobs?.find(hash)) ?? []
      if (found.length) {
        blobs?.protect(found)
      } else {
        await download(send, chatId, syncBlobKey(kind, hash), hash, run)
        run.onPc.add(hash)
      }
    }
  }

  /** Takes over one chat of the PC's answer under one lock. */
  async function apply<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    send: SyncSend,
    payload: SyncChatPayload,
    allowDelete: boolean,
    run: Transfers
  ) {
    const { chatId, record: theirs } = payload
    let content: C | null = null
    const incoming = (): C => {
      if (content) return content
      if (payload.content === null || theirs.hash === null) {
        // `same` without the content here means this chat moved on since it was sent.
        const reason = payload.withheld === 'same' ? 'conflict' : (payload.withheld ?? 'invalid-content')
        throw new SyncSkipChat(reason, chatId)
      }
      content = device.checkIncoming(payload.content, chatId, theirs.hash)
      return content
    }
    if (payload.content !== null) await fetchFiles(send, chatId, device.blobKeys(incoming()), run)
    return device.retrying(() =>
      device.run(chatId, async (store) => {
        const chat = await device.load(store, chatId)
        const write = chat.starter
          ? buildWrite(chat.state, 'take', buildRecord(theirs.heads, theirs.history, theirs.hash, theirs.merged))
          : planPhoneApply(chat.state, theirs, device.newId).write
        return write ? device.execute(store, chat, write, incoming, allowDelete) : null
      })
    )
  }

  /**
   * Which deletions would really be applied, told from the full records. Those over the limit are held back
   * unless the user confirmed them.
   */
  async function countDeletions<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    send: SyncSend,
    mine: Map<string, SyncHead>,
    theirs: Map<string, SyncHead>,
    confirmed: ReadonlySet<string>,
    result: SyncItems
  ) {
    const here: string[] = []
    const there: string[] = []
    for (const [chatId, head] of mine) {
      const other = theirs.get(chatId)
      if (!other || (head.hash === null) === (other.hash === null)) continue
      const response = await ask(send, { type: 'record', kind: device.kind, chatId }, 'record')
      let record: VersionRecord | null = null
      try {
        record = (await committed(device, chatId))?.record ?? null
      } catch (error) {
        result.skipped.push({ chatId, side: 'phone', reason: skipReason(error) })
      }
      if (!record || !response.record) continue
      const { relation } = compareVersions(record, response.record)
      if (relation === 'behind' && response.record.hash === null && record.hash !== null) here.push(chatId)
      if (relation === 'ahead' && record.hash === null && response.record.hash !== null) there.push(chatId)
    }
    const excessive = (ids: string[], heads: Map<string, SyncHead>) => {
      const open = ids.filter((id) => !confirmed.has(id))
      const chats = [...heads.values()].filter((head) => head.hash !== null).length
      return (
        open.length > deletionLimits.max ||
        (open.length > deletionLimits.shareFloor && open.length > chats * deletionLimits.share)
      )
    }
    const tooMany = excessive(here, mine) || excessive(there, theirs)
    const allowed = new Set([...here, ...there].filter((id) => !tooMany || confirmed.has(id)))
    const held = (ids: string[]) => ids.filter((id) => !allowed.has(id))
    if (held(here).length || held(there).length) result.needsConfirmation = { here: held(here), there: held(there) }
    return { allowed, held: new Set([...held(here), ...held(there)]) }
  }

  async function exchange<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    send: SyncSend,
    confirmed: ReadonlySet<string>,
    result: SyncItems,
    run: Transfers,
    /** Told which chats are deleted on either side, before anything is written. */
    beforeWrites?: (gone: (chatId: string) => boolean) => Promise<void>
  ): Promise<void> {
    const failed = await device.commitAll()
    const response = await ask(send, { type: 'heads', kind: device.kind }, 'heads')
    if (response.unsupported) return

    const excluded = new Set<string>()
    for (const [chatId, reason] of failed) {
      result.skipped.push({ chatId, side: 'phone', reason })
      excluded.add(chatId)
    }
    for (const { chatId, reason } of response.skipped) {
      result.skipped.push({ chatId, side: 'pc', reason })
      excluded.add(chatId)
    }

    const mine = new Map<string, SyncHead>()
    for (const entry of await device.list()) {
      if (entry.recordState !== 'versioned' || excluded.has(entry.id)) continue
      mine.set(entry.id, { chatId: entry.id, heads: entry.heads, hash: entry.hash })
    }
    const theirs = new Map(response.chats.map((head) => [head.chatId, head]))

    const differing = orderCopiesFirst(
      [...new Set([...mine.keys(), ...theirs.keys()])].filter(
        (id) => !excluded.has(id) && !sameHead(mine.get(id), theirs.get(id))
      )
    )
    const deletions = await countDeletions(device, send, mine, theirs, confirmed, result)

    const here = new Set((await device.list()).filter((entry) => entry.present).map((entry) => entry.id))
    await beforeWrites?.((id) => !here.has(id) || theirs.get(id)?.hash === null)
    // Copies this device lacks and may get next time: until then, the chat they came from is not replaced.
    const waiting = new Set<string>()
    const transient = (reason: SyncSkipReason) =>
      reason.startsWith('busy:') || reason === 'failed' || reason === 'conflict' || reason === 'attachments'
    /** Records a chat skipped while working on it. A stopped sync goes on up. */
    const skip = (chatId: string, error: unknown) => {
      if (error instanceof SyncStopped) throw error
      const reason = skipReason(error)
      const side = (error instanceof SyncSkipChat && error.side) || 'phone'
      result.skipped.push({ chatId, side, reason })
      if (transient(reason) && !here.has(chatId)) waiting.add(chatId)
    }
    for (const chatId of differing) {
      if (deletions.held.has(chatId)) continue
      const allowDelete = deletions.allowed.has(chatId)
      if ([...waiting].some((id) => id.startsWith(chatId + COPY_SEPARATOR))) {
        result.skipped.push({ chatId, side: 'phone', reason: 'copy-first' })
        continue
      }
      let payload: SyncChatPayload | null = null
      /** Why a file of this chat stays here. The PC may not need it. */
      let unsent: SyncSkipChat | null = null
      try {
        const current = await committed(device, chatId)
        if (current) {
          payload = device.payload(current.chat, current.record)
          if (payload.content !== null) {
            try {
              await sendFiles(send, current.chat, namedBlobs(device.blobKeys(payload.content as C)), run)
            } catch (error) {
              if (!(error instanceof SyncSkipChat)) throw error
              unsent = error
              payload = { chatId, record: current.record, content: null, withheld: 'attachments' }
            }
          }
        }
      } catch (error) {
        skip(chatId, error)
        continue
      }
      const answer = await ask(send, { type: 'chat', kind: device.kind, chatId, allowDelete, mine: payload }, 'chat')
      if (answer.chatId !== chatId) throw new SyncStopped('interrupted', 'invalid-response')
      result.sent.push(...answer.changed)
      result.deletedThere.push(...answer.deleted)
      result.copies.push(...answer.copies)
      for (const entry of answer.skipped) {
        // The PC did need the file: say why it did not get it.
        if (unsent && entry.chatId === chatId && entry.reason === 'unresolved-attachments') {
          result.skipped.push({ chatId, side: unsent.side ?? 'phone', reason: unsent.reason })
        } else {
          result.skipped.push({ ...entry, side: 'pc' })
        }
      }

      const family = rootChatId(chatId)
      for (const incoming of answer.chats) {
        const id = incoming.chatId
        // Only the chat asked about and its own copies.
        if (id !== chatId && !id.startsWith(family + COPY_SEPARATOR)) {
          throw new SyncStopped('interrupted', 'invalid-response')
        }
        try {
          const outcome = await apply(device, send, incoming, id === chatId && allowDelete, run)
          if (outcome?.changed) result.received.push(id)
          if (outcome?.deleted) result.deletedHere.push(id)
          waiting.delete(id)
        } catch (error) {
          skip(id, error)
          if (id !== chatId) {
            result.skipped.push({ chatId, side: 'phone', reason: 'copy-first' })
            break
          }
        }
      }
    }
  }

  async function once(
    send: SyncSend,
    { confirmedDeletions = [], confirmedCharacterDeletions = [], onProgress }: SyncRunOptions
  ): Promise<SyncResult> {
    const run: Transfers = {
      files: 0,
      chars: 0,
      onPc: new Set(),
      moved(chars, files = 0) {
        run.chars += chars
        run.files += files
        try {
          onProgress?.({ files: run.files, chars: run.chars })
        } catch {
          // Showing progress must not break a sync.
        }
      },
    }
    const result: SyncResult = { status: 'complete', error: null, ...noItems(), characters: noItems() }
    /** Records why a part stopped, the first reason only. Returns whether the other part is pointless. */
    const stopped = (error: unknown): boolean => {
      const code = error instanceof SyncStopped ? error.code : 'local'
      if (result.status === 'complete') {
        result.status = error instanceof SyncStopped ? error.status : 'interrupted'
        result.error = code
      }
      return code !== 'local' && code !== 'too-many-chats'
    }
    const { folders } = options
    /** Folders need their chats, so they are left alone if the chats did not sync. */
    let fileFolders = !!folders
    try {
      await exchange(chats, send, new Set(confirmedDeletions), result, run, async (gone) => {
        if (!folders) return
        try {
          await forgetFilings(folders, gone)
        } catch {
          fileFolders = false
          stopped(new SyncStopped('interrupted', 'local'))
        }
      })
    } catch (error) {
      fileFolders = false
      if (stopped(error)) return result
    }
    if (characters) {
      try {
        await exchange(characters, send, new Set(confirmedCharacterDeletions), result.characters, run)
      } catch (error) {
        stopped(error)
      }
    }
    if (folders && fileFolders) {
      try {
        result.folders = await syncFolders(folders, (request) => ask(send, request, 'folders'))
      } catch (error) {
        stopped(error)
      }
    }
    return result
  }

  let queue: Promise<unknown> = Promise.resolve()
  return {
    sync(send, options = {}) {
      const result = queue.then(() => once(send, options))
      queue = result
      return result
    },
  }
}
