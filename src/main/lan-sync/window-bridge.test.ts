import { describe, expect, it, vi } from 'vitest'
import type { LanSyncRequestEvent } from '../../shared/lan-sync/types'
import { WindowBridge } from './window-bridge'

function setup(delivered = true) {
  const sent: LanSyncRequestEvent[] = []
  const pending = vi.fn()
  const bridge = new WindowBridge({
    send: (_channel, payload) => {
      sent.push(payload)
      return delivered
    },
    onPendingChange: pending,
  })
  return { bridge, sent, pending, signal: new AbortController().signal }
}

describe('WindowBridge', () => {
  it('answers null while the window is not ready or missing', async () => {
    const { bridge, sent, signal } = setup()
    expect(await bridge.answer('d', 'body', signal)).toBeNull()
    expect(sent).toHaveLength(0)
    const missing = setup(false)
    missing.bridge.setReady(true)
    expect(await missing.bridge.answer('d', 'body', missing.signal)).toBeNull()
  })

  it('delivers the window answer', async () => {
    const { bridge, sent, pending, signal } = setup()
    bridge.setReady(true)
    const answer = bridge.answer('device', 'body', signal)
    expect(sent[0]).toMatchObject({ deviceId: 'device', body: 'body' })
    bridge.complete(sent[0].requestId, 'reply')
    expect(await answer).toBe('reply')
    expect(pending.mock.calls).toEqual([[1], [0]])
  })

  it('drops pending requests when the window goes, and ignores late answers', async () => {
    const { bridge, sent, signal } = setup()
    bridge.setReady(true)
    const lost = bridge.answer('d', 'one', signal)
    bridge.reset()
    expect(await lost).toBeNull()
    expect(bridge.isReady).toBe(false)
    bridge.complete(sent[0].requestId, 'late')

    bridge.setReady(true)
    const controller = new AbortController()
    const aborted = bridge.answer('d', 'two', controller.signal)
    controller.abort()
    expect(await aborted).toBeNull()
    bridge.complete(sent[1].requestId, 'late')
    bridge.complete('unknown', 'x')
  })
})
