import type { Session } from '../types/session'
import { type ContentHashResolver, fingerprintSessionContent } from './content-fingerprint'

/**
 * True when a chat is still exactly the starter chat the app created. `starters`
 * is the app's list, in every language: one id may appear more than once.
 * Anything that cannot be compared counts as touched.
 */
export function isUntouchedStarterChat(
  session: Session,
  starters: readonly Session[],
  resolve: ContentHashResolver = () => undefined
): boolean {
  return starters.some((starter) => {
    if (starter.id !== session.id) return false
    const expected = fingerprintSessionContent(starter, resolve)
    const actual = fingerprintSessionContent(withoutFilledModel(session, starter), resolve)
    return expected.ok && actual.ok && expected.fingerprint === actual.fingerprint
  })
}

/** Opening a starter chat that names no model makes the app write the licence default into it. */
function withoutFilledModel(session: Session, starter: Session): Session {
  if (!session.settings || starter.settings?.provider || starter.settings?.modelId) return session
  const { provider: _provider, modelId: _modelId, ...settings } = session.settings
  return { ...session, settings }
}
