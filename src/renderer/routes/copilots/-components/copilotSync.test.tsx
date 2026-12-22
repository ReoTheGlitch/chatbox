// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { CopilotDetail } from '@shared/types'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  small: { current: false },
  modal: { visible: true, resolve: vi.fn(), hide: vi.fn() },
  memory: { readEnabled: vi.fn(async () => false), setEnabled: vi.fn() },
  store: { copilots: [] as CopilotDetail[], addOrUpdate: vi.fn(), remove: vi.fn() },
  toast: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@ebay/nice-modal-react', () => ({
  default: { show: vi.fn(), create: (component: unknown) => component },
  useModal: () => mocks.modal,
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({}) }))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => mocks.small.current }))
vi.mock('@/hooks/useCopilots', () => ({ useCopilotMemory: () => mocks.memory, useMyCopilots: () => mocks.store }))
vi.mock('@/hooks/useCopied', () => ({ useCopied: () => ({ copied: false, copy: vi.fn() }) }))
vi.mock('@/hooks/useBlob', () => ({ useFetchBlob: () => vi.fn() }))
vi.mock('@/packages/event', () => ({ trackingEvent: vi.fn() }))
vi.mock('@/packages/remote', () => ({}))
vi.mock('@/adapters/CurrentBlobStorage', () => ({ currentBlobStorage: {} }))
vi.mock('@/storage/StoreStorage', () => ({ StorageKeyGenerator: {} }))
vi.mock('@/components/Image', () => ({ ImageInStorage: () => null, handleImageInputAndSave: vi.fn() }))
vi.mock('@/components/ActionMenu', () => ({ default: ({ children }: { children: ReactNode }) => children }))
vi.mock('./CopilotAvatar', () => ({ default: () => null }))
vi.mock('./CopilotMemoriesList', () => ({ CopilotMemoriesList: () => null }))
vi.mock('@/stores/agentPersonaStore', () => ({ listCopilotMemories: vi.fn() }))
vi.mock('@/stores/toastActions', () => ({ add: mocks.toast }))

import { CharacterChangedBySyncError, type CharacterSaveGuard, copilotEditorId, openEditors } from '@/sync/open-editors'
import CopilotDetailModal from './CopilotDetailModal'
import CopilotItem from './CopilotItem'
import CopilotSettingsModal, { type CopilotSettingsModalProps } from './CopilotSettingsModal'

const plain: CopilotDetail = { id: 'k1', name: 'Mira', prompt: 'Be calm.' }
const copy: CopilotDetail = { ...plain, id: 'k1~phone' }
const draw = (node: ReactNode) => render(<MantineProvider>{node}</MantineProvider>)
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element))

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  })
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})
beforeEach(() => {
  vi.clearAllMocks()
  mocks.small.current = false
})
afterEach(() => cleanup())

describe.each([
  ['desktop', false],
  ['phone', true],
])('the label of a second character, %s layout', (_, small) => {
  beforeEach(() => {
    mocks.small.current = small
  })

  test('is on the second one only, outside other buttons', () => {
    draw(<CopilotItem copilot={plain} />)
    expect(screen.queryByTestId(TestId.sync.copyLabel)).toBeNull()
    cleanup()
    draw(<CopilotItem copilot={copy} highlightTerm="Mi" />)
    const label = screen.getByTestId(TestId.sync.copyLabel)
    expect(label.parentElement?.closest('button')).toBeNull()
    expect(label.getAttribute('aria-label')).toContain('This character was changed')
  })

  test('is in the details, which leave sync free to write', () => {
    draw(<CopilotDetailModal opened onClose={vi.fn()} type="local" copilot={copy} />)
    expect(screen.getByTestId(TestId.sync.copyLabel)).toBeTruthy()
    expect(openEditors.isEditing(copilotEditorId(copy.id))).toBe(false)
  })
})

const Modal = CopilotSettingsModal as unknown as (props: CopilotSettingsModalProps) => JSX.Element

describe.each([
  ['desktop', false],
  ['phone', true],
])('editing a character during sync, %s layout', (layout, small) => {
  // Versions are kept for the whole run, so each case has its own character.
  const character = { ...plain, id: `edit-${layout}` }
  const id = copilotEditorId(character.id)
  // As the list does it: the guard is asked when the save gets its turn, not when Save is clicked.
  const onSave = vi.fn(async (_copilot: CopilotDetail, guard: CharacterSaveGuard) => {
    await Promise.resolve()
    if (guard.changedBySync()) throw new CharacterChangedBySyncError()
  })
  const typed = () => (screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value
  const open = async (props: Partial<CopilotSettingsModalProps>) => {
    const view = draw(<Modal mode="edit" onSave={onSave} {...props} />)
    await act(async () => {})
    return view
  }
  beforeEach(() => {
    mocks.small.current = small
  })

  test('holds the character while the form is open', async () => {
    const view = await open({ copilot: character })
    expect(openEditors.isEditing(id)).toBe(true)
    view.unmount()
    expect(openEditors.isEditing(id)).toBe(false)
  })

  test('holds nothing while a new character is made', async () => {
    const register = vi.spyOn(openEditors, 'register')
    await open({ copilot: null, mode: 'create' })
    expect(register).not.toHaveBeenCalled()
    register.mockRestore()
  })

  test('saves when sync wrote nothing', async () => {
    await open({ copilot: character })
    await click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalled()
  })

  const refused = (message: string) => {
    expect(mocks.memory.setEnabled).not.toHaveBeenCalled()
    expect(mocks.modal.hide).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining(message))
    expect(typed()).toBe('Typed name')
  }
  const type = () =>
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Typed name' } })

  test('refuses to save over what sync wrote and keeps the typed text', async () => {
    await open({ copilot: character })
    type()
    openEditors.beginSyncWrite(id)()
    await click(screen.getByRole('button', { name: 'Save' }))
    refused('changed through sync')
  })

  test('refuses a save that waited for a sync write', async () => {
    let release = () => {}
    onSave.mockImplementationOnce(async (_copilot, guard) => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      if (guard.changedBySync()) throw new CharacterChangedBySyncError()
    })
    await open({ copilot: character })
    type()
    await click(screen.getByRole('button', { name: 'Save' }))
    expect(mocks.modal.hide).not.toHaveBeenCalled()
    const end = openEditors.beginSyncWrite(id)
    await act(async () => release())
    end()
    refused('changed through sync')
  })

  test('stays open when saving fails for another reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onSave.mockRejectedValueOnce(new Error('disk full'))
    await open({ copilot: character })
    type()
    await click(screen.getByRole('button', { name: 'Save' }))
    refused('could not be saved')
    warn.mockRestore()
  })
})
