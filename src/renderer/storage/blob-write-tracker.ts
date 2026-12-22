/**
 * In-memory log of blob writes in this app session.
 *
 * A blob may be written before its durable reference is persisted (image
 * generation records, streaming message pictures, temporary parse caches, …).
 * The orphaned-blob cleanup consults this log so a quota-triggered run never
 * deletes a blob inside that window. Tracking happens at the platform boundary
 * (see platform/index.ts) so every producer path is covered, including code
 * that calls `platform.setStoreBlob()` directly instead of `storage.setBlob()`.
 *
 * Content-addressed blob reuse (generation request definitions) calls
 * `trackBlobWrite()` without rewriting the blob, so a reused key re-enters the
 * in-flight window until its new session reference is persisted.
 *
 * Listeners learn of every write and delete, so that what is remembered about a
 * file (sync's hashes) can be dropped. A write is reported before it starts and
 * again when it has ended; a delete when it has ended.
 */

export type BlobChange = 'write' | 'delete'
/** May return a promise, which is waited for. */
type BlobChangeListener = (key: string, change: BlobChange) => unknown

const listeners = new Set<BlobChangeListener>()

export function subscribeBlobChanges(listener: BlobChangeListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const hasBlobChangeListeners = (): boolean => listeners.size > 0

/** Never rejects: a listener that fails must not stop the file from being written. */
export async function notifyBlobChange(key: string, change: BlobChange): Promise<void> {
  await Promise.all(
    [...listeners].map(async (listener) => {
      try {
        await listener(key, change)
      } catch (error) {
        console.error('A blob listener failed', error instanceof Error ? error.name : 'error')
      }
    })
  )
}

/** Runs one write or delete and reports it. Without listeners it is passed through as it is. */
export function reportBlobChange(key: string, change: BlobChange, run: () => Promise<void>): Promise<void> {
  if (!hasBlobChangeListeners()) return run()
  return (async () => {
    if (change === 'write') await notifyBlobChange(key, change)
    try {
      await run()
    } finally {
      await notifyBlobChange(key, change)
    }
  })()
}

const recentBlobWrites = new Map<string, number>()

export function trackBlobWrite(key: string): void {
  recentBlobWrites.set(key, Date.now())
}

/**
 * Keys of blobs written within the last `withinMs` milliseconds.
 * Expired entries are pruned on each call.
 */
export function getRecentlyWrittenBlobKeys(withinMs: number): string[] {
  const now = Date.now()
  const keys: string[] = []
  for (const [key, writtenAt] of recentBlobWrites) {
    if (now - writtenAt > withinMs) {
      recentBlobWrites.delete(key)
    } else {
      keys.push(key)
    }
  }
  return keys
}

/** Recheck one key immediately before a destructive cleanup action. */
export function isBlobRecentlyWritten(key: string, withinMs: number): boolean {
  const writtenAt = recentBlobWrites.get(key)
  if (writtenAt === undefined) return false
  if (Date.now() - writtenAt > withinMs) {
    recentBlobWrites.delete(key)
    return false
  }
  return true
}
