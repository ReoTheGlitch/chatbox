/** The PC's side: it only answers. It is the only side that resolves a clash. */
import type { Session } from '../../types/session'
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
import { type LoadedChat, SyncDevice, type SyncDeviceOptions, skipReason } from './chat'
import { blobKeys, checkIncomingContent, SyncSkipChat } from './content'
import {
  envelope,
  MAX_PIECE_CHARS,
  parseRequest,
  type SyncChatPayload,
  type SyncHead,
  type SyncMessage,
  type SyncRequest,
  type SyncResponse,
  type SyncSkip,
} from './protocol'

type ChatRequest = Extract<SyncRequest, { type: 'chat' }>
type ChatResponse = Extract<SyncResponse, { type: 'chat' }>
type PutRequest = Extract<SyncRequest, { type: 'blob-put' }>
type GetRequest = Extract<SyncRequest, { type: 'blob-get' }>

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
  const device = new SyncDevice(options)
  const { blobs, limits } = device
  const uploads = new Map<string, Upload>()
  /** The file being served, so it is read once. */
  let serving: { hash: string; value: string } | null = null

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
    if (serving?.hash !== hash) {
      serving = null
      const value = blobs ? await readBlob(blobs, hash) : null
      if (value === null) return { type: 'blob-get', hash, total: null, offset, data: '' }
      serving = { hash, value }
    }
    const { value } = serving
    const data = value.slice(offset, offset + Math.min(limits.pieceChars, MAX_PIECE_CHARS))
    if (offset + data.length >= value.length) serving = null
    return { type: 'blob-get', hash, total: value.length, offset, data }
  }

  /** Before anything is written for a chat: all its files must be here. */
  async function requireFiles(chatId: string, content: Session): Promise<void> {
    for (const key of blobKeys(content) ?? []) {
      const hash = parseSyncBlobKey(key)?.hash
      const found = hash && blobs ? await blobs.find(hash) : []
      if (!found.length) throw new SyncSkipChat('attachments', chatId)
      blobs?.protect(found)
    }
  }

  async function heads(): Promise<SyncResponse> {
    const skipped = await device.commitAll()
    const chats: SyncHead[] = []
    for (const entry of await device.access.listChats()) {
      if (skipped.has(entry.sessionId) || entry.recordState !== 'versioned') continue
      chats.push({ chatId: entry.sessionId, heads: entry.heads, hash: entry.hash })
    }
    if (Math.max(chats.length, skipped.size) > device.limits.chats) return { type: 'error', code: 'too-many-chats' }
    return { type: 'heads', chats, skipped: [...skipped].map(([chatId, reason]) => ({ chatId, reason })) }
  }

  const committed = (chatId: string) =>
    device.run(chatId, async (store) => {
      const chat = await device.load(store, chatId)
      const record = await device.commit(store, chat)
      return record && { chat, record }
    })

  /** Writes the phone's version into the PC's chats, keeping the losing version of a clash as its own chat. */
  async function merge(request: ChatRequest, response: ChatResponse): Promise<void> {
    const mine = request.mine as SyncChatPayload
    const theirs = mine.record
    const chatId = request.chatId
    let content: Session | null = null
    const incoming = (): Session => {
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
      content = checkIncomingContent(mine.content, chatId, theirs.hash, device.limits)
      return content
    }
    // Refuse a bad chat before anything is written for it.
    if (mine.content !== null) await requireFiles(chatId, incoming())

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
      for (const entry of await device.access.listChats()) {
        if (!entry.sessionId.startsWith(prefix)) continue
        try {
          states.push((await read(entry.sessionId)).state)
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
        const chat: LoadedChat = await read(chatId)
        const commit = commitVersion(chat.state, device.newId)
        const current = commit.status === 'absent' ? null : commit.record
        const clash = compareVersions(current, theirs).relation === 'clash'
        return { chat: chat.state, theirs, copies: clash ? await copies() : [], newId: device.newId }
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
  async function keepers(chatId: string, heads: readonly string[]): Promise<string[]> {
    const wanted = new Set(heads)
    return orderCopiesFirst(
      (await device.access.listChats())
        .filter(
          (entry) =>
            entry.sessionId.startsWith(chatId + COPY_SEPARATOR) &&
            entry.recordState === 'versioned' &&
            entry.heads.some((head) => wanted.has(head))
        )
        .map((entry) => entry.sessionId)
    )
  }

  async function chat(request: ChatRequest): Promise<SyncResponse> {
    const { chatId, mine } = request
    const response: ChatResponse = {
      type: 'chat',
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
        await merge(request, response)
      }
      // `merge` only noted which copy holds the losing version; it is read now, and goes first.
      const noted = response.chats.map((entry) => entry.chatId)
      const ids = [...new Set([...(mine ? await keepers(chatId, mine.record.heads) : []), ...noted]), chatId]
      response.chats = []
      for (const id of ids) {
        const current = await committed(id)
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

  async function answer(input: unknown): Promise<SyncResponse> {
    const parsed = parseRequest(input)
    if (!parsed.ok) return { type: 'error', code: parsed.code }
    const { request } = parsed
    if (request.type !== 'blob-get') serving = null
    try {
      if (request.type === 'blobs') return await missing(request.hashes)
      if (request.type === 'blob-put') return await put(request)
      if (request.type === 'blob-get') return await get(request)
      if (request.type === 'heads') return await heads()
      if (request.type === 'chat') return await chat(request)
      const { chatId } = request
      try {
        const current = await committed(chatId)
        return { type: 'record', chatId, record: current?.record ?? null, skipped: [] }
      } catch (error) {
        return { type: 'record', chatId, record: null, skipped: [{ chatId, reason: skipReason(error) }] }
      }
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
