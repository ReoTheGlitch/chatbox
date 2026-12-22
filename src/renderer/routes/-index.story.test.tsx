// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { CopilotDetail, Message } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { type ComponentType, lazy, Suspense } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  search: {} as { copilotId?: string },
  createSession: vi.fn(async (_session: unknown) => ({ id: 's1' })),
  track: vi.fn(),
  copilots: [] as unknown[],
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) =>
      key.replace(/{{(\w+)}}/g, (_, name) => String(values[name])),
    i18n: { language: 'en' },
  }),
}))
vi.mock('@tanstack/react-router', () => ({
  // The router plugin splits route components into lazy chunks.
  lazyRouteComponent: (load: () => Promise<Record<string, ComponentType>>, name: string) =>
    lazy(() => load().then((module) => ({ default: module[name] }))),
  createFileRoute: () => (options: object) => ({ ...options, useSearch: () => ({}) }),
  useRouterState: () => ({ location: { search: mocks.search } }),
}))
vi.mock('@chatbox/react/stores', () => ({ selectIsSignedIn: () => false }))
vi.mock('@/analytics/jk', () => ({ trackJkClickEvent: mocks.track }))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: { sessions: { createSession: mocks.createSession } },
}))
vi.mock('@/components/common/ChatboxWelcomeCard', () => ({ ChatboxWelcomeCard: () => null }))
vi.mock('@/components/Image', () => ({ ImageInStorage: () => null }))
vi.mock('@/components/InputBox/InputBox', () => ({
  default: ({ onSubmit }: { onSubmit: (payload: object) => void }) => (
    <button type="button" onClick={() => onSubmit({ constructedMessage: { id: 'u' } })}>
      send
    </button>
  ),
}))
vi.mock('@/components/layout/Page', () => ({ default: ({ children }: { children: unknown }) => children }))
vi.mock('@/dev/devToolsFlags', () => ({ getForceShowNewUserScenarioCardsFlag: () => false }))
vi.mock('@/hooks/useCopilots', () => ({
  useMyCopilots: () => ({ copilots: mocks.copilots }),
  useRemoteCopilotsByCursor: () => ({ copilots: [] }),
}))
vi.mock('@/hooks/useHomeWelcomeCardMode', () => ({ useHomeWelcomeCardMode: () => 'none' }))
vi.mock('@/hooks/useMessageInput', () => ({ clearMessageDraft: vi.fn(), messageDraftStorageKey: vi.fn() }))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => false }))
vi.mock('@/navigation', () => ({ getRouter: vi.fn() }))
vi.mock('@/packages/remote', () => ({ recordCopilotUsage: async () => {} }))
vi.mock('@/stores/authInfoStore', () => ({ useAuthInfoStore: () => false }))
vi.mock('@/stores/defaultChatModel', () => ({ resolveChatboxLicenseDefaultModel: () => undefined }))
vi.mock('@/stores/firstSuccessfulChat', () => ({ getHasCompletedFirstSuccessfulChat: async () => true }))
vi.mock('@/stores/lastUsedModelStore', () => ({ lastUsedModelStore: { getState: () => ({}) } }))
vi.mock('@/stores/session/agent-mode', () => ({ getSessionAgentModeEntry: () => ({ value: 'off' }) }))
vi.mock('@/stores/session/crud', () => ({ switchCurrentSession: vi.fn() }))
vi.mock('@/stores/session/generation', () => ({ generate: vi.fn() }))
vi.mock('@/stores/session/messages', () => ({ submitNewUserMessage: vi.fn(async () => {}) }))
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: { getState: () => ({ getSettings: () => ({}), defaultPrompt: 'Be helpful.' }) },
  useSettingsStore: () => undefined,
}))
vi.mock('@/stores/uiStore', async () => {
  const { useSyncExternalStore } = await import('react')
  let state: Record<string, unknown> = {}
  const listeners = new Set<() => void>()
  state = {
    newSessionState: {},
    sessionWebBrowsingMap: {},
    sessionAgentModeMap: {},
    showCopilotsInNewSession: false,
    storyUserName: '',
    setStoryUserName: (storyUserName: string) => {
      state = { ...state, storyUserName }
      for (const listener of listeners) listener()
    },
  }
  return {
    useUIStore: (select: (value: Record<string, unknown>) => unknown) =>
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        () => select(state)
      ),
  }
})
vi.mock('./-new-user-scenarios/NewUserScenarioGrid', () => ({ NewUserScenarioGrid: () => null }))

import { Route } from './index'

const mira: CopilotDetail = {
  id: 'mira',
  name: 'Mira Vale',
  prompt: 'You are {{char}}. The guest is {{user}}.',
  character: {
    nickname: 'Mira',
    greetings: ['Hello {{user}}, I am {{char}}.', 'Evening, {{user}}.'],
    lorebook: { entries: [{ id: 'e', keys: ['lamp'], content: 'Lamp.', enabled: true, order: 1 }] },
  },
}

const Index = (Route as unknown as { component: ComponentType }).component
const draw = async () => {
  const view = render(
    <MantineProvider>
      <Suspense>
        <Index />
      </Suspense>
    </MantineProvider>
  )
  await screen.findByText('send', {}, { timeout: 10_000 })
  return view
}
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element))
const created = () =>
  mocks.createSession.mock.calls[0][0] as {
    messages: Message[]
    settings: { story?: unknown }
    copilotId?: string
  }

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
  mocks.search = { copilotId: 'mira' }
  mocks.copilots = [mira]
})
afterEach(() => cleanup())

describe('new chat with a character', () => {
  test('shows the chosen greeting with the names and sends it', async () => {
    await draw()
    expect(screen.getByTestId(TestId.story.greeting).textContent).toBe('Hello User, I am Mira.')
    fireEvent.change(screen.getByTestId(TestId.story.userName), { target: { value: 'Sam' } })
    await click(screen.getByTestId(TestId.story.greetingNext))
    expect(screen.getByText('2 of 2')).toBeTruthy()
    expect(screen.getByTestId(TestId.story.greeting).textContent).toBe('Evening, Sam.')
    await click(screen.getByText('send'))

    expect(created().messages.map((m) => [m.role, getMessageText(m)])).toEqual([
      ['system', 'You are Mira. The guest is Sam.'],
      ['assistant', 'Evening, Sam.'],
    ])
    expect(created().settings.story).toMatchObject({
      characterName: 'Mira',
      userName: 'Sam',
      lorebook: mira.character?.lorebook,
    })
    expect(JSON.stringify(mocks.track.mock.calls)).not.toContain('Sam')
  })

  test('drops the story once the copilot is removed', async () => {
    const { container } = await draw()
    mocks.search = {}
    const remove = container.querySelector('.tabler-icon-x')?.closest('button') as HTMLElement
    await click(remove)
    expect(screen.queryByTestId(TestId.story.userName)).toBeNull()
    await click(screen.getByText('send'))
    expect(created().settings.story).toBeUndefined()
    expect(created().messages.map((m) => getMessageText(m))).toEqual(['Be helpful.'])
  })
})
