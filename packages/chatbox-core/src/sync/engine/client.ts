/** The phone's side: it drives the sync, one chat at a time. */
import type { Session } from '../../types/session'
import { COPY_SEPARATOR, orderCopiesFirst, planPhoneApply, rootChatId } from '../clash-plan'
import { buildRecord, buildWrite, compareVersions, type VersionRecord } from '../version-record'
import { SyncDevice, type SyncDeviceOptions, skipReason } from './chat'
import { checkIncomingContent, SyncSkipChat } from './content'
import {
  envelope,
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

/** Ids and reasons only, never chat text. */
export interface SyncResult {
  /** `interrupted`: what was done stays done; sync again. `incompatible`: nothing was exchanged. */
  status: 'complete' | 'interrupted' | 'incompatible'
  /** `too-many-chats`: the PC has more chats than one sync handles; repeating it will not help. */
  error: 'transport' | 'invalid-response' | 'too-many-chats' | 'host' | 'local' | null
  /** Chats changed here, deletions excluded. */
  received: string[]
  /** Chats changed on the PC, deletions excluded. */
  sent: string[]
  /** Conflict copies the PC made. */
  copies: string[]
  deletedHere: string[]
  deletedThere: string[]
  skipped: { chatId: string; side: 'phone' | 'pc'; reason: SyncSkipReason }[]
  /** Deletions held back because there are too many. Pass their ids as `confirmedDeletions` to apply them. */
  needsConfirmation: { here: string[]; there: string[] } | null
}

export interface SyncClient {
  /** Never throws. A call made while a sync runs waits for it. */
  sync(send: SyncSend, options?: { confirmedDeletions?: readonly string[] }): Promise<SyncResult>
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
  const device = new SyncDevice(options)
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
    const response = parseResponse(raw, device.limits)
    if (response?.type === 'error') {
      if (response.code === 'incompatible') throw new SyncStopped('incompatible', null)
      throw new SyncStopped('interrupted', response.code === 'too-many-chats' ? 'too-many-chats' : 'host')
    }
    if (response?.type !== type) throw new SyncStopped('interrupted', 'invalid-response')
    return response as Extract<SyncResponse, { type: T }>
  }

  const committed = (chatId: string) =>
    device.run(chatId, async (store) => {
      const chat = await device.load(store, chatId)
      const record = await device.commit(store, chat)
      return record && { chat, record }
    })

  /** Takes over one chat of the PC's answer under one lock. */
  function apply(payload: SyncChatPayload, allowDelete: boolean) {
    const { chatId, record: theirs } = payload
    let content: Session | null = null
    const incoming = (): Session => {
      if (content) return content
      if (payload.content === null || theirs.hash === null) {
        // `same` without the content here means this chat moved on since it was sent.
        const reason = payload.withheld === 'same' ? 'conflict' : (payload.withheld ?? 'invalid-content')
        throw new SyncSkipChat(reason, chatId)
      }
      content = checkIncomingContent(payload.content, chatId, theirs.hash, device.resolve, device.limits)
      return content
    }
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
  async function countDeletions(
    send: SyncSend,
    mine: Map<string, SyncHead>,
    theirs: Map<string, SyncHead>,
    confirmed: ReadonlySet<string>,
    result: SyncResult
  ) {
    const here: string[] = []
    const there: string[] = []
    for (const [chatId, head] of mine) {
      const other = theirs.get(chatId)
      if (!other || (head.hash === null) === (other.hash === null)) continue
      const response = await ask(send, { type: 'record', chatId }, 'record')
      let record: VersionRecord | null = null
      try {
        record = (await committed(chatId))?.record ?? null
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

  async function exchange(send: SyncSend, confirmed: ReadonlySet<string>, result: SyncResult): Promise<void> {
    const failed = await device.commitAll()
    const response = await ask(send, { type: 'heads' }, 'heads')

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
    for (const entry of await device.access.listChats()) {
      if (entry.recordState !== 'versioned' || excluded.has(entry.sessionId)) continue
      mine.set(entry.sessionId, { chatId: entry.sessionId, heads: entry.heads, hash: entry.hash })
    }
    const theirs = new Map(response.chats.map((head) => [head.chatId, head]))

    const differing = orderCopiesFirst(
      [...new Set([...mine.keys(), ...theirs.keys()])].filter(
        (id) => !excluded.has(id) && !sameHead(mine.get(id), theirs.get(id))
      )
    )
    const deletions = await countDeletions(send, mine, theirs, confirmed, result)

    // Copies that may apply next time: until they do, the chat they came from is not replaced.
    const waiting = new Set<string>()
    const transient = (reason: SyncSkipReason) =>
      reason.startsWith('busy:') || reason === 'failed' || reason === 'conflict'
    for (const chatId of differing) {
      if (deletions.held.has(chatId)) continue
      const allowDelete = deletions.allowed.has(chatId)
      if ([...waiting].some((id) => id.startsWith(chatId + COPY_SEPARATOR))) {
        result.skipped.push({ chatId, side: 'phone', reason: 'copy-first' })
        continue
      }
      let payload: SyncChatPayload | null = null
      try {
        const current = await committed(chatId)
        if (current) payload = device.payload(current.chat, current.record)
      } catch (error) {
        const reason = skipReason(error)
        result.skipped.push({ chatId, side: 'phone', reason })
        if (transient(reason)) waiting.add(chatId)
        continue
      }
      const answer = await ask(send, { type: 'chat', chatId, allowDelete, mine: payload }, 'chat')
      if (answer.chatId !== chatId) throw new SyncStopped('interrupted', 'invalid-response')
      result.sent.push(...answer.changed)
      result.deletedThere.push(...answer.deleted)
      result.copies.push(...answer.copies)
      result.skipped.push(...answer.skipped.map((skip) => ({ ...skip, side: 'pc' as const })))

      const family = rootChatId(chatId)
      for (const incoming of answer.chats) {
        const id = incoming.chatId
        // Only the chat asked about and its own copies.
        if (id !== chatId && !id.startsWith(family + COPY_SEPARATOR)) {
          throw new SyncStopped('interrupted', 'invalid-response')
        }
        try {
          const outcome = await apply(incoming, id === chatId && allowDelete)
          if (outcome?.changed) result.received.push(id)
          if (outcome?.deleted) result.deletedHere.push(id)
          waiting.delete(id)
        } catch (error) {
          const reason = skipReason(error)
          result.skipped.push({ chatId: id, side: 'phone', reason })
          if (transient(reason)) waiting.add(id)
          if (id !== chatId) {
            result.skipped.push({ chatId, side: 'phone', reason: 'copy-first' })
            break
          }
        }
      }
    }
  }

  async function once(send: SyncSend, confirmedDeletions: readonly string[]): Promise<SyncResult> {
    const result: SyncResult = {
      status: 'complete',
      error: null,
      received: [],
      sent: [],
      copies: [],
      deletedHere: [],
      deletedThere: [],
      skipped: [],
      needsConfirmation: null,
    }
    try {
      await exchange(send, new Set(confirmedDeletions), result)
    } catch (error) {
      result.status = error instanceof SyncStopped ? error.status : 'interrupted'
      result.error = error instanceof SyncStopped ? error.code : 'local'
    }
    return result
  }

  let queue: Promise<unknown> = Promise.resolve()
  return {
    sync(send, { confirmedDeletions = [] } = {}) {
      const result = queue.then(() => once(send, confirmedDeletions))
      queue = result
      return result
    },
  }
}
