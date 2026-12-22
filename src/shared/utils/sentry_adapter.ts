import { formatErrorForLog } from './sentry_policy'

/** Error reporting as shared code sees it. Implementations only write to the local app log. */
export interface SentryAdapter {
  captureException(error: unknown): void
  withScope(callback: (scope: SentryScope) => void): void
}

export interface SentryScope {
  setTag(key: string, value: string): void
  setExtra(key: string, value: unknown): void
}

export function createLoggingSentryAdapter(write: (line: string) => void): SentryAdapter {
  let tags: Record<string, unknown> = {}
  let extras: Record<string, unknown> = {}
  return {
    captureException(error) {
      write(formatErrorForLog(error, tags, extras))
    },
    withScope(callback) {
      const outer = { tags, extras }
      tags = { ...tags }
      extras = { ...extras }
      try {
        callback({
          setTag(key, value) {
            tags[key] = value
          },
          setExtra(key, value) {
            extras[key] = value
          },
        })
      } finally {
        tags = outer.tags
        extras = outer.extras
      }
    },
  }
}
