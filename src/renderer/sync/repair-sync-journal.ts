import platform from '@/platform'

/** Finishes sync writes a crash left half done. With an empty journal it only reads the journal. */
export async function repairSyncJournalAtStartup(): Promise<void> {
  try {
    const store = platform.getSessionSyncStore()
    if (!(await store.listJournal()).length) return
    const { createSyncChatAccess } = await import('./sync-chat-access')
    await createSyncChatAccess(store).repairJournal()
  } catch (error) {
    console.error('Failed to repair unfinished sync writes', error)
  }
}
