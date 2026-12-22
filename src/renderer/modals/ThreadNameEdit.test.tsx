// @vitest-environment jsdom

import NiceModal from '@ebay/nice-modal-react'
import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ name: 'Old topic', edit: vi.fn(() => Promise.resolve()) }))

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessionHooks: { useSessionThread: () => ({ read: { thread: { name: mocks.name } } }) },
  },
}))
vi.mock('@/stores/session/threads', () => ({ editThread: mocks.edit }))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => false }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/components/common/AdaptiveModal', () => {
  const AdaptiveModal = ({ children, opened }: { children: ReactNode; opened: boolean }) =>
    opened ? <div role="dialog">{children}</div> : null
  AdaptiveModal.Actions = ({ children }: { children: ReactNode }) => <div>{children}</div>
  AdaptiveModal.CloseButton = (props: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      Close
    </button>
  )
  return { AdaptiveModal }
})

import { openEditors } from '@/sync/open-editors'
import ThreadNameEdit from './ThreadNameEdit'

NiceModal.register('thread-name-edit-test', ThreadNameEdit)

const tree = () => (
  <MantineProvider>
    <NiceModal.Provider />
  </MantineProvider>
)

async function show() {
  const view = render(tree())
  await act(async () => {
    void NiceModal.show('thread-name-edit-test', { sessionId: 'thread-session', threadId: 't' })
  })
  return { view, input: screen.getByRole<HTMLInputElement>('textbox') }
}

beforeEach(() => {
  mocks.name = 'Old topic'
  mocks.edit.mockClear()
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ThreadNameEdit and sync', () => {
  test('is an open editor while shown', async () => {
    await show()
    expect(openEditors.isEditing('thread-session')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(openEditors.isEditing('thread-session')).toBe(false)
  })

  test('keeps the typed name and does not save it over a synced one', async () => {
    const { view, input } = await show()
    fireEvent.change(input, { target: { value: 'My topic' } })
    openEditors.beginSyncWrite('thread-session')()
    mocks.name = 'Synced topic'
    view.rerender(tree())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(input.value).toBe('My topic')
    expect(screen.getByRole('alert').textContent).toContain('changed through sync')
    expect(mocks.edit).not.toHaveBeenCalled()
  })
})
