/** Pictures and files: the strings a chat refers to by storage key. See docs/technical/lan-sync-attachments.md. */

/** Implemented by the application. */
export interface SyncBlobPort {
  /** Hashes by key. Reads and hashes unknown keys; a lost file keeps its remembered hash; a key with neither is left out. Throws if storage fails. */
  hashes(keys: readonly string[]): Promise<ReadonlyMap<string, string>>
  /** Whether the content can be read. Cheap when asked again. */
  has(key: string): Promise<boolean>
  read(key: string): Promise<string | null>
  /** Keys that can be read now and hold this content. */
  find(hash: string): Promise<string[]>
  hash(value: string): Promise<string>
  /** Resolves when stored. `hash` has been checked. */
  write(key: string, value: string, hash: string): Promise<void>
  /**
   * The content of `key` does not have this hash. If it is still the remembered one, no write through the app
   * explains that: until the key is written again it counts as lost (`read` gives null, `has` false, `find`
   * leaves it out) and keeps the hash, so the damage is not taken for an edit.
   */
  damaged(key: string, hash: string): void
  /** Keeps the clean-up job away from files whose chat is not saved yet. */
  protect(keys: readonly string[]): void
}

export type SyncBlobKind = 'picture' | 'tool-result' | 'file'

/** SHA-256 as the port and the wire write it. */
export const BLOB_HASH_PATTERN = /^[0-9a-f]{64}$/

export const blobKind = (key: string): SyncBlobKind => {
  const prefix = key.slice(0, key.indexOf(':') + 1)
  return prefix === 'picture:' ? 'picture' : prefix === 'tool-result:' ? 'tool-result' : 'file'
}

/** The key a blob travels under: no name or path of the sending device. */
export const syncBlobKey = (kind: SyncBlobKind, hash: string): string => `${kind}:sync:${hash}`

export function parseSyncBlobKey(key: string): { kind: SyncBlobKind; hash: string } | null {
  const match = /^(picture|tool-result|file):sync:([0-9a-f]{64})$/.exec(key)
  return match ? { kind: match[1] as SyncBlobKind, hash: match[2] } : null
}

/** The content of one hash, from the first of `keys` or any other key that still holds it. */
export async function readBlob(
  blobs: SyncBlobPort,
  hash: string,
  keys: readonly string[] = []
): Promise<string | null> {
  const tried = new Set<string>()
  const attempt = async (candidates: readonly string[]) => {
    for (const key of candidates) {
      if (tried.has(key)) continue
      tried.add(key)
      const value = await blobs.read(key)
      if (value === null) continue
      if ((await blobs.hash(value)) === hash) return value
      blobs.damaged(key, hash)
    }
    return null
  }
  return (await attempt(keys)) ?? (await attempt(await blobs.find(hash)))
}
