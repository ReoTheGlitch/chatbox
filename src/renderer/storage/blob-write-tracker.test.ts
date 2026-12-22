import { afterEach, describe, expect, it, vi } from 'vitest'
import platform from '@/platform'
import { isBlobRecentlyWritten, subscribeBlobChanges } from './blob-write-tracker'

const disposals: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
  vi.restoreAllMocks()
})

describe('blob changes at the platform boundary', () => {
  it('reports a write before and after it, and a delete after it', async () => {
    const seen: Array<[string, string, string | null]> = []
    disposals.push(
      subscribeBlobChanges(async (key, change) => {
        seen.push([key, change, await platform.getStoreBlob(key)])
      })
    )
    await platform.setStoreBlob('file:invented', 'content')
    await platform.delStoreBlob('file:invented')
    expect(seen).toEqual([
      ['file:invented', 'write', null],
      ['file:invented', 'write', 'content'],
      ['file:invented', 'delete', null],
    ])
    expect(isBlobRecentlyWritten('file:invented', 60_000)).toBe(true)
  })

  it('writes although a listener fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    disposals.push(
      subscribeBlobChanges(() => {
        throw new Error('broken')
      })
    )
    await platform.setStoreBlob('file:still', 'content')
    expect(await platform.getStoreBlob('file:still')).toBe('content')
    expect(log).toHaveBeenCalled()
  })
})
