import { OpenEditorRegistry } from '@chatbox/core/application/sync'
import type { CopilotSyncApply } from '@chatbox/core/ports'
import { CHARACTER_COMPARED_FIELDS } from '@chatbox/core/sync/character-content'
import type { CopilotDetail } from '@shared/types'
import { describe, expect, it, vi } from 'vitest'
import { StorageKey } from '@/storage/storage-key'
import {
  listRecoveries,
  readRecovery,
  recoveryBlobKey,
  removeRecovery,
  resetCopilotSyncForImport,
  sameDefinition,
  setDeletedMark,
} from './copilot-sync-state'
import { copilotEditorId, createCopilotSyncStore } from './copilot-sync-store'

const LIST: string = 'myCopilots'
const BLOB = 'blob'
const RESET = { format: 1, reset: true } as const
const version = (head: string) => ({ format: 1 as const, heads: [head], history: [], hash: `hash-${head}`, merged: [] })
const character = (id: string, patch: Partial<CopilotDetail> = {}): CopilotDetail => ({
  id,
  name: `Invented ${id}`,
  prompt: `Prompt of ${id}`,
  ...patch,
})

function setup(list?: unknown) {
  const values = new Map<string, unknown>()
  if (list !== undefined) values.set(LIST, structuredClone(list))
  const writes: string[] = []
  const failing = new Set<string>()
  const put = (key: string, value: unknown) => {
    if (failing.has(key)) return Promise.reject(new Error('disk full'))
    writes.push(key)
    values.set(key, structuredClone(value))
    return Promise.resolve()
  }
  const storage = {
    getItemRaw: <T>(key: string) => Promise.resolve((structuredClone(values.get(key)) ?? null) as T | null),
    setItemNow: put,
    getBlob: (key: string) => Promise.resolve((values.get(key) ?? null) as string | null),
    // Every content counts as one kind of write.
    setBlob: (key: string, value: string) => {
      if (failing.has(BLOB)) return Promise.reject(new Error('disk full'))
      writes.push(BLOB)
      values.set(key, value)
      return Promise.resolve()
    },
    delBlob: (key: string) => Promise.resolve(void values.delete(key)),
  }
  const editors = new OpenEditorRegistry()
  const shown: CopilotDetail[][] = []
  let queue: Promise<unknown> = Promise.resolve()
  let ids = 0
  const store = createCopilotSyncStore({
    list: {
      withLock: (work) => {
        const next = queue.then(work)
        queue = next.catch(() => undefined)
        return next
      },
      read: () => storage.getItemRaw(LIST),
      write: async (copilots) => {
        await put(LIST, copilots)
        shown.push(copilots)
      },
    },
    storage,
    editors,
    newId: () => `saved-${++ids}`,
  })
  const apply = async (id: string, request: Partial<CopilotSyncApply>) => {
    const result = await store.run(id, (transaction) =>
      transaction.apply({ change: { kind: 'keep' }, record: version('a'), saveRecovery: null, ...request })
    )
    expect(result.status).toBe('done')
  }
  const read = async (id: string) => {
    const result = await store.run(id, (transaction) => transaction.read())
    if (result.status === 'busy') throw new Error('busy')
    return result.value
  }
  return {
    values,
    writes,
    failing,
    storage,
    editors,
    shown,
    store,
    apply,
    read,
    list: () => values.get(LIST) as CopilotDetail[],
    /** Oldest first, with their content. */
    saved: async () => {
      const entries = (await listRecoveries(storage)).reverse()
      return Promise.all(
        entries.map(async (entry) => {
          const saved = await readRecovery(storage, entry.id)
          if (!saved) throw new Error('listed but not there')
          return saved
        })
      )
    },
  }
}

const saveBefore = { reason: 'take' as const, savedAt: 5 }

describe('reading characters', () => {
  it('tells present, deleted and missing apart, and lists characters and records', async () => {
    const h = setup([character('a', { starred: true }), character('b')])
    await h.apply('a', { record: version('a') })
    await h.apply('gone', { record: version('g'), change: { kind: 'delete' } })
    await h.apply('lost', { record: version('l') })
    const list = await h.store.list()
    expect(Object.fromEntries(list.map((item) => [item.copilotId, item.state]))).toEqual({
      a: 'present',
      b: 'present',
      gone: 'deleted',
      lost: 'missing',
    })
    expect(list.find((item) => item.copilotId === 'b')?.record).toBeNull()
    expect((await h.read('a')).copilot).toMatchObject({ starred: true })
  })

  it('resets a damaged record of a character that is here, and leaves the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = setup([character('a'), character('b')])
    h.values.set(StorageKey.CopilotSync, {
      format: 1,
      records: [
        ['a', { format: 9 }],
        ['b', version('b')],
        ['absent', { format: 9 }],
      ],
      deleted: ['gone'],
    })
    expect((await h.read('a')).record).toEqual(RESET)
    expect((await h.read('b')).record).toEqual(version('b'))
    expect((await h.read('absent')).record).toBe('corrupt')
    expect((h.values.get(StorageKey.CopilotSync) as { deleted: string[] }).deleted).toEqual(['gone'])
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Invented')
    warn.mockRestore()
  })

  it.each([
    ['a string', 'broken'],
    ['another shape', { format: 2 }],
    ['broken pairs', { format: 1, records: [null], deleted: [] }],
  ])('starts over when the records are %s', async (_name, damaged) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = setup([character('a'), character('b')])
    h.values.set(StorageKey.CopilotSync, damaged)
    expect((await h.store.list()).map((item) => [item.copilotId, item.state, item.record])).toEqual([
      ['a', 'present', RESET],
      ['b', 'present', RESET],
    ])
    expect(h.values.get(StorageKey.CopilotSync)).toMatchObject({ deleted: [] })
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('rejects when the records cannot be read from storage, and writes nothing', async () => {
    const h = setup([character('a')])
    const get = h.storage.getItemRaw
    h.storage.getItemRaw = <T>(key: string) =>
      key === StorageKey.CopilotSync ? Promise.reject<T | null>(new Error('I/O')) : get<T>(key)
    await expect(h.store.list()).rejects.toThrow('I/O')
    expect(h.writes).toEqual([])
  })

  it.each([
    ['not an array', { a: 1 }],
    ['a string', 'broken'],
    ['one unreadable entry', [character('a'), { id: 'b', name: 7 }]],
    ['one entry that is nothing', [character('a'), null]],
    ['the same id twice', [character('a'), character('a')]],
  ])('refuses a list that is %s, so that nothing counts as gone', async (_name, list) => {
    const h = setup(list)
    await expect(h.store.list()).rejects.toThrow('cannot be read')
    await expect(h.store.run('a', (transaction) => transaction.read())).rejects.toThrow('cannot be read')
    await expect(h.apply('b', { change: { kind: 'replace', copilot: character('b') } })).rejects.toThrow()
    expect(h.list()).toEqual(list)
    expect(h.writes).toEqual([])
  })

  it('takes an empty field stored as null for an absent one', async () => {
    const h = setup([{ ...character('a'), avatar: null }])
    expect((await h.read('a')).copilot).toEqual(character('a'))
  })

  it('takes no stored list for an empty one', async () => {
    expect(await setup().store.list()).toEqual([])
  })
})

describe('writing', () => {
  it('writes the earlier version, then the list, then the record', async () => {
    const h = setup([character('a'), character('b')])
    const next = character('b', { prompt: 'New', starred: true })
    await h.apply('b', { change: { kind: 'replace', copilot: next }, saveRecovery: saveBefore })
    expect(h.writes).toEqual([BLOB, StorageKey.CopilotSyncRecovery, LIST, StorageKey.CopilotSync])
    expect(h.list()).toEqual([character('a'), next])
    expect(h.shown).toEqual([h.list()])
    expect(await h.saved()).toEqual([
      {
        id: 'saved-1',
        copilotId: 'b',
        name: 'Invented b',
        reason: 'take',
        savedAt: 5,
        copilot: character('b'),
      },
    ])
  })

  it('puts a new character first, and removes a deleted one with a mark', async () => {
    const h = setup([character('a')])
    await h.apply('n', { change: { kind: 'replace', copilot: character('n') } })
    expect(h.list().map((item) => item.id)).toEqual(['n', 'a'])
    await h.apply('a', { change: { kind: 'delete' }, record: version('d') })
    expect(h.list().map((item) => item.id)).toEqual(['n'])
    expect(await h.read('a')).toMatchObject({ state: 'deleted', record: version('d') })
    // Taken back: the mark goes.
    await h.apply('a', { change: { kind: 'replace', copilot: character('a') } })
    await h.apply('a', { record: version('e') })
    expect((h.values.get(StorageKey.CopilotSync) as { deleted: string[] }).deleted).toEqual([])
  })

  it('refuses a character under another id', async () => {
    const h = setup([character('a')])
    await expect(h.apply('a', { change: { kind: 'replace', copilot: character('b') } })).rejects.toThrow()
    expect(h.writes).toEqual([])
  })

  it.each([
    [BLOB, []],
    [StorageKey.CopilotSyncRecovery as string, [BLOB]],
    [LIST, [BLOB, StorageKey.CopilotSyncRecovery]],
    [StorageKey.CopilotSync, [BLOB, StorageKey.CopilotSyncRecovery, LIST]],
  ])('writes nothing after %s fails', async (key, written) => {
    const h = setup([character('a')])
    h.failing.add(key)
    const next = character('a', { prompt: 'New' })
    await expect(
      h.apply('a', { change: { kind: 'replace', copilot: next }, saveRecovery: saveBefore })
    ).rejects.toThrow('disk full')
    expect(h.writes).toEqual(written)
    expect(h.shown).toHaveLength(written.includes(LIST) ? 1 : 0)
    expect(h.editors.changedBySync(copilotEditorId('a'), h.editors.syncVersion(copilotEditorId('a')))).toBe(false)
    // Tried again, it finishes, and the old content is kept once.
    h.failing.clear()
    const current = (await h.read('a')).copilot
    await h.apply('a', {
      change: { kind: 'replace', copilot: next },
      saveRecovery: current?.prompt === next.prompt ? null : saveBefore,
    })
    expect(h.list()).toEqual([next])
    expect((await h.saved()).map((item) => item.copilot.prompt)).toEqual(['Prompt of a'])
  })

  it('brings a character back, rather than losing it, if the app dies before the record of a deletion', async () => {
    const h = setup([character('a')])
    await h.apply('a', {})
    h.failing.add(StorageKey.CopilotSync)
    await expect(h.apply('a', { change: { kind: 'delete' }, saveRecovery: saveBefore })).rejects.toThrow()
    expect((await h.read('a')).state).toBe('missing')
    expect(await h.saved()).toHaveLength(1)
  })

  it('sets a damaged list of earlier versions aside instead of writing over it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = setup([character('a')])
    h.values.set(StorageKey.CopilotSyncRecovery, 'broken')
    await expect(h.saved()).rejects.toThrow('cannot be read')
    await h.apply('a', { change: { kind: 'delete' }, saveRecovery: saveBefore })
    expect(h.values.get(StorageKey.CopilotSyncRecoveryDamaged)).toEqual(['broken'])
    expect(await h.saved()).toHaveLength(1)
    warn.mockRestore()
  })

  it('keeps every earlier version until the user deletes it', async () => {
    const h = setup([character('a')])
    for (let index = 0; index < 30; index++) {
      const copilot = character('a', { prompt: `v${index}` })
      await h.apply('a', { change: { kind: 'replace', copilot }, saveRecovery: saveBefore })
    }
    const saved = await h.saved()
    expect(saved).toHaveLength(30)
    await removeRecovery(h.storage, 'saved-1')
    expect(await h.saved()).toHaveLength(29)
    expect(h.values.has(recoveryBlobKey('saved-1'))).toBe(false)
  })

  it('keeps the content apart from the list, with the picture keys in the list', async () => {
    const h = setup([character('a', { avatar: { type: 'storage-key', storageKey: 'picture:x' } })])
    await h.apply('a', { change: { kind: 'delete' }, saveRecovery: saveBefore })
    const [entry] = h.values.get(StorageKey.CopilotSyncRecovery) as Record<string, unknown>[]
    expect(entry).toMatchObject({ pictureKeys: ['picture:x'] })
    expect(JSON.stringify(entry)).not.toContain('Prompt of a')
    expect(h.values.get(recoveryBlobKey('saved-1'))).toContain('Prompt of a')
  })

  it.each([
    ['gone', undefined],
    ['damaged', '{"id":'],
  ])('lists a version whose content is %s, and says so when it is read', async (_name, content) => {
    const h = setup([character('a')])
    await h.apply('a', { change: { kind: 'delete' }, saveRecovery: saveBefore })
    h.values.set(recoveryBlobKey('saved-1'), content)
    expect(await listRecoveries(h.storage)).toHaveLength(1)
    await expect(readRecovery(h.storage, 'saved-1')).rejects.toThrow('missing or damaged')
    expect(await readRecovery(h.storage, 'unknown')).toBeNull()
  })
})

describe('editors', () => {
  it('leaves a character alone while it is edited, and outdates an editor that saw the old content', async () => {
    const h = setup([character('a')])
    const id = copilotEditorId('a')
    const release = h.editors.register(id)
    expect(await h.store.run('a', () => Promise.resolve('ran'))).toEqual({ status: 'busy', reason: 'editing' })
    release()
    const taken = h.editors.syncVersion(id)
    await h.apply('a', {})
    expect(h.editors.changedBySync(id, taken)).toBe(false)
    await h.apply('a', { change: { kind: 'replace', copilot: character('a', { prompt: 'New' }) } })
    expect(h.editors.changedBySync(id, taken)).toBe(true)
  })
})

describe('what counts as a change', () => {
  it('follows the fields the engine compares', () => {
    const base = character('a')
    for (const field of CHARACTER_COMPARED_FIELDS) {
      expect(sameDefinition(base, { ...base, [field]: 'other' })).toBe(false)
    }
    expect(sameDefinition(base, { ...base, starred: true, usedCount: 2, createdAt: 1, updatedAt: 1 })).toBe(true)
  })
})

describe('before a backup import', () => {
  const run = (h: ReturnType<typeof setup>, imported: unknown) => {
    let ids = 0
    return resetCopilotSyncForImport(h.storage, {
      current: h.list(),
      imported,
      now: 9,
      newId: () => `import-${++ids}`,
    })
  }

  it('forgets every version and keeps what the import changes', async () => {
    const h = setup([character('same'), character('changed'), character('removed'), character('new-here')])
    for (const id of ['same', 'changed', 'removed']) await h.apply(id, { record: version(id) })
    await h.apply('deleted', { change: { kind: 'delete' }, record: version('x') })
    await run(h, [character('same', { starred: true }), character('changed', { prompt: 'Old' }), character('deleted')])
    expect((await h.saved()).map((item) => [item.copilotId, item.reason])).toEqual([
      ['changed', 'import-reset'],
      ['removed', 'import-reset'],
    ])
    const state = h.values.get(StorageKey.CopilotSync) as { records: [string, unknown][]; deleted: string[] }
    expect(state.records.map(([, record]) => record)).toEqual([RESET, RESET, RESET, RESET])
    // The imported one that had been deleted here is no longer marked.
    expect(state.deleted).toEqual([])
    expect(h.writes.at(-1)).toBe(StorageKey.CopilotSync)
  })

  it('resets every imported character, also one without a record', async () => {
    const h = setup([])
    await run(h, [character('a'), character('b')])
    expect((h.values.get(StorageKey.CopilotSync) as { records: unknown }).records).toEqual([
      ['a', RESET],
      ['b', RESET],
    ])
    expect(await h.saved()).toEqual([])
  })

  it('writes nothing if there are no records and the import has no characters', async () => {
    const h = setup([character('a')])
    await run(h, [])
    expect(h.writes).toEqual([])
  })

  it('keeps marks of characters the import does not bring', async () => {
    const h = setup([])
    await setDeletedMark(h.storage, 'other', true)
    await run(h, [character('a')])
    expect((h.values.get(StorageKey.CopilotSync) as { deleted: string[] }).deleted).toEqual(['other'])
  })

  it('keeps a damaged list of earlier versions and adds to a new one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = setup([character('a')])
    await h.apply('a', {})
    h.values.set(StorageKey.CopilotSyncRecovery, { old: true })
    await run(h, [])
    expect(h.values.get(StorageKey.CopilotSyncRecoveryDamaged)).toEqual([{ old: true }])
    expect((await h.saved()).map((item) => item.reason)).toEqual(['import-reset'])
    warn.mockRestore()
  })

  it('works on a damaged list and damaged records', async () => {
    const h = setup()
    h.values.set(StorageKey.CopilotSync, 'broken')
    h.values.set(LIST, 'broken')
    await run(h, [character('a')])
    h.values.set(LIST, [character('a')])
    // The records are usable again.
    expect(await h.store.list()).toMatchObject([{ copilotId: 'a', record: RESET }])
  })

  it('stops the import if the versions cannot be forgotten', async () => {
    const h = setup([character('a')])
    await h.apply('a', {})
    h.failing.add(StorageKey.CopilotSync)
    await expect(run(h, [character('a', { prompt: 'Old' })])).rejects.toThrow('disk full')
  })
})
