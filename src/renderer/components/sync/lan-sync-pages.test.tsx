// @vitest-environment jsdom

import { encodeSessionTree } from '@chatbox/core/session/session-tree'
import { MantineProvider } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { convertLegacyTreeToRowFormat } from '../../../../packages/chatbox-core/src/application/session/compatibility/row-format'

const mocks = vi.hoisted(() => ({
  platform: { current: 'host' as 'host' | 'client' | null },
  smallScreen: { current: false },
  host: {
    setEnabled: vi.fn(async () => {}),
    createPairing: vi.fn(),
    cancelPairing: vi.fn(async () => {}),
    revokeDevice: vi.fn(async () => {}),
  },
  client: {
    syncNow: vi.fn(),
    scan: vi.fn(async (): Promise<string | null> => null),
    pair: vi.fn(async () => true),
    unpair: vi.fn(async () => {}),
    setAutoSync: vi.fn(),
    applyDeletions: vi.fn(async () => {}),
    keepDeletions: vi.fn(),
    reviewDeletions: vi.fn(),
  },
  modal: { visible: true, hide: vi.fn(async () => {}) },
  confirm: vi.fn(async (): Promise<boolean> => true),
  sync: { listRecovery: vi.fn(), readRecovery: vi.fn(), deleteRecovery: vi.fn(async () => {}) },
  restore: vi.fn(async () => 'new-chat'),
  open: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) =>
      key.replace(/{{(\w+)}}/g, (_, name) => String(values[name])),
  }),
}))
vi.mock('@ebay/nice-modal-react', () => ({
  default: { show: mocks.confirm, create: (component: unknown) => component },
  useModal: () => mocks.modal,
}))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => mocks.smallScreen.current }))
vi.mock('@/sync/support', () => ({ lanSyncPlatform: () => mocks.platform.current }))
vi.mock('@/sync/lan-sync', () => ({
  getLanSyncHost: () => mocks.host,
  getLanSyncClient: () => mocks.client,
  restoreEarlierVersion: mocks.restore,
}))
vi.mock('@/platform', () => ({ default: { getSessionSyncStore: () => mocks.sync } }))
vi.mock('@/stores/session/crud', () => ({ switchCurrentSession: mocks.open }))
vi.mock('@/packages/navigator', () => ({ copyToClipboard: vi.fn() }))

import { initialClientState, type LanSyncClientState, lanSyncStore } from '@/sync/lan-sync-store'
import { CopyLabel } from './CopyLabel'
import { DeletionDialog } from './DeletionDialog'
import { LanSyncPage } from './LanSyncPage'

const hostState = {
  enabled: true,
  status: 'listening' as const,
  port: 41789,
  addresses: ['192.168.1.20'],
  devices: [{ id: 'd1', name: 'Test phone', pairedAt: 1, lastSeenAt: null }],
}
const client = (patch: Partial<LanSyncClientState>) =>
  lanSyncStore.setState({ role: 'client', client: { ...initialClientState, ...patch } })
const draw = (node: ReactNode) => render(<MantineProvider>{node}</MantineProvider>)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.platform.current = 'host'
  mocks.smallScreen.current = false
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  })
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})
afterEach(() => cleanup())

describe('sync page on the PC', () => {
  beforeEach(() => {
    lanSyncStore.setState({ role: 'host', host: hostState })
    mocks.host.createPairing.mockResolvedValue({ text: 'CBSYNC1:invented', expiresAt: Date.now() + 300_000 })
  })

  test('shows the status and the paired phones, and removes one only when confirmed', async () => {
    draw(<LanSyncPage />)
    expect(screen.getByTestId(TestId.sync.status).textContent).toBe('Ready. Address: 192.168.1.20:41789')
    expect(screen.getByText('Test phone')).toBeTruthy()
    mocks.confirm.mockResolvedValueOnce(false)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.deviceRemove)))
    expect(mocks.host.revokeDevice).not.toHaveBeenCalled()
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.deviceRemove)))
    expect(mocks.host.revokeDevice).toHaveBeenCalledWith('d1')
  })

  test.each([
    ['port-in-use', 'network port is used'],
    ['no-network', 'No home network found'],
    ['failed', 'could not start'],
  ] as const)('explains the error %s and offers no pairing', (error, text) => {
    lanSyncStore.setState({ host: { ...hostState, status: 'error', error } })
    draw(<LanSyncPage />)
    expect(screen.getByTestId(TestId.sync.status).textContent).toContain(text)
    expect((screen.getByTestId(TestId.sync.pair) as HTMLButtonElement).disabled).toBe(true)
  })

  test('turns sync on and off', async () => {
    draw(<LanSyncPage />)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.enable)))
    expect(mocks.host.setEnabled).toHaveBeenCalledWith(false)
  })

  test('shows the code and its text, and closes when a phone pairs', async () => {
    draw(<LanSyncPage />)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.pair)))
    expect(screen.getByTestId(TestId.sync.pairQr).querySelector('path')?.getAttribute('d')).toMatch(/^M/)
    expect((screen.getByTestId(TestId.sync.pairText) as HTMLTextAreaElement).value).toBe('CBSYNC1:invented')
    expect(screen.getByRole('timer').textContent).toMatch(/^Valid for [45]:\d\d$/)
    act(() =>
      lanSyncStore.setState({
        host: { ...hostState, devices: [...hostState.devices, { id: 'd2', name: 'New', pairedAt: 2, lastSeenAt: 2 }] },
      })
    )
    await waitFor(() => expect(screen.queryByTestId(TestId.sync.pairDialog)).toBeNull())
    expect(mocks.host.cancelPairing).not.toHaveBeenCalled()
  })

  test('offers a new code once the shown one has expired', async () => {
    mocks.host.createPairing.mockResolvedValueOnce({ text: 'CBSYNC1:old', expiresAt: Date.now() - 1 })
    draw(<LanSyncPage />)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.pair)))
    expect(screen.queryByTestId(TestId.sync.pairQr)).toBeNull()
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.pairNewCode)))
    expect(screen.getByTestId(TestId.sync.pairQr)).toBeTruthy()
  })

  test('has no page where there is no sync', () => {
    mocks.platform.current = null
    draw(<LanSyncPage />)
    expect(screen.queryByTestId(TestId.sync.page)).toBeNull()
  })
})

describe('sync page on the phone', () => {
  beforeEach(() => {
    mocks.platform.current = 'client'
    mocks.smallScreen.current = true
  })

  test('pairs by pasted text or by scanning', async () => {
    client({})
    draw(<LanSyncPage />)
    fireEvent.change(screen.getByTestId(TestId.sync.pasteText), { target: { value: 'CBSYNC1:invented' } })
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.connect)))
    expect(mocks.client.pair).toHaveBeenLastCalledWith('CBSYNC1:invented')
    mocks.client.scan.mockResolvedValueOnce('CBSYNC1:scanned')
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.scan)))
    expect(mocks.client.pair).toHaveBeenLastCalledWith('CBSYNC1:scanned')
    act(() => client({ pairProblem: 'EXPIRED' }))
    expect(screen.getByRole('alert').textContent).toContain('expired')
  })

  test('shows the connected PC and the last result in words', async () => {
    client({
      paired: true,
      hostName: 'Test PC',
      lastSync: {
        at: 0,
        received: 2,
        sent: 1,
        copies: 1,
        deletedHere: 0,
        deletedThere: 3,
        skipped: [{ chatId: 'a', name: 'Holiday', side: 'pc', reason: 'attachments' }],
      },
    })
    draw(<LanSyncPage />)
    expect(screen.getByText('Connected to Test PC')).toBeTruthy()
    const result = screen.getByTestId(TestId.sync.result).textContent
    for (const line of [
      'Received from the computer: 2',
      'Sent to the computer: 1',
      'kept as second chats: 1',
      'Deleted on the computer: 3',
      'Holiday: a picture or file did not arrive, it will be tried again',
    ]) {
      expect(result).toContain(line)
    }
    expect(result).not.toContain('Deleted on this phone')
    fireEvent.click(screen.getByTestId(TestId.sync.syncNow))
    expect(mocks.client.syncNow).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId(TestId.sync.auto))
    expect(mocks.client.setAutoSync).toHaveBeenCalledWith(false)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.disconnect)))
    expect(mocks.client.unpair).toHaveBeenCalled()
    expect(screen.queryByTestId(TestId.sync.scan)).toBeNull()
  })

  test('shows the files transferred while a sync runs', () => {
    client({ paired: true, running: true, progress: { files: 3, chars: 13_000_000 } })
    draw(<LanSyncPage />)
    expect(screen.getByRole('status').textContent).toBe('Files: 3, 12.4 MB')
    act(() => client({ paired: true, running: true, progress: { files: 0, chars: 0 } }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  test('hides the problem of the last sync while a new one runs', () => {
    client({ paired: true, problem: 'unreachable' })
    draw(<LanSyncPage />)
    expect(screen.queryByTestId(TestId.sync.problem)).toBeTruthy()
    act(() => client({ paired: true, running: true, problem: 'unreachable' }))
    expect(screen.queryByTestId(TestId.sync.problem)).toBeNull()
  })

  test('says that the PC removed this phone, and offers pairing again', () => {
    client({ paired: true, revoked: true })
    draw(<LanSyncPage />)
    expect(screen.getByTestId(TestId.sync.problem).textContent).toContain('removed this phone')
    expect(screen.getByTestId(TestId.sync.scan)).toBeTruthy()
    expect((screen.getByTestId(TestId.sync.syncNow) as HTMLButtonElement).disabled).toBe(true)
  })

  test.each([
    ['incompatible', 'same version'],
    ['unavailable', 'Try again later'],
    ['unreachable', 'cannot be reached'],
    ['wrong-certificate', 'not the one you paired with'],
  ] as const)('explains %s', (problem, text) => {
    client({ paired: true, problem })
    draw(<LanSyncPage />)
    expect(screen.getByTestId(TestId.sync.problem).textContent).toContain(text)
  })

  test('lists held deletions by title and side, and passes on either choice', () => {
    const held = { here: [{ chatId: 'a', name: 'Recipes' }], there: [{ chatId: 'b', name: null }] }
    client({ paired: true, held, asking: true })
    draw(<DeletionDialog id="deletions" />)
    expect(document.body.textContent).toContain('Would be deleted on this phone:Recipes')
    expect(document.body.textContent).toContain('Would be deleted on the computer:A chat whose title is not known')
    fireEvent.click(screen.getByTestId(TestId.sync.deletionKeep))
    expect(mocks.client.keepDeletions).toHaveBeenCalled()
    expect(mocks.client.applyDeletions).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId(TestId.sync.deletionApply))
    expect(mocks.client.applyDeletions).toHaveBeenCalledWith(['a', 'b'])
  })
})

describe('earlier versions', () => {
  const encoded = encodeSessionTree(
    {
      id: 'c1',
      name: 'Story',
      messages: [{ id: 'm1', role: 'user', contentParts: [{ type: 'text', text: 'old words' }] }],
    },
    { activeThreadId: 'c1', now: 1 }
  )
  if (!encoded.ok) throw new Error(encoded.reason)
  const tree = convertLegacyTreeToRowFormat(encoded.tree)
  const record = { session: tree.session, rows: { sessionId: 'c1', threads: tree.threads, messages: tree.messages } }

  beforeEach(() => {
    lanSyncStore.setState({ role: 'host', host: hostState })
    mocks.sync.listRecovery.mockResolvedValue([
      { id: 'r1', sessionId: 'c1', name: 'Story', reason: 'take', savedAt: 0 },
    ])
    mocks.sync.readRecovery.mockResolvedValue({ ...record, id: 'r1', name: 'Story' })
  })

  const open = async () => {
    draw(<LanSyncPage />)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.history)))
    await screen.findByText('Story')
  }

  test('lists name, reason and date, previews, and restores as a new chat', async () => {
    await open()
    expect(screen.getByTestId(TestId.sync.historyItem).textContent).toContain('newer version from the other device')
    expect(screen.getByTestId(TestId.sync.historyItem).textContent).toContain('1970-01-01')
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.historyView)))
    expect(screen.getByTestId(TestId.sync.historyPreview).textContent).toBe('Youold words')
    expect(screen.getByTestId(TestId.sync.historyPreview).querySelector('input,textarea,button')).toBeNull()
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.historyRestore)))
    expect(mocks.restore).toHaveBeenCalledWith('r1')
    expect(mocks.open).toHaveBeenCalledWith('new-chat')
    expect(mocks.sync.deleteRecovery).not.toHaveBeenCalled()
  })

  test('deletes one only when confirmed', async () => {
    await open()
    mocks.confirm.mockResolvedValueOnce(false)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.historyDelete)))
    expect(mocks.sync.deleteRecovery).not.toHaveBeenCalled()
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.historyDelete)))
    expect(mocks.sync.deleteRecovery).toHaveBeenCalledWith('r1')
  })
})

test('the copy label explains itself on a tap without opening the chat', async () => {
  const row = vi.fn()
  draw(
    <div onClick={row} onPointerDown={row}>
      <CopyLabel />
    </div>
  )
  const label = screen.getByTestId(TestId.sync.copyLabel)
  fireEvent.pointerDown(label)
  fireEvent.click(label)
  expect(await screen.findByText(/changed on both devices/)).toBeTruthy()
  expect(row).not.toHaveBeenCalled()
})
