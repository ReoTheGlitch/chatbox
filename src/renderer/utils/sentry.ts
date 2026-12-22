import { formatErrorForLog, type SentryErrorPriority, setErrorScopeTags } from '@shared/utils/sentry_policy'
import { getLogger } from '@/lib/utils'

const log = getLogger('error')

export interface ReportErrorContext {
  domain: string
  extras?: Record<string, unknown>
  handled?: boolean
  operation: string
  priority?: SentryErrorPriority
  tags?: Record<string, string | number | boolean>
}

/** Writes an unexpected renderer failure to the local app log. Nothing leaves the device. */
export function reportError(error: unknown, context: ReportErrorContext): void {
  const tags: Record<string, unknown> = {}
  setErrorScopeTags({ setTag: (key, value) => (tags[key] = value) }, context)
  log.error(formatErrorForLog(error, { ...tags, ...context.tags }, context.extras))
}
