import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAndroidLanSync, LAN_SYNC_PIECE, type NativeLanSyncPlugin } from './android_lan_sync'

vi.mock('@capacitor/core', () => ({ registerPlugin: () => ({}) }))

/** A stand-in for the native side that keeps uploaded pieces and hands an answer out in pieces. */
function fakeNative(answer = 'ok') {
  const sent: string[] = []
  let upload: string[] = []
  const native = {
    isSupported: vi.fn(async () => ({ supported: true })),
    getState: vi.fn(async () => ({ paired: false })),
    scan: vi.fn(async () => ({ text: null })),
    pair: vi.fn(async () => ({ paired: true })),
    cancel: vi.fn(async () => undefined),
    unpair: vi.fn(async () => undefined),
    appendBody: vi.fn(async ({ first, chunk }: { first: boolean; chunk: string }) => {
      if (first) upload = []
      upload.push(chunk)
    }),
    request: vi.fn(async (options: { body?: string; bodyId?: string }) => {
      sent.push(options.body ?? upload.join(''))
      return answer.length > 10 ? { status: 200, answerId: 'a' } : { status: 200, body: answer }
    }),
    readAnswer: vi.fn(async ({ offset }: { answerId: string; offset: number }) => {
      const next = Math.min(offset + 7, answer.length)
      return { chunk: answer.slice(offset, next), next, done: next === answer.length }
    }),
  }
  return { native, sent, plugin: createAndroidLanSync(native as unknown as NativeLanSyncPlugin) }
}

describe('android LanSync wrapper', () => {
  beforeEach(() => vi.clearAllMocks())

  it('passes a small body in one call', async () => {
    const { native, sent, plugin } = fakeNative()
    await expect(plugin.request({ body: '{"a":1}' })).resolves.toEqual({ status: 200, body: 'ok' })
    expect(sent).toEqual(['{"a":1}'])
    expect(native.appendBody).not.toHaveBeenCalled()
  })

  it('sends a large body in pieces without splitting a character', async () => {
    const { native, sent, plugin } = fakeNative()
    const body = `${'x'.repeat(LAN_SYNC_PIECE - 1)}\u{1F600}${'ü'.repeat(LAN_SYNC_PIECE)}`
    await plugin.request({ body })
    expect(sent).toEqual([body])
    for (const [{ chunk }] of native.appendBody.mock.calls) {
      expect(chunk.length).toBeLessThanOrEqual(LAN_SYNC_PIECE)
      expect(chunk).toBe(new TextDecoder().decode(new TextEncoder().encode(chunk)))
    }
  })

  it('puts a large answer together', async () => {
    const answer = 'abcdefghij'.repeat(5)
    const { plugin } = fakeNative(answer)
    await expect(plugin.request({ body: 'b' })).resolves.toEqual({ status: 200, body: answer })
  })

  it('runs requests one after another and goes on after a failure', async () => {
    const { native, plugin } = fakeNative()
    let release: (reason: Error) => void = () => undefined
    native.request.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          release = reject
        })
    )
    const first = plugin.request({ body: '1' })
    const second = plugin.request({ body: '2' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(native.request).toHaveBeenCalledTimes(1)
    release(Object.assign(new Error('gone'), { code: 'UNREACHABLE' }))
    await expect(first).rejects.toMatchObject({ code: 'UNREACHABLE' })
    await expect(second).resolves.toMatchObject({ status: 200 })
    expect(native.request).toHaveBeenCalledTimes(2)
  })

  it('cancel stops an upload and waiting requests, but not later ones', async () => {
    const { native, plugin } = fakeNative()
    native.appendBody.mockImplementationOnce(async () => {
      await plugin.cancel()
    })
    const running = plugin.request({ body: 'x'.repeat(LAN_SYNC_PIECE * 3) })
    const waiting = plugin.request({ body: '2' })
    await expect(running).rejects.toMatchObject({ code: 'FAILED' })
    await expect(waiting).rejects.toMatchObject({ code: 'FAILED' })
    expect(native.request).not.toHaveBeenCalled()
    await expect(plugin.request({ body: '3' })).resolves.toMatchObject({ status: 200 })
  })

  it('reports no support where the plugin does not exist', async () => {
    const { native, plugin } = fakeNative()
    native.isSupported.mockRejectedValueOnce(new Error('not implemented'))
    await expect(plugin.isSupported()).resolves.toEqual({ supported: false })
  })
})
