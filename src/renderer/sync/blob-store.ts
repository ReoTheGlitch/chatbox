/**
 * The files of chats, as LAN sync sees them: the platform's blobs and the hashes remembered for them. A
 * remembered hash outlives its file, so that a lost or damaged file is not mistaken for a changed chat;
 * writing the key drops it.
 */
import type { SyncBlobPort } from '@chatbox/core/sync/engine'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'
import type { subscribeBlobChanges } from '../storage/blob-write-tracker'
import type { BlobHashStorage, RememberedHash } from './blob-hashes'

export interface SyncBlobStoreDeps {
  read: (key: string) => Promise<string | null>
  write: (key: string, value: string) => Promise<void>
  hashes: BlobHashStorage
  /** Every write and delete of a file, from anywhere in the app. */
  subscribe: typeof subscribeBlobChanges
  /** Keeps the clean-up away from a key for a while. */
  protect: (key: string) => void
}

/** Kinds of the keys sync itself creates. */
const SYNC_KINDS = ['picture', 'tool-result', 'file']
const HASH_ATTEMPTS = 3

/** SHA-256 of the string as UTF-8, so a lone surrogate counts as U+FFFD, as it is stored on the desktop. */
export async function hashBlobContent(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const subtle = globalThis.crypto?.subtle
  return bytesToHex(subtle ? new Uint8Array(await subtle.digest('SHA-256', bytes)) : sha256(bytes))
}

export function createSyncBlobStore(deps: SyncBlobStoreDeps): SyncBlobPort {
  const { identity } = deps.hashes
  // All by identity.
  const remembered = new Map<string, RememberedHash>()
  const byHash = new Map<string, Set<string>>()
  /** Keys whose content has been read in this app run. */
  const present = new Map<string, string>()
  /** Raised by every change, so that what was read before it is not remembered after it. */
  const generations = new Map<string, number>()
  /** Files found not to fit their hash in this app run. They count as lost. */
  const broken = new Set<string>()
  const generation = (id: string) => generations.get(id) ?? 0
  const bump = (id: string) => generations.set(id, generation(id) + 1)

  function drop(id: string): void {
    const entry = remembered.get(id)
    if (!entry) return
    remembered.delete(id)
    const ids = byHash.get(entry.hash)
    ids?.delete(id)
    if (ids?.size === 0) byHash.delete(entry.hash)
  }

  function put(id: string, entry: RememberedHash): void {
    drop(id)
    remembered.set(id, entry)
    const ids = byHash.get(entry.hash) ?? new Set()
    byHash.set(entry.hash, ids.add(id))
  }

  deps.subscribe((key, change) => {
    const id = identity(key)
    bump(id)
    present.delete(id)
    broken.delete(id)
    // The stored entry is removed by the platform layer, which also does it before sync is loaded.
    if (change === 'write') drop(id)
  })

  let loading: Promise<void> | null = null
  const load = () => {
    loading ??= deps.hashes.load().then(
      (entries) => {
        // Not those of files changed while loading.
        for (const [id, entry] of entries) if (!generation(id)) put(id, entry)
      },
      (error) => {
        loading = null
        throw error
      }
    )
    return loading
  }

  async function remember(key: string, hash: string): Promise<void> {
    const entry = { key, hash }
    put(identity(key), entry)
    await deps.hashes.set(entry)
  }

  async function read(key: string): Promise<string | null> {
    if (broken.has(identity(key))) return null
    const value = await deps.read(key)
    if (value === null || value === undefined) {
      present.delete(identity(key))
      return null
    }
    return value
  }

  async function hashOfKey(key: string): Promise<string | undefined> {
    await load()
    const id = identity(key)
    const known = remembered.get(id)
    if (known?.key === key) return known.hash
    for (let attempt = 0; attempt < HASH_ATTEMPTS; attempt++) {
      const before = generation(id)
      const value = await read(key)
      if (value === null) return undefined
      const hash = await hashBlobContent(value)
      if (generation(id) !== before) continue
      present.set(id, key)
      await remember(key, hash)
      return hash
    }
    throw new Error('A file kept changing while it was read')
  }

  async function has(key: string): Promise<boolean> {
    const id = identity(key)
    if (broken.has(id)) return false
    if (present.get(id) === key) return true
    const before = generation(id)
    if ((await read(key)) === null) return false
    if (generation(id) === before) present.set(id, key)
    return true
  }

  return {
    async hashes(keys) {
      const result = new Map<string, string>()
      // One at a time: files can be large.
      for (const key of keys) {
        const hash = await hashOfKey(key)
        if (hash !== undefined) result.set(key, hash)
      }
      return result
    },
    has,
    read,
    async find(hash) {
      await load()
      const keys = new Set([...(byHash.get(hash) ?? [])].map((id) => (remembered.get(id) as RememberedHash).key))
      for (const kind of SYNC_KINDS) keys.add(`${kind}:sync:${hash}`)
      const found: string[] = []
      // A sync key is checked too: a crash can leave half a file under it.
      for (const key of keys) if ((await hashOfKey(key)) === hash && (await has(key))) found.push(key)
      return found
    },
    hash: hashBlobContent,
    async write(key, value, hash) {
      await load()
      const id = identity(key)
      const before = generation(id)
      // The file first: a crash in between leaves a file that is hashed again.
      await deps.write(key, value)
      // Our own write is reported twice; more means someone else wrote the key meanwhile.
      if (generation(id) > before + 2) return
      broken.delete(id)
      present.set(id, key)
      await remember(key, hash)
    },
    damaged(key, hash) {
      const id = identity(key)
      // Otherwise the app wrote the key since.
      if (remembered.get(id)?.hash !== hash) return
      broken.add(id)
      present.delete(id)
    },
    protect(keys) {
      for (const key of keys) deps.protect(key)
    },
  }
}
