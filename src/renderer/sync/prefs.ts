/**
 * Sync settings of this device only. They are kept in localStorage, which is neither synced nor part of
 * a backup. They hold ids, a switch and titles of chats deleted here (to name them in the question about
 * many deletions). A character is listed as `copilot:<id>`, a chat by its bare id.
 */
const KEY = 'chatbox-lan-sync'
const MAX_DELETED_NAMES = 500

export interface LanSyncPrefs {
  auto: boolean
  revoked: boolean
  /** Deletions the user chose to keep. */
  kept: { here: string[]; there: string[] }
  deletedNames: [chatId: string, name: string][]
}

export interface LanSyncPrefsStore {
  read(): LanSyncPrefs
  write(patch: Partial<LanSyncPrefs>): void
  rememberDeletedName(chatId: string, name: string): void
}

const defaults = (): LanSyncPrefs => ({ auto: true, revoked: false, kept: { here: [], there: [] }, deletedNames: [] })

export function createLanSyncPrefs(storage: Pick<Storage, 'getItem' | 'setItem'> | null): LanSyncPrefsStore {
  let memory = defaults()
  try {
    const stored: unknown = JSON.parse(storage?.getItem(KEY) ?? 'null')
    if (stored && typeof stored === 'object') memory = { ...memory, ...(stored as Partial<LanSyncPrefs>) }
  } catch {
    // Unreadable settings fall back to the defaults.
  }
  const write = (patch: Partial<LanSyncPrefs>) => {
    memory = { ...memory, ...patch }
    try {
      storage?.setItem(KEY, JSON.stringify(memory))
    } catch {
      // Storage full: the settings then last only until the app closes.
    }
  }
  return {
    read: () => memory,
    write,
    rememberDeletedName(chatId, name) {
      const others = memory.deletedNames.filter(([id]) => id !== chatId)
      write({ deletedNames: [...others, [chatId, name] as [string, string]].slice(-MAX_DELETED_NAMES) })
    },
  }
}
