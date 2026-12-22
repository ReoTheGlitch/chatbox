import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, autoUpdater, type BrowserWindow, type IpcMainInvokeEvent, ipcMain, safeStorage } from 'electron'
import log from 'electron-log/main'
import { LanSyncChannel } from '../../shared/lan-sync/ipc'
import { LanSyncHost } from './host'
import { WindowBridge } from './window-bridge'

const MAX_ANSWER_LENGTH = 96 * 1024 * 1024

/** The page the app itself loads into its main window. */
function isAppPage(url: string): boolean {
  try {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (!app.isPackaged && devUrl) return new URL(url).origin === new URL(devUrl).origin
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:') return false
    parsed.hash = ''
    parsed.search = ''
    return path.relative(fileURLToPath(parsed), path.join(__dirname, '../renderer/index.html')) === ''
  } catch {
    return false
  }
}

export interface LanSyncIntegration {
  /** Call for every new main window, after its own close handlers are registered. */
  attachWindow(window: BrowserWindow): void
}

export function registerLanSync(getMainWindow: () => BrowserWindow | null): LanSyncIntegration {
  let quitting = false
  const liveWindow = () => {
    const window = getMainWindow()
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null
  }
  const send = (channel: string, payload: unknown) => {
    const window = liveWindow()
    if (!window) return false
    window.webContents.send(channel, payload)
    return true
  }
  // A hidden window has its timers slowed down, so that is switched off while it works on a request.
  const bridge = new WindowBridge({
    send,
    onPendingChange: (pending) => liveWindow()?.webContents.setBackgroundThrottling(pending === 0),
  })

  let host: LanSyncHost | undefined
  const started = app.whenReady().then(async () => {
    host = new LanSyncHost({
      file: path.join(app.getPath('userData'), 'lan-sync.json'),
      protector: {
        isAvailable: () => safeStorage.isEncryptionAvailable(),
        encrypt: (text) => safeStorage.encryptString(text),
        decrypt: (data) => safeStorage.decryptString(data),
      },
      hostName: os.hostname().replace(/\.local$/i, ''),
      answer: bridge.answer,
      canAnswer: () => bridge.isReady && liveWindow() !== null,
      onStateChange: (state) => {
        send(LanSyncChannel.state, state)
      },
    })
    await host.init()
    return host
  })
  started.catch(() => log.error('lan-sync: could not start'))

  const handle = <T>(channel: string, listener: (host: LanSyncHost, ...args: unknown[]) => T) => {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const window = liveWindow()
      const frame = event.senderFrame
      if (
        !window ||
        event.sender !== window.webContents ||
        !frame ||
        frame !== window.webContents.mainFrame ||
        !isAppPage(frame.url)
      ) {
        throw new Error('LAN sync is only available to the app window')
      }
      return listener(await started, ...args)
    })
  }

  handle(LanSyncChannel.getState, (current) => current.getState())
  handle(LanSyncChannel.setEnabled, (current, enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid argument')
    return current.setEnabled(enabled)
  })
  handle(LanSyncChannel.createPairing, (current) => current.createPairing())
  handle(LanSyncChannel.cancelPairing, (current) => current.cancelPairing())
  handle(LanSyncChannel.revokeDevice, (current, deviceId) => {
    if (typeof deviceId !== 'string') throw new Error('Invalid argument')
    return current.revokeDevice(deviceId)
  })
  handle(LanSyncChannel.ready, (_current, ready) => {
    if (typeof ready !== 'boolean') throw new Error('Invalid argument')
    bridge.setReady(ready)
  })
  handle(LanSyncChannel.answer, (_current, requestId, body) => {
    if (typeof requestId !== 'string') throw new Error('Invalid argument')
    const valid = typeof body === 'string' && body.length <= MAX_ANSWER_LENGTH
    bridge.complete(requestId, valid ? body : null)
  })

  app.on('before-quit', (event) => {
    quitting = true
    // Another handler may still cancel the quit.
    process.nextTick(() => {
      if (event.defaultPrevented) quitting = false
    })
  })
  // macOS closes the windows before "before-quit" when it installs an update.
  autoUpdater?.on('before-quit-for-update', () => {
    quitting = true
  })
  app.on('will-quit', () => {
    host?.dispose().catch(() => log.error('lan-sync: could not stop'))
  })

  return {
    attachWindow(window) {
      bridge.reset()
      const contents = window.webContents
      contents.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) bridge.reset()
      })
      contents.on('render-process-gone', () => bridge.reset())
      contents.on('destroyed', () => bridge.reset())
      window.on('closed', () => bridge.reset())
      // Windows logs off or shuts down without a "before-quit".
      for (const event of ['query-session-end', 'session-end']) {
        ;(window as NodeJS.EventEmitter).on(event, () => {
          quitting = true
        })
      }
      // While sync is on, the window is hidden instead of closed: it holds the chats the phone asks for.
      window.on('close', (event) => {
        if (event.defaultPrevented || quitting || !host?.isEnabled) return
        event.preventDefault()
        if (window.isFullScreen()) {
          // macOS shows a black screen if a full screen window is hidden.
          window.once('leave-full-screen', () => window.hide())
          window.setFullScreen(false)
        } else {
          window.hide()
        }
      })
    },
  }
}
