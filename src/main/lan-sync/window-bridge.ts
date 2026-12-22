import { randomUUID } from 'node:crypto'
import { LanSyncChannel } from '../../shared/lan-sync/ipc'
import type { LanSyncRequestEvent } from '../../shared/lan-sync/types'

export interface WindowBridgeOptions {
  /** Sends to the app window. Returns false when there is no window. */
  send(channel: string, payload: LanSyncRequestEvent): boolean
  onPendingChange?: (pending: number) => void
}

/** Hands sync requests to the window and waits for its answer. */
export class WindowBridge {
  private readonly pending = new Map<string, (body: string | null) => void>()
  private ready = false

  constructor(private readonly options: WindowBridgeOptions) {}

  get isReady(): boolean {
    return this.ready
  }

  setReady(ready: boolean): void {
    this.ready = ready
    if (!ready) this.dropAll()
  }

  /** The window was closed, reloaded or crashed. */
  reset(): void {
    this.setReady(false)
  }

  answer = (deviceId: string, body: string, signal: AbortSignal): Promise<string | null> => {
    if (!this.ready || signal.aborted) return Promise.resolve(null)
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const settle = (answer: string | null) => {
        if (!this.pending.delete(requestId)) return
        signal.removeEventListener('abort', onAbort)
        this.options.onPendingChange?.(this.pending.size)
        resolve(answer)
      }
      const onAbort = () => settle(null)
      this.pending.set(requestId, settle)
      signal.addEventListener('abort', onAbort)
      this.options.onPendingChange?.(this.pending.size)
      try {
        if (!this.options.send(LanSyncChannel.request, { requestId, deviceId, body })) settle(null)
      } catch {
        settle(null)
      }
    })
  }

  /** An answer for a request that was dropped is ignored. */
  complete(requestId: string, body: string | null): void {
    this.pending.get(requestId)?.(body)
  }

  private dropAll(): void {
    for (const settle of [...this.pending.values()]) settle(null)
  }
}
