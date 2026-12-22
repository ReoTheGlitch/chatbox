/** The folder part of a sync: one request. The PC merges and saves, the phone takes the answer over. */
import type { FolderSyncMove, FolderSyncStore } from '../../ports/folder-sync-store'
import {
  applyMergedFolders,
  type Filing,
  type FolderSet,
  type MergedLayouts,
  mergeFolderLayouts,
  type SyncFolder,
} from '../folder-layout'
import type { SyncRequest, SyncResponse } from './protocol'

type FolderRequest = Extract<SyncRequest, { type: 'folders' }>
type FolderResponse = Extract<SyncResponse, { type: 'folders' }>

/** Folders changed and chats moved, on either device. */
export interface SyncFolderCounts {
  changed: number
  moved: number
}

function changedFolders(before: readonly SyncFolder[], after: readonly SyncFolder[]): string[] {
  const names = new Map(before.map((folder) => [folder.id, folder.name]))
  const kept = new Set(after.map((folder) => folder.id))
  return [
    ...after.filter((folder) => names.get(folder.id) !== folder.name).map((folder) => folder.id),
    ...before.filter((folder) => !kept.has(folder.id)).map((folder) => folder.id),
  ]
}

const movesBetween = (before: Filing, after: Filing): FolderSyncMove[] =>
  Object.keys(after)
    .filter((chatId) => Object.hasOwn(before, chatId) && after[chatId] !== before[chatId])
    .map((chatId) => ({ chatId, from: before[chatId], to: after[chatId] }))

/** The chats that were not written keep what was common before. */
function without(chats: Filing, before: Filing | undefined, failed: readonly string[]): Filing {
  const result = new Map(Object.entries(chats))
  for (const chatId of failed) {
    if (before && Object.hasOwn(before, chatId)) result.set(chatId, before[chatId])
    else result.delete(chatId)
  }
  return Object.fromEntries(result)
}

export async function answerFolders(store: FolderSyncStore, request: FolderRequest): Promise<FolderResponse> {
  const epoch = await store.epoch()
  const last = request.epoch === epoch ? request.common : null
  const { chats } = await store.read()
  let outcome: { before: FolderSet; merged: MergedLayouts } | null = null
  await store.updateFolders((current) => {
    outcome = { before: current, merged: mergeFolderLayouts(request.layout, { ...current, chats }, last) }
    return outcome.merged.pc
  })
  // Cast: it is set inside the callback, which the compiler does not follow.
  const { before, merged } = outcome as unknown as { before: FolderSet; merged: MergedLayouts }
  const moves = movesBetween(chats, merged.pc.chats)
  const failed = new Set(await store.fileChats(moves))
  const phone = movesBetween(request.layout.chats, merged.phone.chats).filter((move) => !failed.has(move.chatId))
  return {
    type: 'folders',
    epoch,
    folders: merged.pc.folders,
    chats: Object.fromEntries(phone.map((move) => [move.chatId, move.to])),
    common: { ...merged.common, chats: without(merged.common.chats, last?.chats, [...failed]) },
    changedFolders: changedFolders(before.folders, merged.pc.folders),
    movedChats: moves.map((move) => move.chatId).filter((chatId) => !failed.has(chatId)),
  }
}

export async function syncFolders(
  store: FolderSyncStore,
  ask: (request: FolderRequest) => Promise<FolderResponse>
): Promise<SyncFolderCounts> {
  const saved = await store.openCommon()
  const last = await saved.read()
  const sent = await store.read()
  const answer = await ask({ type: 'folders', layout: sent, common: last?.common ?? null, epoch: last?.epoch ?? null })
  if (answer.unsupported) return { changed: 0, moved: 0 }

  // Chats first: a crash then leaves them in a folder the next sync brings, not in one that was renamed away.
  const moves = Object.keys(answer.chats)
    .filter((chatId) => Object.hasOwn(sent.chats, chatId))
    .map((chatId) => ({ chatId, from: sent.chats[chatId], to: answer.chats[chatId] }))
  const failed = await store.fileChats(moves)
  const now = await store.read()
  let changed: string[] = []
  await store.updateFolders((current) => {
    const next = applyMergedFolders({ ...current, chats: now.chats }, sent, answer.folders)
    changed = changedFolders(current.folders, next.folders)
    return next
  })
  await saved.write({
    epoch: answer.epoch,
    common: { ...answer.common, chats: without(answer.common.chats, last?.common.chats, failed) },
  })
  const moved = moves.map((move) => move.chatId).filter((chatId) => !failed.includes(chatId))
  return {
    changed: new Set([...answer.changedFolders, ...changed]).size,
    moved: new Set([...answer.movedChats, ...moved]).size,
  }
}

/** Drops what was common for chats that were deleted, so one that comes back is not taken as unfiled by hand. */
export async function forgetFilings(store: FolderSyncStore, gone: (chatId: string) => boolean): Promise<void> {
  const saved = await store.openCommon()
  const last = await saved.read()
  if (!last) return
  let dropped = false
  const prune = (filing: Filing): Filing =>
    Object.fromEntries(
      Object.entries(filing).filter(([chatId]) => {
        const drop = gone(chatId)
        dropped ||= drop
        return !drop
      })
    )
  const common = { ...last.common, chats: prune(last.common.chats), alone: prune(last.common.alone) }
  if (dropped) await saved.write({ ...last, common })
}
