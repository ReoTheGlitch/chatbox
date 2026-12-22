// biome-ignore-all lint/suspicious/useAwait: fakes of asynchronous calls
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reportBlobChange, subscribeBlobChanges } from '../storage/blob-write-tracker'
import { createBlobHashStorage, fileIdentity, type RememberedHash } from './blob-hashes'
import { createSyncBlobStore, hashBlobContent } from './blob-store'

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

const disposals: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
  vi.unstubAllGlobals()
})

/** `desktop`: files are named after keys as the PC does it, and stored as UTF-8. */
function setup(options: { desktop?: boolean } = {}) {
  const identity = options.desktop ? fileIdentity : (key: string) => key
  const blobs = new Map<string, string>()
  const saved = new Map<string, RememberedHash>()
  const log: string[] = []
  const table = {
    iterate: vi.fn(async (callback: (value: unknown, key: string) => void) => {
      for (const [key, value] of saved) callback(value, key)
    }),
    setItem: vi.fn(async (key: string, value: unknown) => {
      log.push(`hash ${key}`)
      saved.set(key, value as RememberedHash)
      return value
    }),
    removeItem: vi.fn(async (key: string) => void saved.delete(key)),
  }
  const fail = { read: false }
  const read = vi.fn(async (key: string) => {
    if (fail.read) throw new Error('disk')
    return blobs.get(identity(key)) ?? null
  })
  const write = (key: string, value: string) =>
    reportBlobChange(key, 'write', async () => {
      log.push(`file ${key}`)
      blobs.set(identity(key), options.desktop ? Buffer.from(value, 'utf8').toString('utf8') : value)
    })
  const remove = (key: string) => reportBlobChange(key, 'delete', async () => void blobs.delete(identity(key)))
  const protect = vi.fn()
  /** As after an app start: the platform's listener, and a store when sync is first used. */
  const start = () => {
    const hashes = createBlobHashStorage(identity, () => table as never)
    disposals.push(subscribeBlobChanges((key, change) => (change === 'write' ? hashes.remove(key) : undefined)))
    const open = () =>
      createSyncBlobStore({
        read,
        write,
        hashes,
        protect,
        subscribe: (listener) => {
          const unsubscribe = subscribeBlobChanges(listener)
          disposals.push(unsubscribe)
          return unsubscribe
        },
      })
    return { open }
  }
  const restart = () => {
    for (const dispose of disposals.splice(0)) dispose()
    return start()
  }
  return { blobs, saved, log, fail, read, write, remove, protect, restart, store: start().open() }
}

describe('sync blob store', () => {
  it('hashes a string as UTF-8, with and without crypto.subtle', async () => {
    const value = 'données ☂ 🌂'
    expect(await hashBlobContent(value)).toBe(sha(value))
    vi.stubGlobal('crypto', {})
    expect(await hashBlobContent(value)).toBe(sha(value))
  })

  it('gives a lone surrogate the same hash before and after the desktop stored it', async () => {
    const h = setup({ desktop: true })
    const value = 'a\ud800b'
    const hash = await h.store.hash(value)
    await h.store.write('file:sync:x', value, hash)
    const stored = (await h.store.read('file:sync:x')) as string
    expect(stored).toBe('a\ufffdb')
    expect(await h.store.hash(stored)).toBe(hash)
    vi.stubGlobal('crypto', {})
    expect(await h.store.hash(value)).toBe(hash)
  })

  it('remembers hashes across app runs and keeps that of a lost file', async () => {
    const h = setup()
    await h.write('picture:invented:1', 'first')
    expect(await h.store.hashes(['picture:invented:1', 'picture:none'])).toEqual(
      new Map([['picture:invented:1', sha('first')]])
    )
    await h.remove('picture:invented:1')
    const next = h.restart().open()
    h.read.mockClear()
    expect(await next.hashes(['picture:invented:1'])).toEqual(new Map([['picture:invented:1', sha('first')]]))
    expect(h.read).not.toHaveBeenCalled()
    expect(await next.has('picture:invented:1')).toBe(false)
    expect(await next.find(sha('first'))).toEqual([])
  })

  it('drops the hash of an overwritten file, whether sync is loaded or not', async () => {
    const h = setup()
    await h.write('file:a', 'first')
    await h.store.hashes(['file:a'])
    await h.write('file:a', 'second')
    expect((await h.store.hashes(['file:a'])).get('file:a')).toBe(sha('second'))

    // The next app run, where the file is written before sync looks at it.
    const run = h.restart()
    await h.write('file:a', 'third')
    expect(h.saved.has('file:a')).toBe(false)
    expect((await run.open().hashes(['file:a'])).get('file:a')).toBe(sha('third'))
  })

  it('reads a file for `has` once, until it is written or deleted', async () => {
    const h = setup()
    await h.write('file:a', 'first')
    expect(await h.store.has('file:a')).toBe(true)
    expect(await h.store.has('file:a')).toBe(true)
    expect(h.read).toHaveBeenCalledTimes(1)
    await h.remove('file:a')
    expect(await h.store.has('file:a')).toBe(false)
    await h.write('file:a', 'again')
    expect(await h.store.has('file:a')).toBe(true)
    // Lost outside the app: the next read notices.
    h.blobs.clear()
    expect(await h.store.read('file:a')).toBeNull()
    expect(await h.store.has('file:a')).toBe(false)
  })

  it('finds content under known keys and under sync keys, and checks the latter', async () => {
    const h = setup()
    const hash = sha('content')
    await h.write('picture:invented:1', 'content')
    await h.write(`tool-result:sync:${hash}`, 'content')
    await h.write(`file:sync:${hash}`, 'cont')
    expect(await h.store.find(hash)).toEqual([`tool-result:sync:${hash}`])
    await h.store.hashes(['picture:invented:1'])
    expect((await h.store.find(hash)).sort()).toEqual(['picture:invented:1', `tool-result:sync:${hash}`])
  })

  it('writes the file before its hash', async () => {
    const h = setup()
    await h.store.write('file:sync:x', 'content', sha('content'))
    expect(h.log).toEqual(['file file:sync:x', 'hash file:sync:x'])
    expect(h.saved.get('file:sync:x')).toEqual({ key: 'file:sync:x', hash: sha('content') })
  })

  it('does not remember the hash of content that was replaced while it was hashed', async () => {
    const h = setup()
    await h.write('file:a', 'old')
    h.read.mockImplementationOnce(async () => {
      await h.write('file:a', 'new')
      return 'old'
    })
    expect((await h.store.hashes(['file:a'])).get('file:a')).toBe(sha('new'))
    expect(h.saved.get('file:a')?.hash).toBe(sha('new'))
  })

  it('treats two keys that are one file on the desktop as one', async () => {
    const h = setup({ desktop: true })
    await h.write('file:a/b', 'first')
    await h.store.hashes(['file:a/b'])
    await h.write('file:ab', 'second')
    expect((await h.store.hashes(['file:a/b'])).get('file:a/b')).toBe(sha('second'))
    const hash = sha('content')
    expect(new Set(['picture', 'tool-result', 'file'].map((kind) => fileIdentity(`${kind}:sync:${hash}`))).size).toBe(3)
  })

  it('throws when storage fails instead of calling a file missing', async () => {
    const h = setup()
    h.fail.read = true
    await expect(h.store.hashes(['file:a'])).rejects.toThrow('disk')
    await expect(h.store.has('file:a')).rejects.toThrow('disk')
    await expect(h.store.read('file:a')).rejects.toThrow('disk')
    await expect(h.store.find(sha('x'))).rejects.toThrow('disk')
  })

  it('counts a damaged file as lost until it is written again, and keeps its hash', async () => {
    const h = setup()
    const hash = sha('first')
    await h.write('file:a', 'first')
    await h.store.hashes(['file:a'])
    // Changed outside the app.
    h.blobs.set('file:a', 'damaged')
    h.store.damaged('file:a', hash)
    expect(await h.store.hashes(['file:a'])).toEqual(new Map([['file:a', hash]]))
    expect(await h.store.has('file:a')).toBe(false)
    expect(await h.store.read('file:a')).toBeNull()
    expect(await h.store.find(hash)).toEqual([])
    await h.store.write('file:a', 'first', hash)
    expect(await h.store.find(hash)).toEqual(['file:a'])
    expect(await h.store.read('file:a')).toBe('first')
  })

  it('does not take a file the app has rewritten for a damaged one', async () => {
    const h = setup()
    await h.write('file:a', 'first')
    await h.store.hashes(['file:a'])
    await h.write('file:a', 'second')
    h.store.damaged('file:a', sha('first'))
    expect(await h.store.read('file:a')).toBe('second')
    expect((await h.store.hashes(['file:a'])).get('file:a')).toBe(sha('second'))
  })

  it('protects keys', () => {
    const h = setup()
    h.store.protect(['file:a', 'file:b'])
    expect(h.protect.mock.calls.map(([key]) => key)).toEqual(['file:a', 'file:b'])
  })
})
