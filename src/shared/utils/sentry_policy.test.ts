import { describe, expect, it } from 'vitest'
import { createLoggingSentryAdapter } from './sentry_adapter'
import { formatErrorForLog, normalizeErrorForSentry } from './sentry_policy'

describe('local error log', () => {
  it('keeps real errors and reduces other thrown values to safe fields', () => {
    const error = new Error('boom')
    expect(normalizeErrorForSentry(error)).toBe(error)
    expect(normalizeErrorForSentry({ status: 500, body: 'private' }).message).toBe(
      'Non-Error exception (object; status=500)'
    )
  })

  it('keeps scope context to its own withScope block', () => {
    const lines: string[] = []
    const adapter = createLoggingSentryAdapter((line) => lines.push(line))

    adapter.withScope((scope) => {
      scope.setTag('component', 'knowledge-base')
      scope.setExtra('fileSize', 7)
      adapter.captureException(new Error('private'))
    })
    adapter.captureException(new Error('private'))

    expect(lines[0]).toContain('component=knowledge-base')
    expect(lines[0]).toContain('fileSize=7')
    expect(lines[1]).not.toContain('component')
    expect(lines.join()).not.toContain('private')
  })

  it('never throws', () => {
    const hostile = new Error('x')
    Object.defineProperty(hostile, 'stack', {
      get: () => {
        throw new Error('no')
      },
    })
    expect(formatErrorForLog(hostile)).toContain('details unavailable')
  })
})
