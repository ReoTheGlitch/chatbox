/** All names are invented. */
import { describe, expect, it } from 'vitest'
import {
  applyMergedFolders,
  type CommonLayout,
  type FolderLayout,
  folderLayoutSchema,
  mergeFolderLayouts,
  type SyncFolder,
} from './folder-layout'

const folder = (id: string, name = id, copilotId?: string): SyncFolder => ({
  id,
  name,
  ...(copilotId ? { copilotId } : {}),
})
const layout = (
  folders: SyncFolder[] = [],
  chats: FolderLayout['chats'] = {},
  deleted: string[] = []
): FolderLayout => ({ folders, chats, deleted })
const common = (
  folders: SyncFolder[] = [],
  chats: CommonLayout['chats'] = {},
  alone: CommonLayout['alone'] = {}
): CommonLayout => ({ folders, chats, alone })
const ids = (folders: readonly SyncFolder[]) => folders.map((entry) => entry.id)

describe('first sync', () => {
  it('brings all folders together and files a chat filed on one side on both', () => {
    const merged = mergeFolderLayouts(
      layout([folder('p')], { one: 'p', two: null, three: 'p' }),
      layout([folder('h')], { one: null, two: 'h', three: 'h' }),
      null
    )
    expect(ids(merged.pc.folders)).toEqual(['h', 'p'])
    expect(merged.phone.folders).toEqual(merged.pc.folders)
    const chats = { one: 'p', two: 'h', three: 'h' }
    expect([merged.phone.chats, merged.pc.chats, merged.common.chats]).toEqual([chats, chats, chats])
  })

  it('takes the folders of one character for one, under the PC id', () => {
    const merged = mergeFolderLayouts(
      layout([folder('p', 'Vessa', 'c')], { one: 'p', alone: 'p' }),
      layout([folder('h', 'Vessa', 'c')], { one: null }),
      null
    )
    expect(merged.pc.folders).toEqual([folder('h', 'Vessa', 'c')])
    expect(merged.phone.chats).toEqual({ one: 'h', alone: 'h' })
    expect(merged.pc.chats).toEqual({ one: 'h' })
  })
})

describe('who changed it', () => {
  const before = common([folder('a'), folder('b')], { one: 'a', two: 'a' })
  const side = (name: string, one: string | null, two: string | null) =>
    layout([folder('a', name), folder('b')], { one, two })

  it('takes the only change, and the PC’s value when both changed', () => {
    const merged = mergeFolderLayouts(side('phone', 'b', null), side('a', 'a', 'b'), before)
    expect(merged.pc.folders[0].name).toBe('phone')
    expect(merged.pc.chats).toEqual({ one: 'b', two: 'b' })
    expect(mergeFolderLayouts(side('phone', 'a', 'a'), side('pc', 'a', 'a'), before).pc.folders[0].name).toBe('pc')
  })

  it('keeps the order the phone changed, unless the PC changed it too', () => {
    const list = [folder('a'), folder('b'), folder('c')]
    const last = common(list)
    const reordered = layout([list[1], list[0], list[2]])
    expect(ids(mergeFolderLayouts(reordered, layout(list), last).pc.folders)).toEqual(['b', 'a', 'c'])
    const both = mergeFolderLayouts(reordered, layout([list[2], list[0], list[1]]), last)
    expect(ids(both.pc.folders)).toEqual(['c', 'a', 'b'])
  })
})

describe('deletion', () => {
  const before = common([folder('a')], { one: 'a' })
  const kept = layout([folder('a')], { one: 'a' })

  it('needs a mark: a missing or damaged list takes nothing from the other side', () => {
    const emptied = layout([], { one: 'a' })
    for (const [phone, pc] of [
      [emptied, kept],
      [kept, emptied],
    ]) {
      const merged = mergeFolderLayouts(phone, pc, before)
      expect(ids(merged.pc.folders)).toEqual(['a'])
      expect(merged.pc.chats).toEqual({ one: 'a' })
    }
  })

  it('removes a marked folder on the other side and leaves its chats unfiled, their id untouched', () => {
    const merged = mergeFolderLayouts(layout([], { one: 'a' }, ['a']), kept, before)
    expect(merged.pc.folders).toEqual([])
    expect(merged.pc.chats).toEqual({ one: 'a' })
    expect(merged.pc.deleted).toEqual(['a'])
    expect(merged.phone.deleted).toEqual([])
    expect(merged.common.chats).toEqual({ one: null })
  })

  it('keeps a folder a chat was moved into on the other side', () => {
    const merged = mergeFolderLayouts(
      layout([], { one: 'a', two: null }, ['a']),
      layout([folder('a')], { one: 'a', two: 'a' }),
      common([folder('a')], { one: 'a', two: null })
    )
    expect(ids(merged.pc.folders)).toEqual(['a'])
    expect(merged.pc.deleted).toEqual([])
    expect(merged.phone.chats.two).toBe('a')
  })

  it('does not let a chat only one side has keep a deleted folder for ever', () => {
    const pc = layout([folder('a')], { mine: 'a' })
    const first = mergeFolderLayouts(layout(), pc, null)
    const second = mergeFolderLayouts(layout([], {}, ['a']), pc, first.common)
    expect(second.pc.folders).toEqual([])
    // Filed since the last sync, it does keep it.
    expect(ids(mergeFolderLayouts(layout([], {}, ['a']), pc, common([folder('a')])).pc.folders)).toEqual(['a'])
  })

  it('does not take an id of a folder that is nowhere for the chat having been unfiled', () => {
    const last = common([folder('a')], { one: 'a' })
    const merged = mergeFolderLayouts(kept, layout([folder('a')], { one: 'gone' }), last)
    expect([merged.phone.chats.one, merged.pc.chats.one]).toEqual(['a', 'a'])
  })

  it('keeps a filing the phone changed although the PC deleted the old folder', () => {
    const merged = mergeFolderLayouts(
      layout([folder('a'), folder('b')], { one: 'b' }),
      layout([folder('b')], { one: 'a' }, ['a']),
      common([folder('a'), folder('b')], { one: 'a' })
    )
    expect(merged.pc.chats.one).toBe('b')
  })
})

describe('what the phone takes over', () => {
  const sent = layout([folder('a'), folder('b')], { one: 'a' }, ['x'])

  it('takes the answer where nothing changed meanwhile', () => {
    const applied = applyMergedFolders(sent, sent, [folder('b', 'new'), folder('c')])
    expect(applied).toEqual({ folders: [folder('b', 'new'), folder('c')], deleted: [] })
  })

  it('keeps what the user did meanwhile', () => {
    const current = layout([folder('a', 'mine'), folder('d')], { one: 'a' }, ['x', 'b'])
    const applied = applyMergedFolders(current, sent, [folder('a'), folder('b'), folder('c')])
    expect(ids(applied.folders)).toEqual(['a', 'd', 'c'])
    expect(applied.folders[0].name).toBe('mine')
    expect(applied.deleted).toEqual(['b'])
  })

  it('keeps a folder the answer drops if a chat was moved into it meanwhile', () => {
    const current = layout([folder('a'), folder('b')], { one: 'b' })
    expect(ids(applyMergedFolders(current, sent, []).folders)).toEqual(['b'])
  })
})

it('refuses a layout that is not one', () => {
  expect(folderLayoutSchema.safeParse(layout([folder('a')], { one: 'a' })).success).toBe(true)
  for (const bad of [
    layout([folder('a'), folder('a')]),
    layout([{ ...folder('a'), workingDirectory: '/x' } as SyncFolder]),
    layout([folder('a', 'n'.repeat(10_001))]),
    layout([], { one: '' }),
  ]) {
    expect(folderLayoutSchema.safeParse(bad).success).toBe(false)
  }
})
