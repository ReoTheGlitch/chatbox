/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from './ErrorBoundary'

const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/utils/sentry', () => ({ reportError }))
vi.mock('@/navigation', () => ({ getRouter: () => ({ navigate: vi.fn() }) }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ErrorBoundary', () => {
  it('shows the error page, logs the error and renders again on retry', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let broken = true
    const Child = () => {
      if (broken) throw new Error('boom')
      return <p>content</p>
    }

    render(
      <ErrorBoundary name="chat">
        <Child />
      </ErrorBoundary>
    )

    expect(screen.getByText('Something went wrong!')).toBeTruthy()
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      domain: 'ui',
      operation: 'chat',
      priority: 'critical',
    })

    broken = false
    fireEvent.click(screen.getByText('Try Again'))
    expect(screen.getByText('content')).toBeTruthy()
  })
})
