/** Folder sync between a PC and several phones, with crashes, lost answers and damaged lists. */
import { describe, expect, it } from 'vitest'
import type { FolderSyncCommon, FolderSyncStore } from '../../ports/folder-sync-store'
import type { FolderLayout, FolderSet } from '../folder-layout'
import { answerFolders, forgetFilings, syncFolders } from './folders'
import { DEFAULT_SYNC_LIMITS, envelope, parseRequest, parseResponse } from './protocol'

class Killed extends Error {}

class Folders implements FolderSyncStore {
  set: FolderSet = { folders: [], deleted: [] }
  chats: Record<string, string | null> = {}
  common: FolderSyncCommon | null = null
  /** Writes left before the device dies. */
  fuse = Number.POSITIVE_INFINITY

  private write() {
    if (this.fuse-- <= 0) throw new Killed()
  }

  read(): Promise<FolderLayout> {
    return Promise.resolve(structuredClone({ ...this.set, chats: this.chats }))
  }
  updateFolders(update: (current: FolderSet) => FolderSet) {
    const next = update(structuredClone(this.set))
    this.write()
    // The list and the marks are two writes.
    this.set = { folders: next.folders, deleted: this.set.deleted }
    this.write()
    this.set = next
    return Promise.resolve()
  }
  fileChats(moves: Parameters<FolderSyncStore['fileChats']>[0]) {
    for (const { chatId, from, to } of moves) {
      this.write()
      if (this.chats[chatId] === from) this.chats[chatId] = to
    }
    return Promise.resolve([])
  }
  epoch() {
    return Promise.resolve('e1')
  }
  openCommon() {
    return Promise.resolve({
      read: () => Promise.resolve(structuredClone(this.common)),
      write: (value: FolderSyncCommon) => {
        this.write()
        this.common = structuredClone(value)
        return Promise.resolve()
      },
    })
  }

  /** Where a chat is listed. */
  shown(chatId: string): string | null {
    const id = this.chats[chatId]
    return this.set.folders.some((folder) => folder.id === id) ? id : null
  }
  view() {
    return {
      folders: this.set.folders.map((folder) => `${folder.id}:${folder.name}`),
      chats: Object.fromEntries(
        Object.keys(this.chats)
          .sort()
          .map((id) => [id, this.shown(id)])
      ),
    }
  }
}

/** One sync over a serialising wire. `lost`: the PC does its part, the phone hears nothing. */
const sync = (phone: Folders, pc: Folders, lost = false) =>
  syncFolders(phone, async (request) => {
    const parsed = parseRequest(JSON.parse(JSON.stringify(envelope(request))))
    if (!parsed.ok || parsed.request.type !== 'folders') throw new Error('refused')
    const answer = envelope(await answerFolders(pc, parsed.request))
    if (lost) throw new Killed()
    const read = parseResponse(JSON.parse(JSON.stringify(answer)), DEFAULT_SYNC_LIMITS)
    if (read?.type !== 'folders') throw new Error('unreadable')
    return read
  })

const CHATS = ['c1', 'c2', 'c3', 'c4', 'c5']

function random(seed: number) {
  let state = seed
  const next = (limit: number) => {
    state = (state * 48_271) % 2_147_483_647
    return state % limit
  }
  return next
}

/** A user's change, as the app makes it. */
function edit(device: Folders, next: (limit: number) => number, step: number) {
  const { folders } = device.set
  const pick = () => folders[next(folders.length)]
  const what = next(6)
  if (what === 0 || folders.length === 0) {
    folders.push({ id: `f${step}`, name: `made ${step}` })
  } else if (what === 1) {
    pick().name = `renamed ${step}`
  } else if (what === 2) {
    const gone = pick().id
    device.set = { folders: folders.filter((folder) => folder.id !== gone), deleted: [...device.set.deleted, gone] }
  } else {
    device.chats[CHATS[next(CHATS.length)]] = what === 3 ? null : pick().id
  }
}

async function settle(phones: Folders[], pc: Folders) {
  for (const phone of [...phones, ...phones]) await sync(phone, pc)
}

const device = () => {
  const result = new Folders()
  result.chats = Object.fromEntries(CHATS.map((id) => [id, null]))
  return result
}

describe('random histories of three phones', () => {
  it('end the same on all, and no folder or filing is lost without a user removing it', async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed)
      const pc = device()
      const phones = [device(), device(), device()]
      const all = [pc, ...phones]
      for (let step = 0; step < 60; step++) {
        const what = next(10)
        const phone = phones[next(phones.length)]
        if (what < 5) {
          edit(all[next(all.length)], next, step)
          continue
        }
        const victim = next(2) ? phone : pc
        if (what === 8) victim.fuse = next(8)
        if (what === 9) victim.set = { ...victim.set, folders: [] }
        try {
          await sync(phone, pc, what === 7)
        } catch (error) {
          if (!(error instanceof Killed)) throw error
        }
        phone.fuse = pc.fuse = Number.POSITIVE_INFINITY
      }
      await settle(phones, pc)
      for (const phone of phones) expect(phone.view(), `seed ${seed}`).toEqual(pc.view())
      const after = structuredClone(all.map((one) => [one.set, one.chats]))
      for (const phone of phones) expect(await sync(phone, pc), `seed ${seed}`).toEqual({ changed: 0, moved: 0 })
      expect(all.map((one) => [one.set, one.chats])).toEqual(after)
    }
  }, 60_000)

  it('never blanks a filing when users only add and file', async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed)
      const pc = device()
      const phones = [device(), device(), device()]
      const all = [pc, ...phones]
      /** Filings a finished sync left on a phone and the PC alike. */
      const agreed = new Set<string>()
      /** No sync may turn a filed chat into an unfiled one. */
      const checked = async (work: () => Promise<unknown>) => {
        const before = all.map((one) => ({ ...one.chats }))
        try {
          await work()
        } catch (error) {
          if (!(error instanceof Killed)) throw error
        }
        all.forEach((one, at) => {
          for (const chat of CHATS) if (before[at][chat]) expect(one.chats[chat], `seed ${seed} ${chat}`).toBeTruthy()
        })
      }
      for (let step = 0; step < 50; step++) {
        const phone = phones[next(phones.length)]
        const what = next(10)
        const one = all[next(all.length)]
        if (what < 2) one.set.folders.push({ id: `f${step}`, name: `n${step}` })
        else if (what < 5) {
          if (one.set.folders.length) {
            one.chats[CHATS[next(CHATS.length)]] = one.set.folders[next(one.set.folders.length)].id
          }
        } else {
          const victim = next(2) ? phone : pc
          if (what === 8) victim.fuse = next(8)
          // Damage: the whole list is gone, without marks.
          if (what === 9) victim.set = { ...victim.set, folders: [] }
          await checked(() => sync(phone, pc, what === 7))
          phone.fuse = pc.fuse = Number.POSITIVE_INFINITY
          for (const chat of CHATS) if (pc.shown(chat) && phone.shown(chat)) agreed.add(chat)
        }
      }
      await checked(() => settle(phones, pc))
      for (const chat of agreed) {
        // Unless damage took every copy of its folder.
        const held = all.some((one) => one.set.folders.some((folder) => folder.id === pc.chats[chat]))
        if (held) expect(pc.shown(chat), `seed ${seed} ${chat}`).not.toBeNull()
      }
      for (const phone of phones) expect(phone.view(), `seed ${seed}`).toEqual(pc.view())
    }
  }, 60_000)
})

describe('one phone', () => {
  it('does not unfile a chat that was deleted here and came back', async () => {
    const [pc, phone] = [device(), device()]
    pc.set.folders.push({ id: 'a', name: 'a' })
    pc.chats.c1 = 'a'
    await sync(phone, pc)
    delete phone.chats.c1
    await forgetFilings(phone, (id) => !(id in phone.chats))
    phone.chats.c1 = null
    await sync(phone, pc)
    expect([pc.chats.c1, phone.chats.c1]).toEqual(['a', 'a'])
  })

  it('counts what changed on either device', async () => {
    const [pc, phone] = [device(), device()]
    pc.set.folders.push({ id: 'a', name: 'a' })
    pc.chats.c1 = 'a'
    phone.set.folders.push({ id: 'b', name: 'b' })
    phone.chats.c2 = 'b'
    expect(await sync(phone, pc)).toEqual({ changed: 2, moved: 2 })
  })

  it('ignores what was common with a list the PC no longer has', async () => {
    const [pc, phone] = [device(), device()]
    pc.set.folders.push({ id: 'a', name: 'a' })
    phone.common = { epoch: 'old', common: { folders: [], chats: { c1: 'a' }, alone: {} } }
    phone.chats.c1 = 'a'
    await sync(phone, pc)
    // With the old common layout this would read as unfiled on the PC.
    expect(pc.chats.c1).toBe('a')
  })
})
