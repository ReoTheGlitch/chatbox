/**
 * Random histories of characters on one PC and two phones: edits and stars (also while a sync runs), pictures
 * written again under the same key, deletions, lost list entries, imports, restores, open editors, lost,
 * repeated and old messages, and devices dying between two writes.
 *
 * SYNC_ENGINE_SEEDS sets the number of histories (default 30), SYNC_ENGINE_START the first seed (default 1).
 */
import type { CopilotDetail } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { characterBlobKeys } from '../character-content'
import { type CharacterDevice, type CharacterImage, character, characterDevice } from './character.test-support'
import type { SyncResult, SyncSend } from './client'
import { wire } from './engine.test-support'

const SEEDS = Number(process.env.SYNC_ENGINE_SEEDS ?? 30)
const START = Number(process.env.SYNC_ENGINE_START ?? 1)
const STEPS = 60

function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Every written text is a `tok`, so it can be followed wherever it goes. */
const tokens = (value: unknown): string[] => JSON.stringify(value ?? null).match(/tok\d+/g) ?? []

const stats = {
  syncs: 0,
  copies: 0,
  deletions: 0,
  skipped: 0,
  interrupted: 0,
  ops: 0,
  lost: 0,
  restores: 0,
  imports: 0,
  pictures: 0,
}

async function history(seed: number) {
  const next = random(seed)
  const chance = (p: number) => next() < p
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]
  const devices = ['pc', 'p1', 'p2'].map((name) =>
    characterDevice(name, { deletionLimits: { max: 1_000, share: 1, shareFloor: 1_000 }, limits: { pieceChars: 7 } })
  )
  const [pc, ...phones] = devices
  let counter = 0
  let created = 0
  const written = new Set<string>()
  const removed = new Set<string>()
  /**
   * Tokens some device lost outside sync. A copy lost that way is not made again, so another device may give the
   * version up to its earlier versions only.
   */
  const damaged = new Set<string>()
  /** Characters each device's user ever starred: a star anywhere else has travelled. */
  const starred = new Map(devices.map((at) => [at, new Set<string>()]))
  const backups = new Map<CharacterDevice, { image: CharacterImage; files: Map<string, string> }>()
  const useCount = (at: CharacterDevice) => devices.indexOf(at) + 1
  const token = () => {
    const value = `tok${++counter}`
    written.add(value)
    return value
  }
  const picture = () => (chance(0.3) ? `shared 😀 ${Math.floor(next() * 3)}` : `picture 😀 ${++counter} `.repeat(3))

  /** As the app does: the icon and background of a character are written again under the same key. */
  function setPicture(at: CharacterDevice, copilot: CopilotDetail) {
    stats.pictures++
    const roll = next()
    const key =
      roll < 0.5
        ? `picture:copilot-icon:${copilot.id}`
        : roll < 0.7
          ? `picture:copilot-bg:${copilot.id}`
          : `picture:${at.device.name}-${++counter}`
    at.device.blobs.put(key, picture())
    const image = { type: 'storage-key' as const, storageKey: key }
    if (roll < 0.5) copilot.avatar = image
    else if (roll < 0.7) copilot.backgroundImage = image
    else copilot.screenshots = [...(copilot.screenshots ?? []), image].slice(-2)
  }

  function operate(at: CharacterDevice, only?: string) {
    const ids = at.people.items.map((copilot) => copilot.id).sort()
    stats.ops++
    if (only === undefined && (ids.length === 0 || (created < 5 && chance(0.2)))) {
      const copilot = character(`${at.device.name}-${++created}`, token())
      Object.assign(copilot, { usedCount: useCount(at), localNote: at.device.name })
      if (chance(0.5)) setPicture(at, copilot)
      at.people.save(copilot)
      return
    }
    const id = only ?? pick(ids)
    if (id === undefined || !ids.includes(id)) return
    const roll = next()
    if (roll < 0.1) {
      for (const gone of tokens(at.people.get(id))) removed.add(gone)
      at.people.remove(id)
      return
    }
    at.people.edit(id, (copilot) => {
      const replace = (old: unknown) => {
        for (const gone of tokens(old)) removed.add(gone)
        return token()
      }
      if (roll < 0.35) copilot.prompt = replace(copilot.prompt)
      else if (roll < 0.45) copilot.description = replace(copilot.description)
      else if (roll < 0.5) {
        for (const gone of tokens(copilot.description)) removed.add(gone)
        delete copilot.description
      } else if (roll < 0.62) {
        copilot.tags = [...(copilot.tags ?? []), token()]
      } else if (roll < 0.72) {
        copilot.character = { greetings: [...(copilot.character?.greetings ?? []), token()] }
      } else if (roll < 0.86) {
        setPicture(at, copilot)
      } else {
        copilot.starred = !copilot.starred
        starred.get(at)?.add(copilot.id)
      }
      copilot.usedCount = useCount(at)
    })
  }

  const listed = (at: CharacterDevice) => tokens(at.people.items)

  /** Tokens only this device holds vanish with it, through no fault of sync. */
  function discard(at: CharacterDevice, work: () => void) {
    const elsewhere = new Set(devices.filter((other) => other !== at).flatMap(listed))
    const before = listed(at)
    work()
    const after = new Set(listed(at))
    for (const gone of before) {
      if (!after.has(gone)) (elsewhere.has(gone) ? damaged : removed).add(gone)
    }
  }

  const referenced = (at: CharacterDevice) =>
    new Set([...at.people.items, ...at.people.recovery.map((entry) => entry.copilot)].flatMap(characterBlobKeys))

  const old = new Map<string, unknown>()
  async function sync(phone: CharacterDevice, faults: boolean): Promise<SyncResult> {
    const real = wire(pc.device)
    const send: SyncSend = async (request) => {
      const { type, kind, chatId = '' } = request as { type: string; kind?: string; chatId?: string }
      const id = type.startsWith('blob') ? JSON.stringify(request) : chatId
      const key = `${phone.device.name}:${type}:${kind}:${id}`
      const deviceOnly = /starred|usedCount|updatedAt|localNote/
      expect(JSON.stringify(request)).not.toMatch(deviceOnly)
      if (faults) {
        if (chance(0.01)) throw new Error('request lost')
        if (chance(0.08)) operate(chance(0.5) ? pc : phone)
        if (chance(0.05)) await real(request)
        if (chance(0.05)) {
          const target = chance(0.5) ? pc : phone
          target.device.blobs.clean(referenced(target))
        }
      }
      const response = await real(request)
      expect(JSON.stringify(response)).not.toMatch(deviceOnly)
      if (faults) {
        if (chance(0.01)) throw new Error('response lost')
        const earlier = old.get(key)
        old.set(key, response)
        if (earlier && chance(0.04)) return earlier
      }
      return response
    }
    const result = await phone.device.engine().client.sync(send)
    const { characters } = result
    stats.syncs++
    stats.copies += characters.copies.length
    stats.deletions += characters.deletedHere.length + characters.deletedThere.length
    stats.skipped += characters.skipped.length
    if (result.status !== 'complete') stats.interrupted++
    return result
  }

  for (let step = 0; step < STEPS; step++) {
    const roll = next()
    const at = pick(devices)
    if (roll < 0.52) operate(at)
    else if (roll < 0.85) {
      const phone = pick(phones)
      const target = chance(0.5) ? pc : phone
      for (const d of [pc, phone]) {
        for (const copilot of d.people.items) if (chance(0.05)) d.people.editing.add(copilot.id)
      }
      if (chance(0.2)) target.device.fuse = 1 + Math.floor(next() * 6)
      if (chance(0.2)) {
        target.people.beforeRun = (id) => (chance(0.15) ? operate(target, id) : undefined)
      }
      await sync(phone, true)
      for (const d of [pc, phone]) {
        d.people.editing.clear()
        d.people.beforeRun = null
        d.device.revive()
      }
    } else if (roll < 0.89) {
      backups.set(at, { image: at.people.image(), files: new Map(at.device.blobs.files) })
    } else if (roll < 0.92) {
      // A backup brings its pictures and writes them over what is under the same keys.
      const backup = backups.get(at)
      if (backup) {
        stats.imports++
        discard(at, () => {
          for (const [key, value] of backup.files) at.device.blobs.put(key, value)
          at.people.importBackup(backup.image.list)
        })
      }
    } else if (roll < 0.95) {
      const backup = backups.get(at)
      if (backup) {
        stats.restores++
        discard(at, () => {
          for (const [key, value] of backup.files) at.device.blobs.put(key, value)
          at.people.restore(backup.image)
        })
      }
    } else {
      const copilot = at.people.items.length ? pick(at.people.items) : undefined
      if (copilot) {
        stats.lost++
        discard(at, () => at.people.lose(copilot.id))
      }
    }
  }

  for (let round = 0; round < 4; round++) for (const phone of phones) await sync(phone, false)
  const views = devices.map((at) => at.people.view())
  expect(views[1], 'p1 differs').toEqual(views[0])
  expect(views[2], 'p2 differs').toEqual(views[0])
  expect(JSON.stringify(views[0])).not.toMatch(/unresolved|damaged/)
  for (const phone of phones) {
    const all = [pc, phone]
    for (const at of all) at.people.writes = at.device.blobs.reads = 0
    const again = await sync(phone, false)
    expect(again.characters).toMatchObject({ received: [], sent: [], copies: [], skipped: [] })
    expect(all.map((at) => [at.people.writes, at.device.blobs.reads])).toEqual([
      [0, 0],
      [0, 0],
    ])
  }
  const kept = new Set(
    devices.flatMap((at) => [...listed(at), ...tokens(at.people.recovery.map((entry) => entry.copilot))])
  )
  expect(
    [...written].filter((value) => !removed.has(value) && !kept.has(value)),
    'lost everywhere'
  ).toEqual([])
  for (const at of devices) {
    const { name } = at.device
    expect(at.people.broken, `${name} stored a character without its picture`).toEqual([])
    const have = new Set(listed(at))
    const lost = [...written].filter((value) => !removed.has(value) && !damaged.has(value) && !have.has(value))
    expect(lost, `lost on ${name}`).toEqual([])
    for (const copilot of at.people.items) {
      if (copilot.starred) expect(starred.get(at), `a star travelled to ${name}`).toContain(copilot.id)
      if (copilot.usedCount !== undefined) expect(copilot.usedCount, `${name} use count`).toBe(useCount(at))
      const note = (copilot as { localNote?: string }).localNote
      if (note !== undefined) expect(note).toBe(name)
    }
  }
}

describe('character sync under random histories', () => {
  it(
    'loses nothing and converges',
    async () => {
      const failures: string[] = []
      const last = START + SEEDS - 1
      for (let seed = START; seed <= last; seed++) {
        try {
          await history(seed)
        } catch (error) {
          failures.push(`seed ${seed}: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`)
        }
      }
      if (process.env.SYNC_ENGINE_SEEDS || process.env.SYNC_ENGINE_START) {
        console.info(`seeds=${START}..${last} failures=${failures.length} ${JSON.stringify(stats)}`)
      }
      expect(failures.slice(0, 5), `seeds ${START}..${last}`).toEqual([])
      expect(stats.copies).toBeGreaterThan(0)
      expect(stats.deletions).toBeGreaterThan(0)
      expect(stats.pictures).toBeGreaterThan(0)
    },
    Math.max(30_000, SEEDS * 1_000)
  )
})
