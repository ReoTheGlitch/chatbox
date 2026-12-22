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
  characters: {
    list: vi.fn(),
    read: vi.fn(),
    restore: vi.fn(async () => 'new-character'),
    remove: vi.fn(async () => {}),
  },
  navigate: vi.fn(),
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
  listCharacterRecovery: mocks.characters.list,
  readCharacterRecovery: mocks.characters.read,
  restoreCharacter: mocks.characters.restore,
  deleteCharacterRecovery: mocks.characters.remove,
}))
vi.mock('@/navigation', () => ({ navigateToDynamicPath: mocks.navigate }))
vi.mock('@/platform', () => ({ default: { getSessionSyncStore: () => mocks.sync } }))
vi.mock('@/stores/session/crud', () => ({ switchCurrentSession: mocks.open }))
vi.mock('@/packages/navigator', () => ({ copyToClipboard: vi.fn() }))

import {
  type HeldDeletions,
  initialClientState,
  type LanSyncClientState,
  lanSyncStore,
  type SyncSummary,
} from '@/sync/lan-sync-store'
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
const counts = { received: 0, sent: 0, copies: 0, deletedHere: 0, deletedThere: 0, skipped: [] }
const summary = (patch: Partial<SyncSummary> = {}): SyncSummary => ({ at: 0, ...counts, characters: counts, ...patch })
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

  test('shows when each phone was paired', () => {
    draw(<LanSyncPage />)
    expect(screen.getByTestId(TestId.sync.device).textContent).toMatch(/Paired: 19\d\d-\d\d-\d\d .*No contact yet/)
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
      lastSync: summary({
        received: 2,
        sent: 1,
        copies: 1,
        deletedThere: 3,
        skipped: [{ chatId: 'a', name: 'Holiday', side: 'pc', reason: 'attachments' }],
        folders: { changed: 4, moved: 5 },
      }),
    })
    draw(<LanSyncPage />)
    expect(screen.getByText('Connected to Test PC')).toBeTruthy()
    const result = screen.getByTestId(TestId.sync.result).textContent
    for (const line of [
      'Received from the computer: 2',
      'Sent to the computer: 1',
      'kept as second chats: 1',
      'Deleted on the computer: 3',
      'Projects changed: 4',
      'Chats moved between projects: 5',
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

  test('counts characters on their own lines and names the skipped ones', () => {
    client({
      paired: true,
      lastSync: summary({
        characters: {
          received: 1,
          sent: 2,
          copies: 3,
          deletedHere: 4,
          deletedThere: 5,
          skipped: [
            { chatId: 'x', name: 'Mira', side: 'phone', reason: 'busy:editing' },
            { chatId: 'y', name: null, side: 'pc', reason: 'attachments' },
          ],
        },
      }),
    })
    draw(<LanSyncPage />)
    const result = screen.getByTestId(TestId.sync.result).textContent
    for (const line of [
      'Characters received from the computer: 1',
      'Characters sent to the computer: 2',
      'Characters changed on both, kept twice: 3',
      'Characters deleted on this phone: 4',
      'Characters deleted on the computer: 5',
      'Skipped characters: 2',
      'Mira: it is being edited',
      'A character that is not on this phone: a picture or file did not arrive',
    ]) {
      expect(result).toContain(line)
    }
    expect(result).not.toContain('up to date')
    expect(result).not.toContain('Skipped: ')
  })

  test.each([
    ['nothing happened', {}, true],
    ['only a character arrived', { characters: { ...counts, received: 1 } }, false],
    ['only a chat arrived', { received: 1 }, false],
  ] as const)('says everything was up to date only when %s', (_, patch, upToDate) => {
    client({ paired: true, lastSync: summary(patch) })
    draw(<LanSyncPage />)
    expect(screen.queryByText('Everything was up to date.') !== null).toBe(upToDate)
  })

  test('lists held deletions by side and kind, and passes on either choice', () => {
    const held: HeldDeletions = {
      here: [
        { kind: 'chat', chatId: 'a', name: 'Recipes' },
        { kind: 'character', chatId: 'c', name: 'Mira' },
      ],
      there: [
        { kind: 'chat', chatId: 'b', name: null },
        { kind: 'character', chatId: 'd', name: null },
      ],
    }
    client({ paired: true, held, asking: true })
    draw(<DeletionDialog id="deletions" />)
    const text = document.body.textContent
    expect(text).toContain('Would be deleted on this phone:ChatsRecipesCharactersMira')
    expect(text).toContain(
      'Would be deleted on the computer:ChatsA chat whose title is not known any moreCharactersA character whose name'
    )
    fireEvent.click(screen.getByTestId(TestId.sync.deletionKeep))
    expect(mocks.client.keepDeletions).toHaveBeenCalled()
    expect(mocks.client.applyDeletions).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId(TestId.sync.deletionApply))
    expect(mocks.client.applyDeletions).toHaveBeenCalledWith([...held.here, ...held.there])
  })

  test('asks about characters alone without speaking of chats', () => {
    client({
      paired: true,
      asking: true,
      held: { here: [{ kind: 'character', chatId: 'c', name: 'Mira' }], there: [] },
    })
    draw(<DeletionDialog id="deletions" />)
    expect(screen.getByRole('dialog').textContent).not.toMatch(/chat/i)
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
    mocks.characters.list.mockResolvedValue([])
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

describe.each([
  ['desktop', false],
  ['phone', true],
])('earlier versions of characters, %s layout', (_, small) => {
  const copilot = {
    id: 'k1',
    name: 'Mira',
    prompt: '<img src="https://example.test/p.png"> prompt',
    description: '[link](https://example.test)',
    avatar: { type: 'url' as const, url: 'https://example.test/a.png' },
    character: {
      greetings: ['Hello.', 'Evening.'],
      lorebook: { entries: [{ id: 'e', keys: ['lamp'], content: 'Old lamp.', enabled: true, order: 1 }] },
    },
  }
  const saved = { id: 'k-r1', copilotId: 'k1', name: 'Mira', reason: 'take' as const, savedAt: 0 }

  beforeEach(() => {
    mocks.smallScreen.current = small
    lanSyncStore.setState({ role: 'host', host: hostState })
    mocks.sync.listRecovery.mockResolvedValue([])
    mocks.characters.list.mockResolvedValue([saved])
    mocks.characters.read.mockResolvedValue({ ...saved, copilot })
  })

  const open = async () => {
    draw(<LanSyncPage />)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.history)))
    await screen.findByText('Mira')
  }
  const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)))

  test('puts the buttons under the title on a phone only', async () => {
    await open()
    const text = screen.getByText('Mira').parentElement
    expect(text?.classList.contains('basis-full')).toBe(small)
  })

  test('previews as plain text, without links or pictures', async () => {
    await open()
    await press(TestId.sync.historyView)
    const preview = screen.getByTestId(TestId.sync.historyPreview)
    for (const text of [
      'Mira',
      '<img src="https://example.test/p.png"> prompt',
      '[link](https://example.test)',
      'Hello.',
      'Evening.',
      'Lorebook: lamp',
      'Old lamp.',
    ]) {
      expect(preview.textContent).toContain(text)
    }
    expect(document.querySelector('img,a[href],input,textarea')).toBeNull()
  })

  test('restores as a new character and opens My Copilots', async () => {
    await open()
    expect(screen.getByTestId(TestId.sync.historyRestore).textContent).toBe('Restore as new character')
    await press(TestId.sync.historyRestore)
    expect(mocks.characters.restore).toHaveBeenCalledWith('k-r1')
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/copilots' })
  })

  test('stays on the page when restoring fails', async () => {
    mocks.characters.restore.mockRejectedValueOnce(new Error('invented'))
    await open()
    await press(TestId.sync.historyRestore)
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('did not work')
  })

  test('deletes one only when confirmed', async () => {
    await open()
    mocks.confirm.mockResolvedValueOnce(false)
    await press(TestId.sync.historyDelete)
    expect(mocks.characters.remove).not.toHaveBeenCalled()
    await press(TestId.sync.historyDelete)
    expect(mocks.characters.remove).toHaveBeenCalledWith('k-r1')
  })

  test.each(['chats', 'characters'])('still shows the other list when the %s do not load', async (broken) => {
    const list = broken === 'chats' ? mocks.sync.listRecovery : mocks.characters.list
    list.mockRejectedValue(new Error('invented'))
    if (broken === 'characters') {
      mocks.sync.listRecovery.mockResolvedValue([
        { id: 'r1', sessionId: 'c1', name: 'Story', reason: 'take', savedAt: 0 },
      ])
    }
    draw(<LanSyncPage />)
    await act(async () => void fireEvent.click(screen.getByTestId(TestId.sync.history)))
    expect(await screen.findByText(broken === 'chats' ? 'Mira' : 'Story')).toBeTruthy()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.queryByText('Loading...')).toBeNull()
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

test('the copy label of a character speaks of characters', async () => {
  draw(<CopyLabel kind="character" />)
  fireEvent.click(screen.getByTestId(TestId.sync.copyLabel))
  expect(await screen.findByText(/This character was changed/)).toBeTruthy()
})
