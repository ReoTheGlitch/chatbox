/**
 * Hashes remembered for stored files. They live in their own database, so they are in no backup and not in
 * the settings. The platform layer removes an entry before its file is written, so this module must stay
 * small: it is loaded at app start, long before sync is.
 */
import localforage from 'localforage'
import sanitizeFilename from 'sanitize-filename'

export interface RememberedHash {
  key: string
  hash: string
}

export interface BlobHashStorage {
  /** Keys that share one stored file have the same identity. */
  identity(key: string): string
  load(): Promise<Array<[identity: string, entry: RememberedHash]>>
  set(entry: RememberedHash): Promise<void>
  remove(key: string): Promise<void>
}

/**
 * The desktop keeps a file per key and drops characters that file names cannot have, so two keys can be one
 * file. Case is ignored as Windows and macOS do; elsewhere that only forgets a hash too many.
 */
export const fileIdentity = (key: string): string => sanitizeFilename(key).toLowerCase()

type Table = Pick<LocalForage, 'iterate' | 'setItem' | 'removeItem'>

export function createBlobHashStorage(
  identity: (key: string) => string = (key) => key,
  createTable: () => Table = () => localforage.createInstance({ name: 'chatbox-lan-sync', storeName: 'blob-hashes' })
): BlobHashStorage {
  let table: Table | undefined
  // One after the other: a removal asked for after a `set` must not overtake it.
  let tail: Promise<unknown> = Promise.resolve()
  const queued = <T>(operation: (open: Table) => Promise<T>): Promise<T> => {
    const result = tail.then(() => {
      table ??= createTable()
      return operation(table)
    })
    tail = result.catch(() => undefined)
    return result
  }
  return {
    identity,
    load: () =>
      queued(async (open) => {
        const entries: Array<[string, RememberedHash]> = []
        await open.iterate<RememberedHash, void>((entry, id) => {
          entries.push([id, entry])
        })
        return entries
      }),
    set: (entry) => queued(async (open) => void (await open.setItem(identity(entry.key), entry))),
    remove: (key) => queued((open) => open.removeItem(identity(key))),
  }
}
