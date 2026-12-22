import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  app: null as unknown as EventEmitter,
  userData: '',
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    whenReady: () => Promise.resolve(),
    getPath: () => electron.userData,
  })
  electron.app = app
  return {
    app,
    autoUpdater: new EventEmitter(),
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => electron.handlers.set(channel, handler),
    },
    safeStorage: { isEncryptionAvailable: () => false },
  }
})
vi.mock('electron-log/main', () => ({ default: { error: vi.fn(), info: vi.fn() } }))
// No sockets here: the listener has its own tests.
vi.mock('./addresses', () => ({ listLanAddresses: () => [] }))

import { registerLanSync } from './electron'

electron.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-sync-ipc-'))
afterAll(() => {
  electron.app.emit('will-quit')
  fs.rmSync(electron.userData, { recursive: true, force: true })
})

const appUrl = pathToFileURL(path.join(__dirname, '../renderer/index.html')).href

function fakeWindow() {
  const mainFrame = { url: `${appUrl}#/session/1` }
  const contents = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => false,
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
  })
  return Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isFullScreen: () => false,
    hide: vi.fn(),
  })
}

const window = fakeWindow()
const integration = registerLanSync(() => window as never)
integration.attachWindow(window as never)

const invoke = (channel: string, args: unknown[] = [], sender: unknown = window.webContents, frame?: unknown) =>
  electron.handlers.get(channel)?.(
    { sender, senderFrame: frame === undefined ? window.webContents.mainFrame : frame },
    ...args
  ) as Promise<unknown>

function close(defaultPrevented = false) {
  const event = {
    defaultPrevented,
    preventDefault: vi.fn(() => {
      event.defaultPrevented = true
    }),
  }
  window.emit('close', event)
  return event
}

describe('LAN sync in the main process', () => {
  it('accepts calls only from the app page in the main window', async () => {
    await expect(invoke('lan-sync:get-state')).resolves.toMatchObject({ enabled: false })
    const refused = [
      invoke('lan-sync:set-enabled', [true], {}),
      invoke('lan-sync:set-enabled', [true], window.webContents, { url: appUrl }),
      invoke('lan-sync:set-enabled', [true], window.webContents, null),
    ]
    for (const call of refused) await expect(call).rejects.toThrow(/app window/)
    window.webContents.mainFrame.url = 'https://example.test/'
    await expect(invoke('lan-sync:get-state')).rejects.toThrow(/app window/)
    window.webContents.mainFrame.url = appUrl
    await expect(invoke('lan-sync:set-enabled', ['yes'])).rejects.toThrow(/Invalid/)
  })

  it('hides the window instead of closing it only while sync is on, and lets a quit through', async () => {
    expect(close().preventDefault).not.toHaveBeenCalled()
    await invoke('lan-sync:set-enabled', [true])
    expect(close().preventDefault).toHaveBeenCalled()
    expect(window.hide).toHaveBeenCalledTimes(1)

    // Another close handler already took over.
    close(true)
    expect(window.hide).toHaveBeenCalledTimes(1)

    const cancelled = { defaultPrevented: false }
    electron.app.emit('before-quit', cancelled)
    cancelled.defaultPrevented = true
    await new Promise((resolve) => process.nextTick(resolve))
    expect(close().preventDefault).toHaveBeenCalled()

    electron.app.emit('before-quit', { defaultPrevented: false })
    await new Promise((resolve) => process.nextTick(resolve))
    expect(close().preventDefault).not.toHaveBeenCalled()
  })
})
