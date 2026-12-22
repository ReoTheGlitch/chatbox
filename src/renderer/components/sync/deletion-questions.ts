/** Opens the deletion dialog wherever the user is when a sync holds deletions back. */
import NiceModal from '@ebay/nice-modal-react'
import type { LanSyncStore } from '@/sync/lan-sync-store'
import { DeletionDialog } from './DeletionDialog'

export function showDeletionQuestions(store: LanSyncStore): () => void {
  return store.subscribe((state, previous) => {
    if (state.client.asking && !previous.client.asking) {
      NiceModal.show(DeletionDialog).catch(() => {})
    }
  })
}
