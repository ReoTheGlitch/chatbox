/**
 * The two sides of a sync exchange and backup import, as plans.
 * Rules: docs/technical/lan-sync-design.md, "Rules in detail".
 *
 * Only the PC resolves clashes. A conflict copy's id is its parent's id, the separator, then a derived part,
 * so chat ids of ordinary chats must not contain the separator.
 */
import {
  buildRecord,
  buildWrite,
  type ChatState,
  type ChatWrite,
  type Comparison,
  commitVersion,
  compareVersions,
  deriveId,
  type IdGenerator,
  isVersioned,
  planTake,
  planUnite,
  sharesId,
  VERSION_RECORD_FORMAT,
  type VersionRecord,
  withoutIds,
} from './version-record'

export const COPY_SEPARATOR = '~'

export const parentChatId = (chatId: string): string | null => {
  const cut = chatId.lastIndexOf(COPY_SEPARATOR)
  return cut > 0 ? chatId.slice(0, cut) : null
}

export const rootChatId = (chatId: string): string => chatId.split(COPY_SEPARATOR)[0]

/** Deepest copies first, so a chat is never replaced before the copy of its losing version has arrived. */
export function orderCopiesFirst(chatIds: readonly string[]): string[] {
  const depth = (id: string) => id.split(COPY_SEPARATOR).length
  return [...chatIds].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0))
}

/** The state a chat is in after a write. */
function after(write: ChatWrite): ChatState {
  const hash = write.content === 'keep' ? write.expect.hash : 'reset' in write.record ? null : write.record.hash
  return { chatId: write.chatId, hash, record: write.record }
}

export interface ApplyPlan {
  relation: Comparison['relation']
  /** Commit, compare and replace, all in one atomic unit; null if nothing has to be written. */
  write: ChatWrite | null
}

/** Commit, compare again, then take or unite. A clash only gets the commit. */
function reconcile(chat: ChatState, theirs: VersionRecord, newId: IdGenerator) {
  const commit = commitVersion(chat, newId)
  const mine = commit.status === 'absent' ? null : commit.record
  const committed: ChatState = { ...chat, record: mine }
  const comparison = compareVersions(mine, theirs)
  let write = commit.status === 'new' ? commit.write : null
  if (comparison.relation === 'behind' || comparison.relation === 'same') {
    const merge = comparison.relation === 'behind' ? planTake(committed, theirs) : planUnite(committed, theirs)
    write = { ...merge, expect: { hash: chat.hash, record: chat.record } }
  }
  return { comparison, committed, mine, write }
}

/**
 * Phone side, one chat of the PC's answer. Never resolves a clash: this device has not yet sent its changes.
 * Apply the chats in `orderCopiesFirst` order.
 */
export function planPhoneApply(chat: ChatState, theirs: VersionRecord, newId: IdGenerator): ApplyPlan {
  const { comparison, write } = reconcile(chat, theirs, newId)
  return { relation: comparison.relation, write }
}

export interface HubInput {
  chat: ChatState
  /** The phone's record of the same chat id. */
  theirs: VersionRecord
  /** Every local chat, deleted ones included, whose id starts with the root chat id and the separator. */
  copies: readonly ChatState[]
  newId: IdGenerator
  /**
   * False where content and record are not written together: a crash then leaves a version that claims to follow
   * the one before it without having seen it, and moving a copy forward on that claim would drop the copy's content.
   */
  movesCopies?: boolean
}

export interface HubCopyPlan {
  /** Apply in order; each is its own atomic unit. */
  writes: ChatWrite[]
  /** Where the losing version lives; null if there is nothing to preserve. Pass it to planHubChat. */
  copyId: string | null
}

const headsOf = (chat: ChatState): string[] => (isVersioned(chat.record) ? chat.record.heads : [])

/**
 * PC write 1: the losing version must exist as its own chat before anything is replaced.
 * A delete against an edit makes no copy.
 */
export function planHubCopy({ chat, theirs, copies, newId, movesCopies = true }: HubInput): HubCopyPlan {
  const writes: ChatWrite[] = []
  const commit = commitVersion(chat, newId)
  if (commit.status === 'new') {
    writes.push(commit.write)
  }
  const mine = commit.status === 'absent' ? null : commit.record
  if (compareVersions(mine, theirs).relation !== 'clash' || chat.hash === null || theirs.hash === null) {
    return { writes, copyId: null }
  }

  const states = new Map(copies.map((copy) => [copy.chatId, copy]))
  const known = [...states.values()]
    .filter((copy) => copy.record !== null)
    .sort((a, b) => (a.chatId < b.chatId ? -1 : 1))
  const prefix = chat.chatId + COPY_SEPARATOR

  // A copy already holds that head, or that content.
  const rootPrefix = rootChatId(chat.chatId) + COPY_SEPARATOR
  const holder =
    known.find((copy) => copy.chatId.startsWith(prefix) && sharesId(theirs.heads, headsOf(copy))) ??
    known.find((copy) => copy.chatId.startsWith(rootPrefix) && copy.hash === theirs.hash)
  if (holder) {
    return { writes, copyId: holder.chatId }
  }

  // The phone went on typing on a line already copied, and has never seen the PC's line: move that copy forward.
  for (const copy of movesCopies ? known : []) {
    if (!copy.chatId.startsWith(prefix) || copy.chatId.slice(prefix.length).includes(COPY_SEPARATOR)) {
      continue
    }
    const result = commitVersion(copy, newId)
    if (result.status === 'new') {
      writes.push(result.write)
    }
    if (result.status === 'absent' || copy.hash === null) {
      continue
    }
    const record = result.record
    const seenTheirs = [...theirs.history, ...theirs.heads]
    if (sharesId(record.heads, theirs.history) && !sharesId(record.merged, seenTheirs)) {
      const moved = buildRecord(
        theirs.heads,
        [...record.history, ...theirs.history, ...record.heads],
        theirs.hash,
        record.merged
      )
      writes.push(buildWrite({ ...copy, record }, 'copy-moved-forward', moved))
      return { writes, copyId: copy.chatId }
    }
  }

  const base = prefix + deriveId(['copy', chat.chatId, [...theirs.heads].sort()])
  // An existing chat under that id counts only if it still knows this version (an import makes it forget).
  const occupied = (state: ChatState | undefined) => !!state && (state.record !== null || state.hash !== null)
  const knows = (state: ChatState | undefined) =>
    !!state && isVersioned(state.record) && sharesId(theirs.heads, [...state.record.heads, ...state.record.history])
  let copyId = base
  for (let n = 1; occupied(states.get(copyId)) && !knows(states.get(copyId)); n++) {
    copyId = `${base}.${n}`
  }
  if (!occupied(states.get(copyId))) {
    const record = buildRecord(theirs.heads, theirs.history, theirs.hash, [])
    writes.push(buildWrite({ chatId: copyId, hash: null, record: null }, 'copy-created', record))
  }
  return { writes, copyId }
}

export interface HubChatPlan {
  relation: Comparison['relation']
  /** Apply in order; each is its own atomic unit. The last copy writes come before the chat itself. */
  writes: ChatWrite[]
  copyId: string | null
}

/**
 * PC write 2: the chat itself, planned from a fresh read after write 1.
 * The PC user may have typed since write 1, so write 1 is repeated here if it is now needed.
 */
export function planHubChat(input: HubInput & { copyId: string | null }): HubChatPlan {
  const { theirs, newId } = input
  const first = planHubCopy(input)
  const writes = [...first.writes]
  const copyId = first.copyId ?? input.copyId

  const states = new Map(input.copies.map((copy) => [copy.chatId, copy]))
  let chat = input.chat
  for (const write of first.writes) {
    if (write.chatId === chat.chatId) {
      chat = after(write)
    } else {
      states.set(write.chatId, after(write))
    }
  }

  const { comparison, committed, mine, write } = reconcile(chat, theirs, newId)
  if (comparison.relation !== 'clash' || !mine) {
    if (write) {
      writes.push(write)
    }
    return { relation: comparison.relation, writes, copyId }
  }

  // Whoever knows these heads has seen the PC's line. Written before the chat: if cut off, the worst case is one more copy.
  const copy = copyId === null ? undefined : states.get(copyId)
  if (copy && isVersioned(copy.record) && withoutIds(mine.heads, copy.record.merged).length) {
    const record = buildRecord(copy.record.heads, copy.record.history, copy.record.hash, [
      ...copy.record.merged,
      ...mine.heads,
    ])
    writes.push({
      chatId: copy.chatId,
      reason: 'copy-merged',
      expect: { hash: copy.hash, record: copy.record },
      record,
      content: 'keep',
      saveRecovery: false,
    })
  }

  // The PC wins, except that an edit beats a delete.
  const deletedHere = committed.hash === null
  const open = deletedHere ? comparison.theirsOnly : comparison.mineOnly
  const record = buildRecord(
    // Empty only if each side lists the other's version as superseded, which honest histories cannot do.
    open.length ? open : deletedHere ? theirs.heads : mine.heads,
    [...mine.history, ...mine.heads, ...theirs.history, ...theirs.heads],
    deletedHere ? theirs.hash : committed.hash,
    mine.merged
  )
  const settled = buildWrite(committed, 'clash-settled', record)
  writes.push({ ...settled, expect: { hash: chat.hash, record: chat.record } })
  return { relation: 'clash', writes, copyId }
}

export interface ImportInput {
  /** The chat about to be overwritten or created by the import. */
  chat: ChatState
  /** The parent chat if `chat` is a conflict copy (see parentChatId), otherwise null. */
  parent: ChatState | null
}

/**
 * Backup import into the app: forget heads and history, then write. Without this an old backup looks like
 * the newest edit. Importing over a conflict copy also makes the parent stop claiming that version is kept.
 * Apply in order; the importer supplies the content of the 'import-reset' write.
 */
export function planImport({ chat, parent }: ImportInput): ChatWrite[] {
  const writes: ChatWrite[] = []
  const claimed = headsOf(chat)
  if (parent && isVersioned(parent.record) && sharesId(claimed, parent.record.history)) {
    const record: VersionRecord = { ...parent.record, history: withoutIds(parent.record.history, claimed) }
    writes.push({
      chatId: parent.chatId,
      reason: 'import-parent',
      expect: { hash: parent.hash, record: parent.record },
      record,
      content: 'keep',
      saveRecovery: false,
    })
  }
  writes.push({
    chatId: chat.chatId,
    reason: 'import-reset',
    expect: { hash: chat.hash, record: chat.record },
    record: { format: VERSION_RECORD_FORMAT, reset: true },
    content: 'incoming',
    saveRecovery: chat.hash !== null,
  })
  return writes
}
