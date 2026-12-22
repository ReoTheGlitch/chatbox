// @vitest-environment jsdom

import NiceModal from '@ebay/nice-modal-react'
import { MantineProvider } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { Message } from '@shared/types'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  draftScene: vi.fn(),
  saveScene: vi.fn(async (..._args: unknown[]) => {}),
  updateStoryState: vi.fn(async (..._args: unknown[]) => 'stored'),
  setStoryState: vi.fn(async (..._args: unknown[]) => {}),
  pending: {} as Record<string, true>,
  modifyMessage: vi.fn(async (..._args: unknown[]) => {}),
  header: { current: undefined as unknown },
  copilots: [] as unknown[],
  toast: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) =>
      key.replace(/{{(\w+)}}/g, (_, name) => String(values[name])),
  }),
}))
vi.mock('@/stores/session/story-memory', () => {
  class StoryMemoryError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  }
  return {
    StoryMemoryError,
    draftScene: mocks.draftScene,
    saveScene: mocks.saveScene,
    updateStoryState: mocks.updateStoryState,
    setStoryState: mocks.setStoryState,
    useStoryStateActivity: (select: (state: { pending: Record<string, true> }) => unknown) =>
      select({ pending: mocks.pending }),
  }
})
vi.mock('@/stores/session/messages', () => ({ modifyMessage: mocks.modifyMessage }))
vi.mock('@/packages/token', () => ({ estimateTokens: (text: string) => text.length }))
vi.mock('@/stores/toastActions', () => ({ add: mocks.toast }))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => false }))
vi.mock('@/hooks/useCopilots', () => ({ useMyCopilots: () => ({ copilots: mocks.copilots }) }))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessionHooks: {
      useSessionHeaderValue: (_id: string, select: (header: unknown) => unknown) => select(mocks.header.current),
    },
  },
}))

import ConfirmModal from '@/modals/ConfirmModal'
import { StoryMemoryError } from '@/stores/session/story-memory'
import { GreetingSwitcher } from './GreetingSwitcher'
import LorebookEditor from './LorebookEditor'
import SceneSummaryDialog from './SceneSummaryDialog'
import { StorySettings } from './StorySettings'
import StoryStateDialog from './StoryStateDialog'
import { StoryStateLine } from './StoryStateLine'

NiceModal.register('confirm', ConfirmModal)
NiceModal.register('scene-summary', SceneSummaryDialog)
NiceModal.register('story-state', StoryStateDialog)
NiceModal.register('lorebook-editor', LorebookEditor)

const draw = (node: ReactNode) =>
  render(
    <MantineProvider>
      <NiceModal.Provider>{node}</NiceModal.Provider>
    </MantineProvider>
  )
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element))
const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } })
const openSummary = async () => {
  draw(null)
  await act(async () => void NiceModal.show('scene-summary', { sessionId: 's1' }))
  await screen.findByTestId(TestId.story.sceneDialog)
}
const range = { firstMessageId: 'a', lastMessageId: 'b', messageCount: 12 }
const draftResult = { range, name: 'At the harbour', content: 'They met.' }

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
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})
beforeEach(() => {
  mocks.draftScene.mockResolvedValue(draftResult)
  mocks.pending = {}
  mocks.copilots = []
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('scene summary', () => {
  test('streams, then saves the edited text as always included', async () => {
    let finish: (value: unknown) => void = () => {}
    mocks.draftScene.mockImplementation((_id, options) => {
      options.onText('They were walking')
      return new Promise((resolve) => (finish = resolve))
    })
    await openSummary()
    expect(await screen.findByText('They were walking')).toBeTruthy()
    await act(async () => finish(draftResult))
    expect(screen.getByText('Messages covered: 12')).toBeTruthy()
    type(screen.getByTestId(TestId.story.sceneText), 'They met at night.')
    await click(screen.getByTestId(TestId.story.sceneSave))
    expect(mocks.saveScene).toHaveBeenCalledWith(
      's1',
      { range, name: 'At the harbour', content: 'They met at night.' },
      undefined
    )
  })

  test('with keywords needs at least one and passes them', async () => {
    await openSummary()
    await click(screen.getByRole('switch', { name: 'Always include' }))
    expect((screen.getByTestId(TestId.story.sceneSave) as HTMLButtonElement).disabled).toBe(true)
    type(screen.getByTestId(TestId.story.sceneKeys), 'harbour, night')
    await click(screen.getByTestId(TestId.story.sceneSave))
    expect(mocks.saveScene.mock.calls[0][2]).toEqual(['harbour', 'night'])
  })

  test('cancel stops the model call', async () => {
    let signal: AbortSignal | undefined
    mocks.draftScene.mockImplementation((_id, options) => {
      signal = options.signal
      return new Promise(() => {})
    })
    await openSummary()
    await click(screen.getByTestId(TestId.story.sceneCancel))
    expect(signal?.aborted).toBe(true)
  })

  test('says what failed and tries again', async () => {
    mocks.draftScene.mockRejectedValueOnce(new StoryMemoryError('empty'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await openSummary()
    expect(screen.getByRole('alert').textContent).toBe('The model returned no text.')
    await click(screen.getByTestId(TestId.story.sceneRetry))
    expect(screen.getByTestId(TestId.story.sceneText)).toBeTruthy()
  })

  test('asks before edited text is thrown away', async () => {
    await openSummary()
    type(screen.getByTestId(TestId.story.sceneText), 'Mine')
    await click(screen.getByTestId(TestId.story.sceneCancel))
    expect(await screen.findByText('Discard Changes?')).toBeTruthy()
    expect(screen.getByTestId(TestId.story.sceneText)).toBeTruthy()
  })
})

const state = { time: 'Night', place: 'Harbour', present: ['Vee'], relationships: [], openThreads: ['The letter'] }
const reply = (extra: Partial<Message> = {}): Message => ({
  id: 'r1',
  role: 'assistant',
  contentParts: [{ type: 'text', text: 'Hello' }],
  ...extra,
})
const line = (msg: Message, canUpdate = true) => draw(<StoryStateLine sessionId="s1" msg={msg} canUpdate={canUpdate} />)

describe('story state', () => {
  test('is one line until opened', async () => {
    line(reply({ storyState: state }))
    expect(screen.getByTestId(TestId.story.stateToggle).textContent).toContain('Night · Harbour')
    expect(screen.queryByText('The letter')).toBeNull()
    await click(screen.getByTestId(TestId.story.stateToggle))
    expect(screen.getByText('The letter')).toBeTruthy()
  })

  test('edits, updates and clears', async () => {
    line(reply({ storyState: state }))
    await click(screen.getByTestId(TestId.story.stateToggle))
    await click(screen.getByTestId(TestId.story.stateUpdate))
    expect(mocks.updateStoryState).toHaveBeenCalledWith('s1', 'r1')
    await click(screen.getByTestId(TestId.story.stateEdit))
    type(await screen.findByLabelText('Present'), 'Vee\n\n Sam ')
    await click(screen.getByTestId(TestId.story.stateSave))
    expect(mocks.setStoryState).toHaveBeenCalledWith('s1', 'r1', { ...state, present: ['Vee', 'Sam'] })
    await click(screen.getByTestId(TestId.story.stateClear))
    const confirm = (await screen.findByText('Clear the story state?')).closest('[role="dialog"]') as HTMLElement
    await click(within(confirm).getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(mocks.setStoryState).toHaveBeenLastCalledWith('s1', 'r1', undefined))
  })

  test('says when an update failed, not when a newer reply took its place', async () => {
    line(reply())
    mocks.toast.mockClear()
    mocks.updateStoryState.mockResolvedValueOnce('replaced')
    await click(screen.getByTestId(TestId.story.stateUpdate))
    expect(mocks.toast).not.toHaveBeenCalled()
    mocks.updateStoryState.mockResolvedValueOnce('failed')
    await click(screen.getByTestId(TestId.story.stateUpdate))
    expect(mocks.toast).toHaveBeenCalledWith('The story state could not be updated.')
  })

  test('shows progress instead of the update button while one is made', () => {
    mocks.pending = { r1: true }
    line(reply())
    expect(screen.getByRole('status').textContent).toBe('Updating story state…')
    expect(screen.queryByTestId(TestId.story.stateUpdate)).toBeNull()
  })

  test('draws nothing without state where it cannot be made', () => {
    line(reply(), false)
    expect(screen.queryByTestId(TestId.story.state)).toBeNull()
  })
})

const story = { characterName: 'Vee', userName: 'Sam', greetings: ['Hi {{user}}, I am {{char}}.', 'Good evening.'] }
const switcher = (text: string, disabled = false) =>
  draw(<GreetingSwitcher sessionId="s1" msg={reply({ contentParts: [{ type: 'text', text }] })} disabled={disabled} />)
const savedText = () => (mocks.modifyMessage.mock.calls[0][1] as Message).contentParts

describe('greeting switcher', () => {
  beforeEach(() => {
    mocks.header.current = { settings: { story } }
  })

  test('replaces the text with the next greeting, names filled in', async () => {
    switcher('Good evening.')
    expect(screen.getByText('2 of 2')).toBeTruthy()
    await click(screen.getByTestId(TestId.story.greetingNext))
    expect(savedText()).toEqual([{ type: 'text', text: 'Hi Sam, I am Vee.' }])
    expect(mocks.modifyMessage.mock.calls[0][2]).toBe(true)
  })

  test('asks before replacing a text of its own', async () => {
    switcher('I rewrote this.')
    await click(screen.getByTestId(TestId.story.greetingNext))
    expect(await screen.findByText('Replace this message?')).toBeTruthy()
    expect(mocks.modifyMessage).not.toHaveBeenCalled()
    await click(screen.getByRole('button', { name: 'Replace' }))
    await waitFor(() => expect(mocks.modifyMessage).toHaveBeenCalled())
  })

  test('is off while a reply is generating', () => {
    switcher('Good evening.', true)
    expect((screen.getByTestId(TestId.story.greetingNext) as HTMLButtonElement).disabled).toBe(true)
  })

  test('takes the greetings of the copilot for a chat without stored ones', () => {
    mocks.header.current = { copilotId: 'c1', settings: {} }
    mocks.copilots = [{ id: 'c1', name: 'Vee', character: { greetings: ['One', 'Two'] } }]
    switcher('Two')
    expect(screen.getByText('2 of 2')).toBeTruthy()
  })

  test('is absent with one greeting or a deleted copilot', () => {
    mocks.header.current = { settings: { story: { ...story, greetings: ['Only'] } } }
    switcher('Only')
    expect(screen.queryByTestId(TestId.story.greetingNext)).toBeNull()
    mocks.header.current = { copilotId: 'gone', settings: {} }
    switcher('Only')
    expect(screen.queryByTestId(TestId.story.greetingNext)).toBeNull()
  })
})

test('a chat without a story can turn the story state on', async () => {
  const onChange = vi.fn(async () => true)
  draw(<StorySettings sessionId="s1" characterName="Vee" onChange={onChange} />)
  expect(screen.getByText('Makes one extra model call after each reply.')).toBeTruthy()
  await click(screen.getByRole('switch', { name: /Keep track of the story state/ }))
  expect(onChange).toHaveBeenCalledWith({ characterName: 'Vee', trackState: true })
})

test('the lorebook marks scene summaries', async () => {
  const entry = { id: 'e', name: 'At the harbour', keys: [], content: 'x', enabled: true, order: 1 }
  draw(null)
  await act(
    async () =>
      void NiceModal.show('lorebook-editor', {
        lorebook: { entries: [{ ...entry, scene: { firstMessageId: 'a', lastMessageId: 'b' } }] },
        onSave: vi.fn(),
      })
  )
  expect(await screen.findByText('Scene')).toBeTruthy()
})
