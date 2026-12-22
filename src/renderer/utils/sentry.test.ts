import { beforeEach, describe, expect, test, vi } from 'vitest'
import { reportError } from './sentry'

const logError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/utils', () => ({ getLogger: () => ({ error: logError }) }))

const logged = () => logError.mock.calls.map((call) => call.join(' ')).join('\n')

describe('reportError', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('logs the error type, classification, numbers and code locations', () => {
    const error = new TypeError('boom')
    error.stack = 'TypeError: boom\n    at send (file:///home/someone/app/session.js:12:3)'

    reportError(error, {
      domain: 'session',
      extras: { retryCount: 2 },
      handled: false,
      operation: 'generation',
      priority: 'high',
      tags: { provider: 'openai' },
    })

    expect(logged()).toContain('TypeError')
    expect(logged()).toContain('error_domain=session')
    expect(logged()).toContain('error_operation=generation')
    expect(logged()).toContain('error_priority=high')
    expect(logged()).toContain('error_handled=false')
    expect(logged()).toContain('provider=openai')
    expect(logged()).toContain('retryCount=2')
    expect(logged()).toContain('at session.js:12:3')
    expect(logged()).not.toContain('someone')
  })

  test('keeps message text, file names, prompts and keys out of the log', () => {
    const error = new Error('the user wrote a private note with sk-private-secret')

    reportError(error, {
      domain: 'session',
      operation: 'send_message',
      extras: { filename: 'private-diary.txt', prompt: 'private prompt', apiKey: 'sk-private-secret' },
      tags: { token: 'sk-private-secret' },
    })

    expect(logged()).toContain('error_operation=send_message')
    expect(logged()).not.toMatch(/private|secret/)
  })

  test('does not log fields from provider error objects', () => {
    reportError(
      { type: 'server_error', code: 'server_shutdown', message: 'private response', apiKey: 'sk-private-secret' },
      { domain: 'ai-generation', operation: 'send_message' }
    )

    expect(logged()).toContain('Non-Error exception (object; type=server_error; code=server_shutdown)')
    expect(logged()).not.toMatch(/private|secret|\[object Object\]/)
  })
})
