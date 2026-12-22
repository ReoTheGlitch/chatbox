import { reportError } from '@/utils/sentry'

// Browser noise that is not a failure.
const IGNORED = /^script error\.?$|resizeobserver loop/i

/** Writes errors nobody caught to the local app log. */
export function initGlobalErrorLog(target: Pick<Window, 'addEventListener'> = window): void {
  const log = (error: unknown, operation: string) =>
    reportError(error, { domain: 'application', operation, handled: false, priority: 'critical' })

  target.addEventListener('error', (event) => {
    if (!IGNORED.test(event.message)) log(event.error, 'uncaught_error')
  })
  target.addEventListener('unhandledrejection', (event) => {
    if ((event.reason as Error | undefined)?.name !== 'AbortError') log(event.reason, 'unhandled_rejection')
  })
}
