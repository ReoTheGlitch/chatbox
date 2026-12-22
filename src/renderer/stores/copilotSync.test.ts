/** The character list as the user changes it, next to what character sync writes. */
import { OpenEditorRegistry } from '@chatbox/core/application/sync'
import type { CopilotDetail } from '@shared/types'
import { getDefaultStore } from 'jotai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCopilotSyncStore } from '@/sync/copilot-sync-store'
import { CharacterChangedBySyncError, copilotEditorId } from '@/sync/open-editors'
import {
  addMyCopilotIfMissing,
  addOrUpdateMyCopilot,
  myCopilotsAtom,
  readStoredCopilots,
  removeMyCopilot,
  replaceMyCopilotsForImport,
  setMyCopilotStarred,
  subscribeCharacterChanges,
  withCopilotDefinitionsLock,
  writeSyncedCopilots,
} from './memoryRuntime'

const mocks = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  failing: new Set<string>(),
}))

vi.mock('@/storage', () => {
  const get = (key: string) => Promise.resolve(structuredClone(mocks.values.get(key)) ?? null)
  const set = (key: string, value: unknown) => {
    if (mocks.failing.has(key)) return Promise.reject(new Error('disk full'))
    mocks.values.set(key, structuredClone(value))
    return Promise.resolve()
  }
  const blobs = {
    getBlob: (key: string) => Promise.resolve((mocks.values.get(key) ?? null) as string | null),
    setBlob: set,
    delBlob: (key: string) => Promise.resolve(void mocks.values.delete(key)),
  }
  return {
    default: {
      getItemRaw: get,
      getItem: async (key: string, initial: unknown) => (await get(key)) ?? initial,
      setItem: set,
      setItemNow: set,
      removeItem: (key: string) => Promise.resolve(void mocks.values.delete(key)),
      ...blobs,
    },
    StorageKey: { MyCopilots: 'myCopilots' },
  }
})

const character = (id: string, patch: Partial<CopilotDetail> = {}): CopilotDetail => ({
  id,
  name: `Invented ${id}`,
  prompt: 'Invented prompt',
  ...patch,
})
const version = { format: 1 as const, heads: ['h'], history: [], hash: 'x', merged: [] }
const stored = () => mocks.values.get('myCopilots') as CopilotDetail[]
const state = () => mocks.values.get('copilot-sync') as { records: [string, unknown][]; deleted: string[] } | undefined
const shown = () => getDefaultStore().get(myCopilotsAtom) as CopilotDetail[]

const editors = new OpenEditorRegistry()
const store = createCopilotSyncStore({
  list: {
    withLock: (work) => withCopilotDefinitionsLock(() => work()),
    read: readStoredCopilots,
    write: writeSyncedCopilots,
  },
  storage: {
    getItemRaw: <T>(key: string) => Promise.resolve((mocks.values.get(key) ?? null) as T | null),
    setItemNow: (key, value) => {
      mocks.values.set(key, structuredClone(value))
      return Promise.resolve()
    },
    getBlob: (key) => Promise.resolve((mocks.values.get(key) ?? null) as string | null),
    setBlob: (key, value) => Promise.resolve(void mocks.values.set(key, value)),
    delBlob: (key) => Promise.resolve(void mocks.values.delete(key)),
  },
  editors,
})

const syncReplace = (copilot: CopilotDetail) =>
  store.run(copilot.id, (transaction) =>
    transaction.apply({ change: { kind: 'replace', copilot }, record: version, saveRecovery: null })
  )

let changes: unknown[] = []
subscribeCharacterChanges((removed) => changes.push(removed ?? 'changed'))

beforeEach(async () => {
  mocks.values.clear()
  mocks.failing.clear()
  mocks.values.set('myCopilots', [character('a')])
  await getDefaultStore().set(myCopilotsAtom, [character('a')])
  changes = []
})

describe('changes by the user', () => {
  it('are reported; a star, a use count and what sync writes are not', async () => {
    await addOrUpdateMyCopilot(character('b'))
    await addOrUpdateMyCopilot(character('a', { starred: true, usedCount: 3 }))
    await syncReplace(character('a', { prompt: 'From the PC' }))
    expect(changes).toEqual(['changed'])
    await addOrUpdateMyCopilot(character('a', { prompt: 'Edited' }))
    await removeMyCopilot('a')
    expect(changes).toEqual(['changed', 'changed', { id: 'a', name: 'Invented a' }])
  })

  it('mark a removed character, and take the mark away when it is added again', async () => {
    await removeMyCopilot('a')
    expect(state()?.deleted).toEqual(['a'])
    await removeMyCopilot('never-there')
    expect(state()?.deleted).toEqual(['a'])
    await addOrUpdateMyCopilot(character('a'))
    expect(state()?.deleted).toEqual([])
  })

  it('remove a character even if the mark cannot be saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.failing.add('copilot-sync')
    await removeMyCopilot('a')
    expect(stored()).toEqual([])
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Invented')
    warn.mockRestore()
  })

  it('set no mark if the list could not be saved', async () => {
    mocks.failing.add('myCopilots')
    await expect(removeMyCopilot('a')).rejects.toThrow()
    expect(state()).toBeUndefined()
    expect(changes).toEqual([])
  })
})

describe('the user and sync at once', () => {
  it('keeps both writes, in the list on screen and in storage', async () => {
    await Promise.all([
      addOrUpdateMyCopilot(character('mine')),
      syncReplace(character('theirs')),
      addOrUpdateMyCopilot(character('a', { prompt: 'Edited' })),
    ])
    expect(
      stored()
        .map((item) => item.id)
        .sort()
    ).toEqual(['a', 'mine', 'theirs'])
    expect(shown()).toEqual(stored())
    await addOrUpdateMyCopilot(character('later'))
    expect(stored()).toHaveLength(4)
  })

  it('shows nothing that sync could not save', async () => {
    mocks.failing.add('myCopilots')
    await expect(syncReplace(character('theirs'))).rejects.toThrow('disk full')
    expect(shown()).toEqual([character('a')])
  })
})

describe('saving from the edit form', () => {
  const guardNow = (id: string) => {
    const taken = editors.syncVersion(copilotEditorId(id))
    return { changedBySync: () => editors.changedBySync(copilotEditorId(id), taken) }
  }

  it('refuses a save clicked while a sync write holds the lock', async () => {
    const guard = guardNow('a')
    // Queued before the save, so it has the lock when Save is clicked.
    const syncing = syncReplace(character('a', { prompt: 'From the PC' }))
    const saving = addOrUpdateMyCopilot(character('a', { prompt: 'Typed' }), guard)
    await expect(saving).rejects.toThrow(CharacterChangedBySyncError)
    await syncing
    expect(stored()[0].prompt).toBe('From the PC')
    expect(shown()).toEqual(stored())
    expect(changes).toEqual([])
    await addOrUpdateMyCopilot(character('a', { prompt: 'Typed again' }), guardNow('a'))
    expect(stored()[0].prompt).toBe('Typed again')
  })

  it('shows what is stored after a save that failed, and reports the change when tried again', async () => {
    mocks.failing.add('myCopilots')
    await expect(addOrUpdateMyCopilot(character('a', { prompt: 'Typed' }), guardNow('a'))).rejects.toThrow('disk full')
    expect(shown()).toEqual([character('a')])
    mocks.failing.clear()
    await addOrUpdateMyCopilot(character('a', { prompt: 'Typed' }), guardNow('a'))
    expect(changes).toEqual(['changed'])
  })
})

describe('pinning and adding from the store', () => {
  it('changes only the star of the entry as it is when the lock is free', async () => {
    await Promise.all([
      syncReplace(character('a', { prompt: 'From the PC' })),
      setMyCopilotStarred('a', true),
      setMyCopilotStarred('gone', true),
    ])
    expect(stored()).toEqual([character('a', { prompt: 'From the PC', starred: true })])
    expect(shown()).toEqual(stored())
    await setMyCopilotStarred('a', false)
    expect(stored()[0].starred).toBe(false)
    expect(changes).toEqual([])
  })

  it('does not overwrite one that sync has just added', async () => {
    await Promise.all([
      syncReplace(character('shop', { prompt: 'Edited on the PC' })),
      addMyCopilotIfMissing(character('shop', { prompt: 'Store text' })),
    ])
    expect(stored().find((item) => item.id === 'shop')?.prompt).toBe('Edited on the PC')
    expect(stored()).toHaveLength(2)
    expect(changes).toEqual([])
  })

  it('adds a missing one first, reports it and takes away its deletion mark', async () => {
    await removeMyCopilot('a')
    changes = []
    await addMyCopilotIfMissing(character('a'))
    expect(stored().map((item) => item.id)).toEqual(['a'])
    expect(state()?.deleted).toEqual([])
    expect(changes).toEqual(['changed'])
  })
})

describe('a backup import', () => {
  const imported = [character('a', { prompt: 'Old' })]
  const write = () => {
    mocks.values.set('myCopilots', imported)
    return Promise.resolve()
  }

  it('forgets versions before the list is replaced, with no sync in between', async () => {
    await syncReplace(character('a', { prompt: 'Newest' }))
    let during: unknown
    const replacing = replaceMyCopilotsForImport(imported, async () => {
      during = state()?.records
      await write()
    })
    const synced = store.list()
    await replacing
    expect(during).toEqual([['a', { format: 1, reset: true }]])
    expect((await synced)[0]).toMatchObject({ record: { reset: true }, copilot: imported[0] })
    expect(shown()).toEqual(imported)
    expect((mocks.values.get('copilot-sync-recovery') as { reason: string }[])[0].reason).toBe('import-reset')
  })

  it('leaves the versions reset if it dies before the list is written', async () => {
    await syncReplace(character('a', { prompt: 'Newest' }))
    await expect(replaceMyCopilotsForImport(imported, () => Promise.reject(new Error('killed')))).rejects.toThrow()
    expect(state()?.records).toEqual([['a', { format: 1, reset: true }]])
    expect(stored()[0].prompt).toBe('Newest')
  })
})
