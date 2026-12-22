/** Earlier versions that sync kept before it replaced or deleted a chat. */
import type { SessionSyncStorePort } from '@chatbox/core/ports'
import { encodeRestoredChat, type SyncChatAccess } from '@chatbox/core/sync/engine'
import { v4 as uuid } from 'uuid'

export interface RestoreOptions {
  store: SessionSyncStorePort
  access: SyncChatAccess
  /** Puts the new chat at the top of the list. */
  moveToTop: (sessionId: string) => Promise<unknown>
  newId?: () => string
}

/** Creates a new chat from a saved version. Nothing existing is written. Returns the new chat's id. */
export async function restoreAsNewChat(options: RestoreOptions, recoveryId: string): Promise<string> {
  const saved = await options.store.readRecovery(recoveryId)
  if (!saved) throw new Error('The saved version no longer exists')
  const restored = encodeRestoredChat(saved, options.newId ?? uuid, Date.now())
  const id = restored.session.id
  const result = await options.access.run(id, (store) =>
    store.apply({
      sessionId: id,
      // Both null: the store refuses if anything has this id.
      expectedRevision: null,
      expectedRecordToken: null,
      change: { kind: 'replace', ...restored },
      // No version yet: the next sync gives the new chat one.
      record: { format: 1, reset: true },
      contentHash: null,
      saveRecovery: null,
    })
  )
  if (result.status === 'busy') throw new Error('Storage is busy')
  await options.moveToTop(id)
  return id
}
