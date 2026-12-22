/** The LAN sync engine: no network, storage or UI of its own. */

export { CHARACTER_FINGERPRINT_VERSION, fingerprintCharacter } from '../character-content'
export { commonLayoutSchema } from '../folder-layout'
export { blobKind, parseSyncBlobKey, type SyncBlobKind, type SyncBlobPort, syncBlobKey } from './blobs'
export { characterForRestore } from './character'
export type { SyncDeviceOptions } from './chat'
export * from './chat-access'
export * from './client'
export type { SyncFolderCounts } from './folders'
export * from './host'
export {
  DEFAULT_SYNC_LIMITS,
  SYNC_PROTOCOL,
  type SyncChatPayload,
  type SyncHead,
  type SyncKind,
  type SyncLimits,
  type SyncMessage,
  type SyncRequest,
  type SyncResponse,
  type SyncSkip,
  type SyncSkipReason,
} from './protocol'
export * from './recovery'
