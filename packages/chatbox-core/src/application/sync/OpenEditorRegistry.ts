/**
 * The editors that are open in this window and will save over content of a chat. Sync leaves such a
 * chat alone. An editor that opens while sync is already writing keeps the chat's sync version from its
 * snapshot, and must not save once `changedBySync` says it is out of date.
 * Editors in other windows or tabs are not seen.
 */
export class OpenEditorRegistry {
  private readonly counts = new Map<string, number>()
  private readonly registered = new Map<string, number>()
  private readonly versions = new Map<string, number>()
  private readonly writing = new Map<string, number>()

  /** Call the returned function when the editor closes. */
  register(sessionId: string): () => void {
    add(this.counts, sessionId, 1)
    add(this.registered, sessionId, 1)
    let released = false
    return () => {
      if (released) return
      released = true
      add(this.counts, sessionId, -1)
    }
  }

  isEditing(sessionId: string): boolean {
    return this.counts.has(sessionId)
  }

  /** How many editors ever opened on the chat. A change means one was open in between. */
  openings(sessionId: string): number {
    return this.registered.get(sessionId) ?? 0
  }

  /** Take this together with the content an editor starts from. */
  syncVersion(sessionId: string): number {
    return this.versions.get(sessionId) ?? 0
  }

  /**
   * Call before sync replaces or deletes a chat. Call the returned function once the screens show the
   * result: a snapshot taken in between may still hold the old content.
   */
  beginSyncWrite(sessionId: string): () => void {
    add(this.versions, sessionId, 1)
    add(this.writing, sessionId, 1)
    let ended = false
    return () => {
      if (ended) return
      ended = true
      add(this.versions, sessionId, 1)
      add(this.writing, sessionId, -1)
    }
  }

  /** True if a save from a snapshot of this version would overwrite what sync wrote or is writing. */
  changedBySync(sessionId: string, version: number): boolean {
    return this.writing.has(sessionId) || this.syncVersion(sessionId) !== version
  }
}

function add(counts: Map<string, number>, sessionId: string, amount: number): void {
  const count = (counts.get(sessionId) ?? 0) + amount
  if (count > 0) counts.set(sessionId, count)
  else counts.delete(sessionId)
}
