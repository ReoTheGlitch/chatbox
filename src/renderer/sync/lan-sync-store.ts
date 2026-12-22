/** The current state of LAN sync in this window, for the screens. The controllers are the only writers. */
import type { SyncProgress, SyncSkipReason } from '@chatbox/core/sync/engine'
import type { LanSyncHostState } from '@shared/lan-sync/types'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'

export type SyncProblem =
  | 'unreachable'
  | 'wrong-certificate'
  | 'timeout'
  | 'unpaired'
  | 'not-paired'
  | 'too-large'
  | 'unavailable'
  | 'incompatible'
  | 'too-many-chats'
  | 'host'
  | 'local'
  | 'invalid-response'
  | 'failed'

export type PairProblem =
  | 'BAD_TEXT'
  | 'BAD_CODE'
  | 'EXPIRED'
  | 'UNREACHABLE'
  | 'WRONG_CERTIFICATE'
  | 'CAMERA_DENIED'
  | 'FAILED'

export interface SkippedChat {
  chatId: string
  name: string | null
  side: 'phone' | 'pc'
  reason: SyncSkipReason
}

export interface SyncCounts {
  received: number
  sent: number
  copies: number
  deletedHere: number
  deletedThere: number
  skipped: SkippedChat[]
}

/** The counts of the chats, and apart from them those of the characters, whose ids are in `chatId`. */
export interface SyncSummary extends SyncCounts {
  /** When the run ended. */
  at: number
  characters: SyncCounts
  folders?: { changed: number; moved: number }
}

export interface HeldChat {
  kind: 'chat' | 'character'
  chatId: string
  /** Null if the title is not known any more. */
  name: string | null
}

/** Deletions held back because there are many: `here` would delete on this phone, `there` on the PC. */
export interface HeldDeletions {
  here: HeldChat[]
  there: HeldChat[]
}

export interface LanSyncClientState {
  paired: boolean
  hostName?: string
  lastAddress?: string
  autoSync: boolean
  /** The PC removed this phone. */
  revoked: boolean
  running: boolean
  /** Files transferred by the run under way. */
  progress: SyncProgress | null
  pairing: boolean
  pairProblem: PairProblem | null
  problem: SyncProblem | null
  lastSync: SyncSummary | null
  held: HeldDeletions | null
  /** The deletion dialog should be open. */
  asking: boolean
}

export interface LanSyncUiState {
  /** Null until started, and where there is no LAN sync (web, iOS). */
  role: 'host' | 'client' | null
  host: LanSyncHostState | null
  client: LanSyncClientState
}

export const initialClientState: LanSyncClientState = {
  paired: false,
  autoSync: true,
  revoked: false,
  running: false,
  progress: null,
  pairing: false,
  pairProblem: null,
  problem: null,
  lastSync: null,
  held: null,
  asking: false,
}

export function createLanSyncStore() {
  return createStore<LanSyncUiState>(() => ({ role: null, host: null, client: initialClientState }))
}

export type LanSyncStore = ReturnType<typeof createLanSyncStore>

export const lanSyncStore = createLanSyncStore()

export function useLanSyncStore<T>(selector: (state: LanSyncUiState) => T): T {
  return useStore(lanSyncStore, selector)
}
