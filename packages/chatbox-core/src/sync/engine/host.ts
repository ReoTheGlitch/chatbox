/** The PC's side: it only answers. It is the only side that resolves a clash. */
import { COPY_SEPARATOR, orderCopiesFirst, planHubChat, planHubCopy, rootChatId } from '../clash-plan'
import {
  buildRecord,
  buildWrite,
  type ChatState,
  type ChatWrite,
  commitVersion,
  compareVersions,
} from '../version-record'
import { parseSyncBlobKey, readBlob, syncBlobKey } from './blobs'
import { SyncCharacterDevice } from './character'
import { SyncDevice, type SyncDeviceOptions } from './chat'
import { SyncSkipChat } from './content'
import { type LoadedItem, type SyncItemDevice, skipReason } from './device'
import { answerFolders } from './folders'
import {
  envelope,
  MAX_PIECE_CHARS,
  parseRequest,
  type SyncChatPayload,
  type SyncHead,
  type SyncKind,
  type SyncMessage,
  type SyncRequest,
  type SyncResponse,
  type SyncSkip,
} from './protocol'

type ChatRequest = Extract<SyncRequest, { type: 'chat' }>
type ChatResponse = Extract<SyncResponse, { type: 'chat' }>
type PutRequest = Extract<SyncRequest, { type: 'blob-put' }>
type GetRequest = Extract<SyncRequest, { type: 'blob-get' }>

/** Files being fetched that are kept in memory, one per phone that is likely to fetch at once. */
const MAX_SERVING = 3
/** A file no piece of was asked for this long is dropped. */
const SERVING_IDLE_MS = 60_000
/** Unfinished uploads kept at once; the oldest is dropped. */
const MAX_UPLOADS = 4

interface Upload {
  total: number
  received: number
  pieces: string[]
}

export interface SyncHost {
  /** Answers one request. Never throws; requests are handled one at a time. */
  handle(request: unknown): Promise<SyncMessage<SyncResponse>>
}

export function createSyncHost(options: SyncDeviceOptions): SyncHost {
  const chats = new SyncDevice(options)
  const characters = options.characters && new SyncCharacterDevice(options.characters, options)
  const { blobs, limits } = chats
  const uploads = new Map<string, Upload>()
  /** Files being served, so each is read once; the least recently used first. */
  const serving = new Map<string, string>()
  let idle: ReturnType<typeof setTimeout> | undefined

  /** Keeps a file for its next piece, within the number and the total size. */
  function keep(hash: string, value: string): void {
    serving.delete(hash)
    if (value.length <= limits.servingChars) serving.set(hash, value)
    let total = 0
    for (const held of serving.values()) total += held.length
    for (const [oldest, held] of serving) {
      if (serving.size <= MAX_SERVING && total <= limits.servingChars) break
      serving.delete(oldest)
      total -= held.length
    }
  }

  async function missing(hashes: readonly string[]): Promise<SyncResponse> {
    const lacking: string[] = []
    for (const hash of new Set(hashes)) {
      const found = (await blobs?.find(hash)) ?? []
      // Kept until the chat that needs it arrives.
      if (found.length) blobs?.protect(found)
      else lacking.push(hash)
    }
    return { type: 'blobs', missing: lacking }
  }

  async function put({ hash, kind, total, offset, data }: PutRequest): Promise<SyncResponse> {
    const answer = (status: 'more' | 'stored' | 'refused', received = 0): SyncResponse => {
      if (status !== 'more') uploads.delete(hash)
      return { type: 'blob-put', hash, status, received }
    }
    if (!blobs || total > limits.blobChars) return answer('refused')
    const found = await blobs.find(hash)
    if (found.length) {
      blobs.protect(found)
      return answer('stored', total)
    }
    if (offset === 0) {
      uploads.delete(hash)
      uploads.set(hash, { total, received: 0, pieces: [] })
      if (uploads.size > MAX_UPLOADS) uploads.delete(uploads.keys().next().value as string)
    }
    const upload = uploads.get(hash)
    if (!upload) return answer('more')
    if (total !== upload.total || (offset === upload.received && offset + data.length > total)) return answer('refused')
    if (offset !== upload.received) return answer('more', upload.received)
    upload.pieces.push(data)
    upload.received += data.length
    if (upload.received < total) return answer('more', upload.received)
    uploads.delete(hash)
    const value = upload.pieces.join('')
    if ((await blobs.hash(value)) !== hash) return answer('refused')
    const key = syncBlobKey(kind, hash)
    blobs.protect([key])
    await blobs.write(key, value, hash)
    return answer('stored', total)
  }

  async function get({ hash, offset }: GetRequest): Promise<SyncResponse> {
    const value = serving.get(hash) ?? (blobs ? await readBlob(blobs, hash) : null)
    if (value === null) return { type: 'blob-get', hash, total: null, offset, data: '' }
    const data = value.slice(offset, offset + Math.min(limits.pieceChars, MAX_PIECE_CHARS))
    if (offset + data.length >= value.length) serving.delete(hash)
    else keep(hash, value)
    clearTimeout(idle)
    if (serving.size) idle = setTimeout(() => serving.clear(), SERVING_IDLE_MS)
    return { type: 'blob-get', hash, total: value.length, offset, data }
  }

  /** Before anything is written for a chat: all its files must be here. */
  async function requireFiles(chatId: string, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const hash = parseSyncBlobKey(key)?.hash
      const found = hash && blobs ? await blobs.find(hash) : []
      if (!found.length) throw new SyncSkipChat('attachments', chatId)
      blobs?.protect(found)
    }
  }

  async function heads<S, L extends LoadedItem, C>(device: SyncItemDevice<S, L, C>): Promise<SyncResponse> {
    const skipped = await device.commitAll()
    const found: SyncHead[] = []
    for (const entry of await device.list()) {
      if (skipped.has(entry.id) || entry.recordState !== 'versioned') continue
      found.push({ chatId: entry.id, heads: entry.heads, hash: entry.hash })
    }
    if (Math.max(found.length, skipped.size) > limits.chats) return { type: 'error', code: 'too-many-chats' }
    return {
      type: 'heads',
      kind: device.kind,
      chats: found,
      skipped: [...skipped].map(([chatId, reason]) => ({ chatId, reason })),
    }
  }

  const committed = <S, L extends LoadedItem, C>(device: SyncItemDevice<S, L, C>, chatId: string) =>
    device.run(chatId, async (store) => {
      const chat = await device.load(store, chatId)
      const record = await device.commit(store, chat)
      return record && { chat, record }
    })

  /** Writes the phone's version into the PC's chats, keeping the losing version of a clash as its own chat. */
  async function merge<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    request: ChatRequest,
    response: ChatResponse
  ): Promise<void> {
    const mine = request.mine as SyncChatPayload
    const theirs = mine.record
    const chatId = request.chatId
    let content: C | null = null
    const incoming = (): C => {
      if (content) return content
      if (mine.content === null || theirs.hash === null) {
        const reason =
          mine.withheld === 'attachments'
            ? 'unresolved-attachments'
            : mine.withheld === 'local-path'
              ? 'local-path'
              : 'invalid-content'
        throw new SyncSkipChat(reason, chatId)
      }
      content = device.checkIncoming(mine.content, chatId, theirs.hash)
      return content
    }
    // Refuse a bad chat before anything is written for it.
    if (mine.content !== null) await requireFiles(chatId, device.blobKeys(incoming()))

    const execute = (write: ChatWrite) =>
      device.run(write.chatId, async (store) => {
        const chat = await device.load(store, write.chatId)
        const outcome = await device.execute(store, chat, write, incoming, request.allowDelete)
        if (outcome.changed && !response.changed.includes(write.chatId)) response.changed.push(write.chatId)
        if (outcome.deleted) response.deleted.push(write.chatId)
        if (write.reason === 'copy-created') response.copies.push(write.chatId)
      })

    const read = (id: string) => device.run(id, async (store) => device.load(store, id))

    /** Every local copy in this chat's family, deleted ones included. */
    async function copies(): Promise<ChatState[]> {
      const prefix = rootChatId(chatId) + COPY_SEPARATOR
      const states: ChatState[] = []
      for (const entry of await device.list()) {
        if (!entry.id.startsWith(prefix)) continue
        try {
          states.push((await read(entry.id)).state)
        } catch (error) {
          // A busy copy makes the whole chat wait; a damaged one is left out and never claimed as a keeper.
          if (skipReason(error).startsWith('busy:')) throw new SyncSkipChat(skipReason(error), chatId)
        }
      }
      return states
    }

    await device.retrying(async () => {
      // An untouched starter has no version of its own: it is simply replaced.
      const replaced = await device.run(chatId, async (store) => {
        const chat = await device.load(store, chatId)
        if (!chat.starter) return false
        const record = buildRecord(theirs.heads, theirs.history, theirs.hash, theirs.merged)
        const write = buildWrite(chat.state, 'take', record)
        const outcome = await device.execute(store, chat, write, incoming, request.allowDelete)
        if (outcome.changed) response.changed.push(chatId)
        if (outcome.deleted) response.deleted.push(chatId)
        return true
      })
      if (replaced) return

      const input = async () => {
        const chat = await read(chatId)
        const commit = commitVersion(chat.state, device.newId)
        const current = commit.status === 'absent' ? null : commit.record
        const clash = compareVersions(current, theirs).relation === 'clash'
        return {
          chat: chat.state,
          theirs,
          copies: clash ? await copies() : [],
          newId: device.newId,
          movesCopies: device.movesCopies,
        }
      }

      const first = await input()
      const plan = planHubCopy(first)
      // Without the phone's content no copy can be made: find out before writing.
      if (plan.writes.some((write) => write.content === 'incoming')) incoming()
      for (const write of plan.writes) await execute(write)
      const second = planHubChat({ ...(await input()), copyId: plan.copyId })
      for (const write of second.writes) await execute(write)
      const copyId = second.copyId
      if (copyId !== null && !response.chats.some((chat) => chat.chatId === copyId)) {
        response.chats.push({ chatId: copyId, record: theirs, content: null })
      }
    })
  }

  /**
   * Copies holding the phone's version. They go with every answer for the chat, a repeated request's too,
   * so the phone never replaces its version before it has the copy.
   */
  async function keepers<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    chatId: string,
    heads: readonly string[]
  ): Promise<string[]> {
    const wanted = new Set(heads)
    return orderCopiesFirst(
      (await device.list())
        .filter(
          (entry) =>
            entry.id.startsWith(chatId + COPY_SEPARATOR) &&
            entry.recordState === 'versioned' &&
            entry.heads.some((head) => wanted.has(head))
        )
        .map((entry) => entry.id)
    )
  }

  async function chat<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    request: ChatRequest
  ): Promise<SyncResponse> {
    const { chatId, mine } = request
    const response: ChatResponse = {
      type: 'chat',
      kind: device.kind,
      chatId,
      chats: [],
      changed: [],
      deleted: [],
      copies: [],
      skipped: [],
    }
    try {
      if (mine) {
        if (mine.chatId !== chatId) throw new SyncSkipChat('id-mismatch', chatId)
        if ((mine.record.hash === null) !== (mine.content === null && !mine.withheld)) {
          throw new SyncSkipChat('invalid-content', chatId)
        }
        await merge(device, request, response)
      }
      // `merge` only noted which copy holds the losing version; it is read now, and goes first.
      const noted = response.chats.map((entry) => entry.chatId)
      const ids = [...new Set([...(mine ? await keepers(device, chatId, mine.record.heads) : []), ...noted]), chatId]
      response.chats = []
      for (const id of ids) {
        const current = await committed(device, id)
        if (!current) continue
        const payload = device.payload(current.chat, current.record)
        // The phone has this content already.
        if (mine && id === chatId && payload.content !== null && payload.record.hash === mine.record.hash) {
          response.chats.push({ chatId: id, record: payload.record, content: null, withheld: 'same' })
        } else {
          response.chats.push(payload)
        }
      }
    } catch (error) {
      response.chats = []
      const skip: SyncSkip = { chatId, reason: skipReason(error) }
      response.skipped.push(skip)
    }
    return response
  }

  async function record<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    chatId: string
  ): Promise<SyncResponse> {
    const { kind } = device
    try {
      const current = await committed(device, chatId)
      return { type: 'record', kind, chatId, record: current?.record ?? null, skipped: [] }
    } catch (error) {
      return { type: 'record', kind, chatId, record: null, skipped: [{ chatId, reason: skipReason(error) }] }
    }
  }

  type KindRequest = Extract<SyncRequest, { kind: SyncKind }>

  function about<S, L extends LoadedItem, C>(
    device: SyncItemDevice<S, L, C>,
    request: KindRequest
  ): Promise<SyncResponse> {
    if (request.type === 'heads') return heads(device)
    return request.type === 'chat' ? chat(device, request) : record(device, request.chatId)
  }

  /** The answer of a PC that has no store for characters. */
  function without(request: KindRequest): SyncResponse {
    const { kind } = request
    if (request.type === 'heads') return { type: 'heads', kind, chats: [], skipped: [], unsupported: true }
    const { chatId } = request
    const skipped: SyncSkip[] = [{ chatId, reason: 'failed' }]
    return request.type === 'record'
      ? { type: 'record', kind, chatId, record: null, skipped }
      : { type: 'chat', kind, chatId, chats: [], changed: [], deleted: [], copies: [], skipped }
  }

  async function answer(input: unknown): Promise<SyncResponse> {
    const parsed = parseRequest(input)
    if (!parsed.ok) return { type: 'error', code: parsed.code }
    const { request } = parsed
    try {
      if (request.type === 'blobs') return await missing(request.hashes)
      if (request.type === 'blob-put') return await put(request)
      if (request.type === 'blob-get') return await get(request)
      if (request.type === 'folders') {
        if (options.folders) return await answerFolders(options.folders, request)
        return {
          type: 'folders',
          epoch: '',
          folders: [],
          chats: {},
          common: { folders: [], chats: {}, alone: {} },
          changedFolders: [],
          movedChats: [],
          unsupported: true,
        }
      }
      if (request.kind === 'chat') return await about(chats, request)
      return characters ? await about(characters, request) : without(request)
    } catch {
      return { type: 'error', code: 'failed' }
    }
  }

  let queue: Promise<unknown> = Promise.resolve()
  return {
    handle(request) {
      const result = queue.then(async () => envelope(await answer(request)))
      queue = result.catch(() => undefined)
      return result
    },
  }
}
