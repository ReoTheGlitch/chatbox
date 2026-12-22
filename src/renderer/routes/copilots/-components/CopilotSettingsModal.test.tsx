// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { CopilotDetail } from '@shared/types'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  show: vi.fn(),
  modal: { visible: true, resolve: vi.fn(), hide: vi.fn() },
  memory: { readEnabled: vi.fn(async () => false), setEnabled: vi.fn() },
  addOrUpdate: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) =>
      key.replace(/{{(\w+)}}/g, (_, name) => String(values[name])),
  }),
}))
vi.mock('@ebay/nice-modal-react', () => ({
  default: { show: mocks.show, create: (component: unknown) => component },
  useModal: () => mocks.modal,
}))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => false }))
vi.mock('@/hooks/useCopilots', () => ({ useCopilotMemory: () => mocks.memory }))
vi.mock('@/packages/event', () => ({ trackingEvent: vi.fn() }))
vi.mock('@/adapters/CurrentBlobStorage', () => ({ currentBlobStorage: {} }))
vi.mock('@/storage/StoreStorage', () => ({ StorageKeyGenerator: {} }))
vi.mock('@/components/Image', () => ({ ImageInStorage: () => null, handleImageInputAndSave: vi.fn() }))
vi.mock('./CopilotAvatar', () => ({ default: () => null }))
vi.mock('./CopilotMemoriesList', () => ({ CopilotMemoriesList: () => null }))
vi.mock('@/stores/agentPersonaStore', () => ({ listCopilotMemories: vi.fn() }))

import CopilotSettingsModal, { type CopilotSettingsModalProps } from './CopilotSettingsModal'
import { addFeaturedCopilot } from './copilotActions'

const copilot: CopilotDetail = {
  id: 'c1',
  name: 'Mira',
  prompt: 'x'.repeat(60_000),
  character: {
    greetings: ['Hello.', 'Evening.'],
    creator: 'Test Author',
    lorebook: { entries: [{ id: 'e', keys: ['lamp'], content: 'Lamp.', enabled: true, order: 1 }] },
  },
}

const Modal = CopilotSettingsModal as unknown as (props: CopilotSettingsModalProps) => JSX.Element
const draw = async (props: Partial<CopilotSettingsModalProps>) => {
  const onSave = vi.fn()
  render(
    <MantineProvider>
      <Modal mode="edit" onSave={onSave} {...props} />
    </MantineProvider>
  )
  await act(async () => {})
  return onSave
}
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
beforeEach(() => vi.clearAllMocks())
afterEach(() => cleanup())

describe('character copilot editor', () => {
  test('edits greetings, keeps the rest of the character and allows a long prompt', async () => {
    const onSave = await draw({ copilot })
    await click(screen.getAllByTestId(TestId.story.greetingRemove)[0])
    await click(screen.getByTestId(TestId.story.greetingAdd))
    fireEvent.change(screen.getAllByTestId(TestId.story.greetingInput)[1], { target: { value: 'Morning.' } })
    await click(screen.getByTestId(TestId.story.greetingAdd))
    fireEvent.change(screen.getByTestId(TestId.story.finalInstructions), { target: { value: 'Stay calm.' } })
    await click(screen.getByRole('button', { name: 'Save' }))
    expect((onSave.mock.calls[0][0] as CopilotDetail).character).toEqual({
      ...copilot.character,
      greetings: ['Evening.', 'Morning.'],
      finalInstructions: 'Stay calm.',
    })
  })

  test('saves a lorebook from its editor into the copilot', async () => {
    mocks.show.mockImplementationOnce(async (_id, props: { onSave: (book: unknown) => void }) =>
      props.onSave({ entries: [] })
    )
    const onSave = await draw({ copilot })
    await click(screen.getByTestId(TestId.story.lorebookRow))
    await click(screen.getByRole('button', { name: 'Save' }))
    expect((onSave.mock.calls[0][0] as CopilotDetail).character?.lorebook).toEqual({ entries: [] })
  })

  test('adds a character part to an ordinary copilot', async () => {
    const onSave = await draw({ copilot: { id: 'c2', name: 'Plain', prompt: 'Help.' } })
    await click(screen.getByTestId(TestId.story.addCharacter))
    await click(screen.getByRole('button', { name: 'Save' }))
    expect((onSave.mock.calls[0][0] as CopilotDetail).character).toEqual({ greetings: [] })
  })

  test('closes at once when nothing changed and asks first when something did', async () => {
    await draw({ copilot })
    await click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mocks.show).not.toHaveBeenCalled()
    expect(mocks.modal.hide).toHaveBeenCalled()

    mocks.modal.hide.mockClear()
    mocks.show.mockResolvedValueOnce(false)
    fireEvent.change(screen.getByTestId(TestId.story.finalInstructions), { target: { value: 'Changed.' } })
    await click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mocks.show).toHaveBeenCalledWith('confirm', expect.objectContaining({ title: 'Discard Changes?' }))
    expect(mocks.modal.hide).not.toHaveBeenCalled()
  })

  test('keeps the character when a copilot is added to My Copilots', () => {
    addFeaturedCopilot(copilot, { addIfMissing: mocks.addOrUpdate } as never)
    expect(mocks.addOrUpdate).toHaveBeenCalledWith(expect.objectContaining({ character: copilot.character }))
  })
})
