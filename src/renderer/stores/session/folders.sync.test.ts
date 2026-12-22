/** Deleting a project leaves a mark for folder sync, once the list is saved. */
import { expect, it, vi } from 'vitest'
import { deleteSessionFolder } from './folders'

const mocks = vi.hoisted(() => ({
  folders: [{ id: 'a', name: 'invented' }],
  steps: [] as string[],
}))

vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessions: {
      updateSessionFolders: async (update: (folders: typeof mocks.folders) => typeof mocks.folders) => {
        mocks.folders = update(mocks.folders)
        mocks.steps.push('saved')
        return mocks.folders
      },
    },
  },
}))
vi.mock('../uiStore', () => ({ uiStore: { getState: () => ({ setSessionFolderCollapsed: vi.fn() }) } }))
vi.mock('@/storage', () => ({ default: {} }))
vi.mock('@/sync/folder-sync-state', () => ({
  markFolderDeleted: async (_storage: unknown, id: string) => void mocks.steps.push(`marked ${id}`),
}))

it('marks a deleted folder after saving, and nothing for one that is not there', async () => {
  await deleteSessionFolder('a')
  await deleteSessionFolder('gone')
  expect(mocks.steps).toEqual(['saved', 'marked a', 'saved'])
})
