/** A backup import replaces the character list only through the step that resets the sync versions. */
import { beforeEach, expect, it, vi } from 'vitest'
import { rendererBackupService } from './renderer-backup'

const mocks = vi.hoisted(() => ({
  write: vi.fn(),
  replace: vi.fn(async (_value: unknown, write: () => Promise<void>) => write()),
  notify: vi.fn(),
  imported: null as null | { set(key: string, value: unknown): Promise<void> },
}))

vi.mock('@chatbox/core/application/session', () => ({ SessionRowMigration: class {}, SessionRowWriteQueue: class {} }))
vi.mock('@chatbox/core/backup-export', () => ({ exportBackupStream: vi.fn() }))
vi.mock('@chatbox/core/backup-host', () => ({
  cleanupBackupImport: vi.fn(),
  commitBackupSettings: vi.fn(),
  createBackupExportSource: vi.fn(),
  createBackupImportTarget: (options: { storage: NonNullable<typeof mocks.imported> }) => {
    mocks.imported = options.storage
    return {}
  },
}))
vi.mock('@chatbox/core/backup-import', () => ({
  importBackup: async () => {
    await mocks.imported?.set('myCopilots', [])
    await mocks.imported?.set('session-folders', [])
    return {}
  },
}))
vi.mock('@chatbox/core/importers/deepseek', () => ({ importDeepSeekArchive: vi.fn() }))
vi.mock('@chatbox/core/importers/chat-attachment', () => ({}))
vi.mock('@/adapters/backup-resources', () => ({ createRendererBackupResources: () => ({}) }))
vi.mock('@/adapters/CurrentSessionRecordStore', () => ({ CurrentSessionRecordStore: class {} }))
vi.mock('@/platform', () => ({
  default: {
    type: 'web',
    getSessionRowStore: () => ({}),
    getSessionMetaStorage: () => ({}),
    setStoreValue: mocks.write,
  },
}))
vi.mock('@/storage/BackupWorkspace', () => ({ IndexedDBBackupWorkspace: class {} }))
vi.mock('@/stores/memoryRuntime', () => ({
  notifyCharacterChange: mocks.notify,
  reloadCopilotDefinitions: vi.fn(),
  rendererMemoryService: { reload: vi.fn() },
  replaceMyCopilotsForImport: mocks.replace,
}))
vi.mock('./renderer-application', () => ({
  rendererApplication: {
    settings: { getSettings: () => ({}), reloadFromStorage: vi.fn() },
    sessions: { reloadFromStorage: vi.fn() },
    queryClient: { resetQueries: () => Promise.resolve() },
  },
}))

beforeEach(() => vi.clearAllMocks())

it('resets character sync around the write of the list, and reports the change afterwards', async () => {
  await rendererBackupService.import({} as never)
  expect(mocks.replace).toHaveBeenCalledTimes(1)
  expect(mocks.write.mock.calls.map(([key]) => key)).toEqual(['myCopilots', 'session-folders'])
  expect(mocks.notify).toHaveBeenCalledTimes(1)
})
