import { OpenEditorRegistry } from '@chatbox/core/application/sync'
import { useCallback, useEffect, useState } from 'react'

/** This window's editors. A chat listed here is left alone by sync. */
export const openEditors = new OpenEditorRegistry()

/** The id under which the editor of a character is registered. */
export const copilotEditorId = (copilotId: string): string => `copilot:${copilotId}`

/** For a save from an editor: checked under the list's lock, where no sync write can follow it. */
export interface CharacterSaveGuard {
  changedBySync: () => boolean
}

export class CharacterChangedBySyncError extends Error {
  constructor() {
    super('The character changed through sync')
    this.name = 'CharacterChangedBySyncError'
  }
}

/** Registers an editor of an existing chat for as long as it is open. */
export function useOpenEditor(sessionId: string, open: boolean): void {
  useEffect(() => (open ? openEditors.register(sessionId) : undefined), [sessionId, open])
}

/**
 * For an editor's snapshot of a chat: returns a check that is true once saving it would overwrite what
 * sync wrote. The version is taken during the render that takes the content. A new `key` takes a new one.
 */
export function useSyncCheck(sessionId: string, key: string = sessionId): () => boolean {
  const take = () => ({ key, sessionId, version: openEditors.syncVersion(sessionId) })
  const [taken, setTaken] = useState(take)
  if (taken.key !== key) setTaken(take)
  return useCallback(() => openEditors.changedBySync(taken.sessionId, taken.version), [taken])
}
