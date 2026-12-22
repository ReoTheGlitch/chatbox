import { useEffect, useSyncExternalStore } from 'react'
import { getLogger } from '@/lib/utils'
import { sessionStartupRecovery } from './coordinator'

const log = getLogger('session-startup')

export function useSessionStartupLoadTarget(sessionId: string | null): string | null {
  useSyncExternalStore(
    sessionStartupRecovery.subscribe,
    sessionStartupRecovery.getSnapshot,
    sessionStartupRecovery.getSnapshot
  )
  useEffect(
    () => () => {
      if (sessionId) sessionStartupRecovery.leave(sessionId)
    },
    [sessionId]
  )
  return sessionStartupRecovery.getLoadTarget(sessionId)
}

export function useSessionStartupQueryFailure(
  sessionId: string,
  sessionLoadTarget: string | null,
  isError: boolean,
  error?: unknown
) {
  useEffect(() => {
    if (!isError || sessionLoadTarget !== sessionId) return
    sessionStartupRecovery.fail(sessionId, error)
    const diagnostic = sessionStartupRecovery.getDiagnostic(sessionId)
    if (diagnostic) {
      // The diagnostic holds only allow-listed messages and code locations.
      log.error(`${diagnostic.phase} failed: ${diagnostic.errorName}: ${diagnostic.message}\n${diagnostic.stack}`)
    }
  }, [error, isError, sessionId, sessionLoadTarget])
}

export function useSessionStartupGuard(sessionId: string, isSessionLoadSettled: boolean, disabled = false) {
  useEffect(() => {
    if (disabled) return
    sessionStartupRecovery.begin(sessionId)
    return () => sessionStartupRecovery.abandon(sessionId)
  }, [disabled, sessionId])

  useEffect(() => {
    if (!disabled && isSessionLoadSettled) sessionStartupRecovery.settle(sessionId)
  }, [disabled, isSessionLoadSettled, sessionId])
}
