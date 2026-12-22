/**
 * Merging the folders of a phone and the PC, and which chat is in which folder. Pure: no storage.
 * Rules: docs/technical/lan-sync-folders.md.
 */
import { z } from 'zod'

export const MAX_FOLDERS = 5_000
export const MAX_FOLDER_MARKS = 10_000
export const MAX_FILINGS = 100_000

/** What travels of a folder. A working directory stays on its device. */
export interface SyncFolder {
  id: string
  name: string
  copilotId?: string
}

/** Chat id to folder id, or null for an unfiled chat. */
export type Filing = Record<string, string | null>

export interface FolderSet {
  folders: SyncFolder[]
  /** Folders the user deleted here. */
  deleted: string[]
}

export interface FolderLayout extends FolderSet {
  /** Every chat the device has. */
  chats: Filing
}

/** What both sides had after their last sync. */
export interface CommonLayout {
  folders: SyncFolder[]
  chats: Filing
  /** Filings of chats only one side had: used only to tell whether a chat was moved since. */
  alone: Filing
}

const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value !== '__proto__', 'reserved id')
const folder = z.strictObject({ id, name: z.string().max(10_000), copilotId: z.string().max(512).optional() })
const folders = z
  .array(folder)
  .max(MAX_FOLDERS)
  .refine((list) => new Set(list.map((entry) => entry.id)).size === list.length, 'duplicate folder id')
export const filingSchema = z
  .record(id, id.nullable())
  .refine((filing) => Object.keys(filing).length <= MAX_FILINGS, 'too many chats')

export const folderSetShape = { folders, deleted: z.array(id).max(MAX_FOLDER_MARKS) }
export const folderLayoutSchema = z.strictObject({ ...folderSetShape, chats: filingSchema })
export const commonLayoutSchema = z.strictObject({ folders, chats: filingSchema, alone: filingSchema })

const filedAs = (filing: Filing, chatId: string): string | null | undefined =>
  Object.hasOwn(filing, chatId) ? filing[chatId] : undefined

/** Folders of `preferred` in its order, those only `other` has after the one they follow there. */
function ordered(preferred: readonly string[], other: readonly string[], keep: ReadonlySet<string>): string[] {
  const result = preferred.filter((entry) => keep.has(entry))
  const placed = new Set(result)
  let previous: string | null = null
  for (const entry of other) {
    if (!keep.has(entry)) continue
    if (!placed.has(entry)) {
      const at = previous === null ? result.length : result.indexOf(previous) + 1
      result.splice(at, 0, entry)
      placed.add(entry)
    }
    previous = entry
  }
  return result
}

export interface MergedLayouts {
  phone: FolderLayout
  pc: FolderLayout
  common: CommonLayout
}

export function mergeFolderLayouts(phone: FolderLayout, pc: FolderLayout, common: CommonLayout | null): MergedLayouts {
  const pcById = new Map(pc.folders.map((entry) => [entry.id, entry]))

  // Two folders for one character are one, under the PC's id.
  const alias = new Map<string, string>()
  for (const entry of phone.folders) {
    if (pcById.has(entry.id) || !entry.copilotId) continue
    const same = pc.folders.find((other) => other.copilotId === entry.copilotId)
    if (same) alias.set(entry.id, same.id)
  }
  const renamed = (value: string | null) => (value === null ? null : (alias.get(value) ?? value))
  const renamedFiling = (filing: Filing): Filing =>
    Object.fromEntries(Object.entries(filing).map(([chatId, value]) => [chatId, renamed(value)]))
  const renamedFolders = (list: readonly SyncFolder[]) => {
    const result = new Map(list.filter((entry) => !alias.has(entry.id)).map((entry) => [entry.id, entry]))
    for (const entry of list) {
      const to = alias.get(entry.id)
      if (to && !result.has(to)) result.set(to, { ...entry, id: to })
    }
    // In the old order.
    const order = [...new Set(list.map((entry) => renamed(entry.id) as string))]
    return order.map((entry) => result.get(entry) as SyncFolder)
  }

  const phoneFolders = renamedFolders(phone.folders)
  const phoneChats = renamedFiling(phone.chats)
  const last = common && {
    folders: renamedFolders(common.folders),
    chats: renamedFiling(common.chats),
    alone: renamedFiling(common.alone),
  }
  const phoneById = new Map(phoneFolders.map((entry) => [entry.id, entry]))
  const lastById = new Map(last?.folders.map((entry) => [entry.id, entry]))

  /** Folders a chat was moved into on this side since the last sync. */
  const movedInto = (chats: Filing) =>
    new Set(
      Object.entries(chats)
        .filter(([chatId, value]) => {
          if (value === null) return false
          if (!last) return true
          const before = filedAs(last.chats, chatId)
          return value !== (before === undefined ? filedAs(last.alone, chatId) : before)
        })
        .map(([, value]) => value as string)
    )
  const movedHere = movedInto(phoneChats)
  const movedThere = movedInto(pc.chats)
  const phoneMarks = new Set(phone.deleted)
  const pcMarks = new Set(pc.deleted)

  const merged = new Map<string, SyncFolder>()
  const removed: string[] = []
  for (const folderId of new Set([...pcById.keys(), ...phoneById.keys()])) {
    const here = phoneById.get(folderId)
    const there = pcById.get(folderId)
    // Missing without a mark is never a deletion.
    if (!there && pcMarks.has(folderId) && !movedHere.has(folderId)) removed.push(folderId)
    else if (!here && phoneMarks.has(folderId) && !movedThere.has(folderId)) removed.push(folderId)
    else if (here && there) {
      const before = lastById.get(folderId)
      const name = before && here.name !== before.name && there.name === before.name ? here.name : there.name
      const copilotId = there.copilotId ?? here.copilotId
      merged.set(folderId, { id: folderId, name, ...(copilotId ? { copilotId } : {}) })
    } else merged.set(folderId, (there ?? here) as SyncFolder)
  }

  const alive = new Set(merged.keys())
  const phoneOrder = phoneFolders.map((entry) => entry.id)
  const pcOrder = pc.folders.map((entry) => entry.id)
  const lastOrder = last?.folders.map((entry) => entry.id) ?? []
  const inAll = new Set(lastOrder.filter((entry) => alive.has(entry) && phoneById.has(entry) && pcById.has(entry)))
  const shape = (order: string[]) => JSON.stringify(order.filter((entry) => inAll.has(entry)))
  const phoneReordered = shape(phoneOrder) !== shape(lastOrder) && shape(pcOrder) === shape(lastOrder)
  const order = phoneReordered ? ordered(phoneOrder, pcOrder, alive) : ordered(pcOrder, phoneOrder, alive)
  const list = order.map((entry) => merged.get(entry) as SyncFolder)

  const effective = (value: string | null) => (value !== null && alive.has(value) ? value : null)
  /** An id of a folder that neither side has any more. That is not the user unfiling the chat. */
  const lost = (value: string | null) => value !== null && !alive.has(value)
  const nextPhone = new Map(Object.entries(phone.chats))
  const nextPc = new Map(Object.entries(pc.chats))
  const nextCommon: [string, string | null][] = []
  const alone: [string, string | null][] = []
  for (const chatId of new Set([...Object.keys(phone.chats), ...Object.keys(pc.chats)])) {
    const rawHere = filedAs(phoneChats, chatId)
    const rawThere = filedAs(pc.chats, chatId)
    const before = last ? filedAs(last.chats, chatId) : undefined
    if (rawHere === undefined || rawThere === undefined) {
      if (rawHere !== undefined) nextPhone.set(chatId, rawHere)
      if (before !== undefined) nextCommon.push([chatId, before])
      const value = (rawHere ?? rawThere) as string | null
      if (value !== null) alone.push([chatId, value])
      continue
    }
    const here = effective(rawHere)
    const there = effective(rawThere)
    const shared = before === undefined ? undefined : effective(before)
    let result: string | null
    if (here === there) result = here
    else if (lost(rawThere) && here !== null) result = here
    else if (lost(rawHere) && there !== null) result = there
    else if (shared === undefined) result = there ?? here
    else result = here !== shared && there === shared ? here : there
    // Written only where it differs: an id of a folder that is missing stays on the chat.
    const raw = phone.chats[chatId]
    if (effective(raw) !== result || (result !== null && raw !== result)) nextPhone.set(chatId, result)
    if (effective(rawThere) !== result) nextPc.set(chatId, result)
    nextCommon.push([chatId, result])
  }

  const marks = [...new Set([...pc.deleted, ...phone.deleted, ...removed])].filter((entry) => !alive.has(entry))
  return {
    phone: { folders: list, deleted: [], chats: Object.fromEntries(nextPhone) },
    pc: { folders: list, deleted: marks.slice(-MAX_FOLDER_MARKS), chats: Object.fromEntries(nextPc) },
    common: { folders: list, chats: Object.fromEntries(nextCommon), alone: Object.fromEntries(alone) },
  }
}

/**
 * What the phone takes over of the merged folders: only what it did not change itself since it sent
 * `sent`. `current` is what it has now.
 */
export function applyMergedFolders(current: FolderLayout, sent: FolderLayout, next: readonly SyncFolder[]): FolderSet {
  const sentById = new Map(sent.folders.map((entry) => [entry.id, entry]))
  const currentById = new Map(current.folders.map((entry) => [entry.id, entry]))
  const nextById = new Map(next.map((entry) => [entry.id, entry]))
  const movedInto = new Set(
    Object.entries(current.chats)
      .filter(([chatId, value]) => value !== null && filedAs(sent.chats, chatId) !== value)
      .map(([, value]) => value)
  )
  const result = new Map<string, SyncFolder>()
  for (const entry of next) {
    const now = currentById.get(entry.id)
    const before = sentById.get(entry.id)
    if (!now) {
      // In `sent` but not here any more: deleted meanwhile.
      if (!before) result.set(entry.id, entry)
    } else result.set(entry.id, before && now.name === before.name ? entry : now)
  }
  for (const entry of current.folders) {
    if (nextById.has(entry.id)) continue
    const before = sentById.get(entry.id)
    if (!before || before.name !== entry.name || movedInto.has(entry.id)) result.set(entry.id, entry)
  }

  const alive = new Set(result.keys())
  const currentOrder = current.folders.map((entry) => entry.id)
  const sentOrder = sent.folders.map((entry) => entry.id)
  const reordered =
    JSON.stringify(currentOrder.filter((entry) => sentById.has(entry))) !==
    JSON.stringify(sentOrder.filter((entry) => currentById.has(entry)))
  const nextOrder = next.map((entry) => entry.id)
  const order = reordered ? ordered(currentOrder, nextOrder, alive) : ordered(nextOrder, currentOrder, alive)
  const delivered = new Set(sent.deleted)
  return {
    folders: order.map((entry) => result.get(entry) as SyncFolder),
    deleted: current.deleted.filter((entry) => !delivered.has(entry)),
  }
}
