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
import { type LoadedChat, SyncDevice, type SyncDeviceOptions, skipReason } from './chat'
import { checkIncomingContent, SyncSkipChat } from './content'
import {
  envelope,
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

export interface SyncHost {
  /** Answers one request. Never throws; requests are handled one at a time. */
  handle(request: unknown): Promise<SyncMessage<SyncResponse>>
}

export function createSyncHost(options: SyncDeviceOptions): SyncHost {
  const device = new SyncDevice(options)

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
        throw new SyncSkipChat(mine.withheld === 'local-path' ? 'local-path' : 'attachments', chatId)
      }
      content = checkIncomingContent(mine.content, chatId, theirs.hash, device.resolve, device.limits)
      return content
    }
    // Refuse a bad chat before anything is written for it.
    if (mine.content !== null) incoming()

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
    try {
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
