/** The app's side of character sync writes, over the one character list in key-value storage. */
import type { OpenEditorRegistry } from '@chatbox/core/application/sync'
import type { CopilotSyncRead, CopilotSyncStorePort, CopilotSyncTransaction } from '@chatbox/core/ports'
import type { CopilotDetail } from '@shared/types'
import { v4 as uuid } from 'uuid'
import {
  type CopilotSyncState,
  type CopilotSyncStorage,
  parseCopilotList,
  parseRecord,
  readSyncState,
  saveRecovery,
  writeSyncState,
} from './copilot-sync-state'
import { copilotEditorId } from './open-editors'

export { copilotEditorId }

export interface CopilotListAccess {
  /** Runs `work` while nothing else changes the list. */
  withLock<T>(work: () => Promise<T>): Promise<T>
  /** The stored value, not a copy in memory. */
  read(): Promise<unknown>
  /** Saves durably, and only then shows the new list on the screens. */
  write(list: CopilotDetail[]): Promise<void>
}

export interface CopilotSyncStoreOptions {
  list: CopilotListAccess
  storage: CopilotSyncStorage
  editors: OpenEditorRegistry
  newId?: () => string
}

function toRead(copilotId: string, copilot: CopilotDetail | undefined, state: CopilotSyncState): CopilotSyncRead {
  const record = parseRecord(state.records.get(copilotId))
  return copilot
    ? { copilotId, record, state: 'present', copilot }
    : { copilotId, record, state: state.deleted.has(copilotId) ? 'deleted' : 'missing', copilot: null }
}

export function createCopilotSyncStore(options: CopilotSyncStoreOptions): CopilotSyncStorePort {
  const { list, storage, editors } = options
  const newId = options.newId ?? uuid
  const readList = async () => parseCopilotList(await list.read())

  const transaction = (copilotId: string): CopilotSyncTransaction => ({
    async read() {
      const copilot = (await readList()).find((item) => item.id === copilotId)
      return toRead(copilotId, copilot, await readSyncState(storage))
    },
    async apply({ change, record, saveRecovery: recovery }) {
      if (change.kind === 'replace' && change.copilot.id !== copilotId) throw new Error('Wrong character')
      const copilots = await readList()
      // Read first, so that unreadable records stop the write before the list changes.
      const state = await readSyncState(storage)
      const index = copilots.findIndex((item) => item.id === copilotId)
      const current = index === -1 ? undefined : copilots[index]
      if (recovery && current) await saveRecovery(storage, current, { id: newId(), ...recovery })

      let next: CopilotDetail[] | null = null
      if (change.kind === 'replace') {
        next = current ? copilots.with(index, change.copilot) : [change.copilot, ...copilots]
      } else if (change.kind === 'delete' && current) {
        next = copilots.filter((item) => item.id !== copilotId)
      }
      // Until the screens show the result, an editor must not save over it.
      const end = next ? editors.beginSyncWrite(copilotEditorId(copilotId)) : undefined
      try {
        if (next) await list.write(next)
        state.records.set(copilotId, record)
        if (change.kind === 'delete') state.deleted.add(copilotId)
        else if (change.kind === 'replace' || current) state.deleted.delete(copilotId)
        await writeSyncState(storage, state)
      } finally {
        end?.()
      }
    },
  })

  return {
    list: () =>
      list.withLock(async () => {
        const copilots = new Map((await readList()).map((copilot) => [copilot.id, copilot]))
        const state = await readSyncState(storage)
        const ids = new Set([...copilots.keys(), ...state.records.keys()])
        return [...ids].map((id) => toRead(id, copilots.get(id), state))
      }),
    run: (copilotId, work) =>
      list.withLock(async () => {
        if (editors.isEditing(copilotEditorId(copilotId))) return { status: 'busy', reason: 'editing' } as const
        return { status: 'done', value: await work(transaction(copilotId)) } as const
      }),
  }
}
