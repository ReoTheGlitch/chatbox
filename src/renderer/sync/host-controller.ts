/**
 * The PC's side in the window: answers the sync requests that the main process passes on. Message bodies
 * are chat content and are never logged.
 */
import type { SyncHost } from '@chatbox/core/sync/engine'
import { LanSyncChannel } from '@shared/lan-sync/ipc'
import type { LanSyncHostState, LanSyncPairing, LanSyncRequestEvent } from '@shared/lan-sync/types'
import type { LanSyncStore } from './lan-sync-store'

export interface LanSyncHostControllerOptions {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  onRequest: (callback: (request: LanSyncRequestEvent) => void) => () => void
  onState: (callback: (state: LanSyncHostState) => void) => () => void
  /** Called once, when sync is first found to be on. */
  createHost: () => Promise<SyncHost>
  /** Resolves when chats can be read. Start this controller only after the startup repair. */
  storageReady: () => Promise<void>
  onUnload: (callback: () => void) => () => void
  store: LanSyncStore
}

export interface LanSyncHostController {
  start(): Promise<void>
  stop(): void
  setEnabled(enabled: boolean): Promise<void>
  createPairing(): Promise<LanSyncPairing>
  cancelPairing(): Promise<void>
  revokeDevice(deviceId: string): Promise<void>
}

export function createLanSyncHostController(options: LanSyncHostControllerOptions): LanSyncHostController {
  const { invoke, store } = options
  let host: Promise<SyncHost> | null = null
  let reported = false
  let unloaded = false
  let subscriptions: Array<() => void> = []

  const report = async (ready: boolean) => {
    if (reported === ready) return
    reported = ready
    await invoke(LanSyncChannel.ready, ready)
  }

  async function apply(state: LanSyncHostState): Promise<void> {
    store.setState({ role: 'host', host: state })
    if (!state.enabled || unloaded) return report(false)
    host ??= options.createHost()
    try {
      await options.storageReady()
      await host
    } catch (error) {
      host = null
      console.error('LAN sync cannot answer requests', error instanceof Error ? error.name : 'error')
      return report(false)
    }
    // Sync may have been turned off, or the window closed, meanwhile.
    if (store.getState().host?.enabled && !unloaded) await report(true)
  }

  async function answer({ requestId, body }: LanSyncRequestEvent): Promise<void> {
    let result: string | null = null
    try {
      if (host && reported) result = JSON.stringify(await (await host).handle(JSON.parse(body)))
    } catch {
      // No detail: an error message could quote the body.
      result = null
    }
    await invoke(LanSyncChannel.answer, requestId, result)
  }

  const refresh = async () => apply((await invoke(LanSyncChannel.getState)) as LanSyncHostState)
  const logFailure = () => console.error('LAN sync could not reach the main process')

  return {
    async start() {
      subscriptions = [
        options.onRequest((request) => void answer(request).catch(logFailure)),
        options.onState((state) => void apply(state).catch(logFailure)),
        options.onUnload(() => {
          unloaded = true
          void report(false).catch(logFailure)
        }),
      ]
      await refresh()
    },
    stop() {
      for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
      void report(false).catch(logFailure)
    },
    async setEnabled(enabled) {
      // Before the listener goes, so nothing new is taken on.
      if (!enabled) await report(false)
      await apply((await invoke(LanSyncChannel.setEnabled, enabled)) as LanSyncHostState)
    },
    createPairing: async () => (await invoke(LanSyncChannel.createPairing)) as LanSyncPairing,
    async cancelPairing() {
      await invoke(LanSyncChannel.cancelPairing)
    },
    async revokeDevice(deviceId) {
      await invoke(LanSyncChannel.revokeDevice, deviceId)
      await refresh()
    },
  }
}
