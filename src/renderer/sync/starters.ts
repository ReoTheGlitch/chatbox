import type { SyncDeviceOptions } from '@chatbox/core/sync/engine'
import {
  artifactSessionCN,
  artifactSessionEN,
  defaultSessionsForCN,
  defaultSessionsForEN,
  imageCreatorSessionForCN,
  imageCreatorSessionForEN,
  mermaidSessionCN,
  mermaidSessionEN,
} from '@/packages/initial_data'

/**
 * Every starter chat the app may have created, in all languages. They have the same ids on every
 * installation, so sync must recognise untouched ones. Both devices use this list.
 */
export const SYNC_STARTER_CHATS: NonNullable<SyncDeviceOptions['starters']> = [
  ...defaultSessionsForEN,
  ...defaultSessionsForCN,
  imageCreatorSessionForEN,
  imageCreatorSessionForCN,
  artifactSessionEN,
  artifactSessionCN,
  mermaidSessionEN,
  mermaidSessionCN,
]
