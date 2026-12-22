import { SyncChatApplier } from '@chatbox/core/application/sync'
import { hasPendingSessionGeneration } from '@chatbox/core/generation'
import type { SessionSyncStorePort } from '@chatbox/core/ports'
import { rendererApplication, sessionRepository } from '@/app/renderer-application'
import { getLogger } from '@/lib/utils'
import { isCompactionInProgress } from '@/packages/context-management/compaction-progress'
import platform from '@/platform'
import { hasQueuedWork } from '@/stores/session/message-queue'
import { openEditors } from './open-editors'

/** The running app's side of sync writes. Nothing creates one until sync is used or a journal is left. */
export function createSyncChatAccess(store: SessionSyncStorePort): SyncChatApplier {
  return new SyncChatApplier({
    sessions: rendererApplication.sessions,
    store,
    readRows: async (sessionId) => {
      const rows = platform.getSessionRowStore()
      await rows.initialize()
      return rows.readSnapshot(sessionId)
    },
    readRevision: async (sessionId) => {
      const rows = platform.getSessionRowStore()
      await rows.initialize()
      return rows.getRevision(sessionId)
    },
    discardSessionRecord: (sessionId) => sessionRepository.discardSessionRecord(sessionId),
    isGenerating: (sessionId) => {
      const runtime = rendererApplication.generationRuntime
      return (
        runtime.getActiveMessageIds(sessionId).size > 0 ||
        runtime.waitForGenerationPreparationLeases(sessionId) !== undefined ||
        hasPendingSessionGeneration(sessionId) ||
        isCompactionInProgress(sessionId)
      )
    },
    isSubmitting: hasPendingSessionGeneration,
    hasQueuedWork,
    editors: openEditors,
    logger: getLogger('session-sync'),
  })
}
