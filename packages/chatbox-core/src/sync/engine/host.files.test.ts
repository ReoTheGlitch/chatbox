import { afterEach, describe, expect, it, vi } from 'vitest'
import { Device, sha } from './engine.test-support'
import type { SyncHost } from './host'
import { envelope } from './protocol'

afterEach(() => {
  vi.useRealTimers()
})

const A = 'a'.repeat(10)
const B = 'b'.repeat(10)

async function setup(limits: Record<string, number> = {}) {
  const pc = new Device('pc', { limits: { pieceChars: 4, ...limits } })
  await pc.blobs.write('picture:a', A, sha(A))
  await pc.blobs.write('picture:b', B, sha(B))
  pc.blobs.reads = 0
  return { pc, host: pc.engine().host }
}

const get = async (host: SyncHost, value: string, offset: number) => {
  const answer = await host.handle(envelope({ type: 'blob-get', hash: sha(value), offset }))
  expect(answer).toMatchObject({ offset, data: value.slice(offset, offset + 4), total: value.length })
}

describe('files two phones fetch at once', () => {
  it('reads each file once, whatever comes in between', async () => {
    const { pc, host } = await setup()
    for (const offset of [0, 4, 8]) {
      await get(host, A, offset)
      await host.handle(envelope({ type: 'blobs', hashes: [] }))
      await get(host, B, offset)
    }
    expect(pc.blobs.reads).toBe(2)
  })

  it('drops a file after its last piece', async () => {
    const { pc, host } = await setup()
    for (const offset of [0, 4, 8]) await get(host, A, offset)
    await get(host, A, 0)
    expect(pc.blobs.reads).toBe(2)
  })

  it('drops a file nobody asks for any more', async () => {
    vi.useFakeTimers()
    const { pc, host } = await setup()
    await get(host, A, 0)
    await vi.advanceTimersByTimeAsync(61_000)
    await get(host, A, 4)
    expect(pc.blobs.reads).toBe(2)
  })

  it('keeps no more than the size limit', async () => {
    const { pc, host } = await setup({ servingChars: 15 })
    await get(host, A, 0)
    await get(host, B, 0)
    await get(host, A, 4)
    expect(pc.blobs.reads).toBe(3)
  })
})
