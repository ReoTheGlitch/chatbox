// @vitest-environment jsdom

import { CardImportError, type ImportedCard, type Lorebook } from '@chatbox/core/story'
import NiceModal from '@ebay/nice-modal-react'
import { MantineProvider } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readCard: vi.fn(),
  addOrUpdate: vi.fn(async (_copilot: unknown) => {}),
  reload: vi.fn(async () => {}),
  blob: { set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
  navigate: vi.fn(),
  toast: vi.fn(),
  track: vi.fn(),
  transcript: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) =>
      key.replace(/{{(\w+)}}/g, (_, name) => String(values[name])),
  }),
}))
vi.mock('@chatbox/core/story', async (original) => {
  const actual = await original<typeof import('@chatbox/core/story')>()
  mocks.readCard.mockImplementation(actual.readCharacterCard)
  return { ...actual, readCharacterCard: mocks.readCard }
})
vi.mock('@/stores/copilotStore', () => ({
  addOrUpdateMyCopilot: mocks.addOrUpdate,
  reloadCopilotDefinitions: mocks.reload,
}))
vi.mock('@/adapters/CurrentBlobStorage', () => ({ currentBlobStorage: mocks.blob }))
vi.mock('@/storage/StoreStorage', () => ({ StorageKeyGenerator: { picture: (name: string) => `picture:${name}` } }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/stores/toastActions', () => ({ add: mocks.toast }))
vi.mock('@/packages/event', () => ({ trackingEvent: mocks.track }))
vi.mock('@/packages/token', () => ({ estimateTokens: (text: string) => text.length }))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => false }))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: { sessions: { readSessionTranscriptWindow: mocks.transcript } },
}))

import ConfirmModal from '@/modals/ConfirmModal'
import { CardImport } from './CardImport'
import LorebookEditor from './LorebookEditor'
import { StorySettings } from './StorySettings'

NiceModal.register('confirm', ConfirmModal)
NiceModal.register('lorebook-editor', LorebookEditor)

const draw = (node: ReactNode) =>
  render(
    <MantineProvider>
      <NiceModal.Provider>{node}</NiceModal.Provider>
    </MantineProvider>
  )
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element))
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } })
const file = (content: unknown, name = 'card.json') => new File([JSON.stringify(content)], name)
const pick = (testId: string, chosen: File) =>
  act(async () => void fireEvent.change(screen.getByTestId(testId), { target: { files: [chosen] } }))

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
  // jsdom's File has no arrayBuffer().
  File.prototype.arrayBuffer ??= function (this: File) {
    return new Promise<ArrayBuffer>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.readAsArrayBuffer(this)
    })
  }
})
beforeEach(() => vi.clearAllMocks())
afterEach(() => cleanup())

const card = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'Mira Vale',
    description: 'A lighthouse keeper.',
    first_mes: 'Hello {{user}}.',
    alternate_greetings: ['The lamp is out.'],
    creator: 'Test Author',
    creator_notes: '![picture](https://example.com/x.png) Be kind.',
    character_book: { entries: [{ keys: ['lamp'], content: 'The lamp is old.', insertion_order: 1 }] },
  },
}

describe('card import', () => {
  const importButton = () => (
    <CardImport>
      {(open) => (
        <button type="button" onClick={open}>
          Import
        </button>
      )}
    </CardImport>
  )

  test('previews the card as plain text, saves it and starts a chat', async () => {
    draw(importButton())
    await pick(TestId.story.importFile, file(card))
    const dialog = await screen.findByTestId(TestId.story.importDialog)
    expect(dialog.textContent).toContain('Mira Vale')
    expect(dialog.textContent).toContain('Greetings: 2')
    expect(dialog.textContent).toContain('Lorebook entries: 1')
    expect(dialog.textContent).toContain('![picture](https://example.com/x.png) Be kind.')
    expect(dialog.querySelector('img')).toBeNull()

    await click(screen.getByTestId(TestId.story.importStart))
    const saved = mocks.addOrUpdate.mock.calls[0][0] as { id: string; character: { greetings: string[] } }
    expect(saved.character.greetings).toEqual(['Hello {{user}}.', 'The lamp is out.'])
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/', search: { copilotId: saved.id } })
    expect(JSON.stringify(mocks.track.mock.calls)).not.toContain('Mira')
  })

  test.each([
    ['not-a-card', 'not a character card'],
    ['too-large', 'too large'],
    ['damaged', 'damaged'],
    ['no-name', 'no character name'],
  ] as const)('explains %s', async (code, message) => {
    mocks.readCard.mockImplementationOnce(() => {
      throw new CardImportError(code)
    })
    draw(importButton())
    await pick(TestId.story.importFile, file({}))
    expect((await screen.findByTestId(TestId.story.importError)).textContent).toContain(message)
    expect(screen.queryByTestId(TestId.story.importSave)).toBeNull()
  })

  test('leaves nothing behind when saving fails', async () => {
    const withPicture: ImportedCard = {
      name: 'Mira Vale',
      tags: [],
      prompt: 'You are {{char}}.',
      character: { greetings: [] },
      picture: { bytes: new Uint8Array([1, 2, 3]), mediaType: 'image/png' },
      notes: { regexEntries: 1, ignoredDecorators: 0, droppedEntries: 0 },
    }
    mocks.readCard.mockReturnValueOnce(withPicture)
    mocks.addOrUpdate.mockRejectedValueOnce(new Error('disk full'))
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    draw(importButton())
    await pick(TestId.story.importFile, file({}))
    expect(await screen.findByText('Entries with regular expression keys: 1. Such keys never match.')).toBeTruthy()
    await click(await screen.findByTestId(TestId.story.importSave))
    await waitFor(() =>
      expect(screen.getByTestId(TestId.story.importError).textContent).toContain('could not be saved')
    )
    expect(mocks.blob.remove).toHaveBeenCalledWith(expect.stringMatching(/^picture:copilot-icon:/))
    expect(mocks.reload).toHaveBeenCalled()
  })
})

const book: Lorebook = {
  entries: [
    { id: 'a', name: 'Lamp', keys: ['lamp, the old one'], content: 'Old lamp.', enabled: true, order: 1 },
    { id: 'b', name: 'Harbour', keys: ['{{char}}'], content: 'A harbour.', enabled: true, order: 2 },
  ],
}

describe('lorebook editor', () => {
  const open = async (lorebook: Lorebook = book, onSave = vi.fn(), extra = {}) => {
    draw(null)
    await act(async () => void NiceModal.show('lorebook-editor', { lorebook, onSave, ...extra }))
    await screen.findByTestId(TestId.story.lorebook)
    return onSave
  }
  const save = () => click(screen.getByTestId(TestId.story.lorebookSave))
  const done = () => click(screen.getByTestId(TestId.story.lorebookDone))

  test('adds, edits and switches entries, keeping keys that contain commas', async () => {
    const onSave = await open()
    await click(screen.getByText('Lamp'))
    type(screen.getByLabelText('Text'), 'A new lamp.')
    await done()
    await click(screen.getByTestId(TestId.story.lorebookAdd))
    type(screen.getByLabelText('Keywords'), 'boat, oar')
    await done()
    await click(screen.getByRole('switch', { name: 'Use Harbour' }))
    await save()
    const saved = onSave.mock.calls[0][0] as Lorebook
    expect(saved.entries[0]).toMatchObject({ keys: ['lamp, the old one'], content: 'A new lamp.' })
    expect(saved.entries[1].enabled).toBe(false)
    expect(saved.entries[2]).toMatchObject({ keys: ['boat', 'oar'], order: 3 })
  })

  test('deletes only when confirmed, and searches', async () => {
    const onSave = await open()
    type(screen.getByTestId(TestId.story.lorebookSearch), 'harb')
    expect(screen.getAllByTestId(TestId.story.lorebookEntry)).toHaveLength(1)
    await click(screen.getByTestId(TestId.story.lorebookDelete))
    await click(await screen.findByRole('button', { name: 'Delete' }))
    await save()
    expect((onSave.mock.calls[0][0] as Lorebook).entries.map((entry) => entry.id)).toEqual(['a'])
  })

  test('pages a large book', async () => {
    const entries = Array.from({ length: 5000 }, (_, i) => ({ ...book.entries[0], id: `${i}`, name: `Entry ${i}` }))
    await open({ entries })
    expect(screen.getAllByTestId(TestId.story.lorebookEntry)).toHaveLength(50)
  })

  test('imports a file by adding to or replacing the entries', async () => {
    const world = { entries: { '0': { uid: 0, key: ['tide'], content: 'Tides.', order: 1 } } }
    const onSave = await open()
    await pick(TestId.story.lorebookFile, file(world, 'world.json'))
    await click(await screen.findByTestId(TestId.story.lorebookImportAdd))
    expect(screen.getAllByTestId(TestId.story.lorebookEntry)).toHaveLength(3)
    await pick(TestId.story.lorebookFile, file(world, 'world.json'))
    await click(await screen.findByTestId(TestId.story.lorebookImportReplace))
    await save()
    expect((onSave.mock.calls[0][0] as Lorebook).entries.map((entry) => entry.content)).toEqual(['Tides.'])
  })

  test('says why a file cannot be imported', async () => {
    await open()
    await pick(TestId.story.lorebookFile, file({ hello: 'there' }))
    expect((await screen.findByRole('status')).textContent).toBe('This file is not a character card or lorebook.')
  })

  test('asks before discarding changes and stays open when saving is refused', async () => {
    const onSave = await open(
      book,
      vi.fn(() => false)
    )
    await click(screen.getByRole('switch', { name: 'Use Lamp' }))
    await click(screen.getByTestId(TestId.story.lorebookCancel))
    const dialog = (await screen.findByText('Discard Changes?')).closest('[role="dialog"]') as HTMLElement
    await click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await save()
    expect(onSave).toHaveBeenCalled()
    expect(screen.getByTestId(TestId.story.lorebook)).toBeTruthy()
  })

  test('marks the entries used by the recent messages of a chat', async () => {
    await open(book, vi.fn(), { recentTexts: ['Is Mira there?'], names: { char: 'Mira' } })
    const rows = screen.getAllByTestId(TestId.story.lorebookEntry)
    expect(rows[0].textContent).not.toContain('Used now')
    expect(rows[1].textContent).toContain('Used now')
  })
})

describe('story in chat settings', () => {
  const settings = (story: Parameters<typeof StorySettings>[0]['story'], onChange = vi.fn(async () => true)) => {
    draw(<StorySettings sessionId="chat" characterName="Mira" story={story} onChange={onChange} />)
    return onChange
  }

  test('saves the name and the final instructions together', async () => {
    const onChange = settings({ characterName: 'Mira', lorebook: book })
    const name = screen.getByTestId(TestId.story.userName)
    type(name, 'Sam')
    await act(async () => void fireEvent.blur(name))
    const instructions = screen.getByTestId(TestId.story.finalInstructions)
    type(instructions, 'Stay in character.')
    await act(async () => void fireEvent.blur(instructions))
    expect(onChange).toHaveBeenLastCalledWith({
      characterName: 'Mira',
      lorebook: book,
      userName: 'Sam',
      finalInstructions: 'Stay in character.',
    })
  })

  test('adds a lorebook to a chat without a story and edits it', async () => {
    mocks.transcript.mockResolvedValue({ messages: [] })
    const onChange = settings(undefined)
    await click(screen.getByTestId(TestId.story.addLorebook))
    expect(onChange).toHaveBeenCalledWith({ characterName: 'Mira', lorebook: { entries: [] } })
    expect(await screen.findByTestId(TestId.story.lorebook)).toBeTruthy()
  })
})
