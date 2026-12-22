/**
 * Random histories on one PC and two phones: edits (also while a sync runs), deletions, imports, restores,
 * clones, busy chats, lost, repeated and old messages, and devices dying between two writes.
 *
 * SYNC_ENGINE_SEEDS sets the number of histories (default 30), SYNC_ENGINE_START the first seed (default 1).
 */
import { describe, expect, it } from 'vitest'
import type { Message, Session } from '../../types/session'
import type { SyncResult, SyncSend } from './client'
import { blobKeys } from './content'
import { chat, Device, message, wire } from './engine.test-support'

const SEEDS = Number(process.env.SYNC_ENGINE_SEEDS ?? 30)
const START = Number(process.env.SYNC_ENGINE_START ?? 1)
const STEPS = 45

function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Every message text starts with `tok`, so it can be followed wherever it goes. */
const tokens = (value: unknown): string[] => JSON.stringify(value).match(/tok\d+/g) ?? []

const stats = {
  syncs: 0,
  copies: 0,
  deletions: 0,
  skipped: 0,
  interrupted: 0,
  ops: 0,
  restores: 0,
  imports: 0,
  pictures: 0,
}

async function history(seed: number) {
  const next = random(seed)
  const chance = (p: number) => next() < p
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]
  const devices = ['pc', 'p1', 'p2'].map(
    (name) =>
      new Device(name, {
        deletionLimits: { max: 1_000, share: 1, shareFloor: 1_000 },
        limits: { pieceChars: 7 },
      })
  )
  const [pc, ...phones] = devices
  let counter = 0
  let chats = 0
  /** Every token written, and those a user removed or a restore discarded before anyone else had them. */
  const written = new Set<string>()
  const removed = new Set<string>()
  /** A cloned phone carries the other's permissions with it, so only the others are checked for that. */
  const cloned = new Set<Device>()
  const backups = new Map<string, Awaited<ReturnType<Device['image']>>>()
  const exported = new Map<string, { session: Session; files: [string, string][] }[]>()
  /** Keys repeat between devices, with other content. */
  const keyCounts = new Map<Device, number>()
  const token = () => {
    const value = `tok${++counter}`
    written.add(value)
    return value
  }

  /** A new picture or file, sometimes one that exists already. */
  function attach(device: Device, target: Message) {
    const kind = pick(['picture', 'file', 'tool-result'])
    let n = keyCounts.get(device) ?? 0
    let key: string
    do key = `${kind}:k${++n}`
    while (device.blobs.files.has(key) || device.blobs.remembered.has(key))
    keyCounts.set(device, n)
    const content = chance(0.3) ? `shared 图片 😀 ${Math.floor(next() * 3)}` : `picture 😀 ${++counter} `.repeat(3)
    device.blobs.put(key, chance(0.05) ? '' : content)
    stats.pictures++
    if (kind === 'picture') target.contentParts = [...target.contentParts, { type: 'image', storageKey: key }]
    else if (kind === 'file') {
      target.files = [...(target.files ?? []), { id: key, name: `f${n}`, fileType: 't', storageKey: key }]
    } else {
      target.contentParts = [
        ...target.contentParts,
        {
          type: 'tool-call',
          state: 'result',
          toolCallId: `c${counter}`,
          toolName: 'x',
          args: {},
          resultStorageKey: key,
        },
      ]
    }
  }

  async function operate(device: Device, only?: string) {
    const ids = await device.rows.listSessionIds()
    ids.sort()
    stats.ops++
    if (only === undefined && (ids.length === 0 || (chats < 4 && chance(0.2)))) {
      const id = `${device.name}c${++chats}`
      const perm = { workingDirectories: [`/perm-${device.name}`] }
      const first = message(`m${++counter}`, token())
      if (chance(0.4)) attach(device, first)
      await device.save(chat(id, [first], { settings: perm }))
      return
    }
    const id = only ?? pick(ids)
    if (id === undefined || !ids.includes(id)) return
    const roll = next()
    if (roll < 0.1) {
      for (const gone of tokens(await device.get(id))) removed.add(gone)
      await device.remove(id)
      return
    }
    await device.edit(id, (session) => {
      const at = Math.floor(next() * session.messages.length)
      const old = session.messages[at]
      if (roll < 0.25 && old) {
        for (const gone of tokens(old)) removed.add(gone)
        session.messages[at] = { ...old, contentParts: [{ type: 'text', text: token() }] }
      } else if (roll < 0.33 && old) {
        for (const gone of tokens(old)) removed.add(gone)
        session.messages.splice(at, 1)
      } else if (roll < 0.4 && session.messages.length) {
        session.threads = [
          ...(session.threads ?? []),
          { id: `t${++counter}`, name: `n${counter}`, createdAt: 1, messages: session.messages },
        ]
        session.messages = []
      } else {
        const added = message(`m${++counter}`, token())
        if (chance(0.5)) attach(device, added)
        session.messages.push(added)
      }
      session.settings = { ...session.settings, workingDirectories: [`/perm-${device.name}`] }
    })
  }

  const heldElsewhere = async (device: Device) =>
    new Set((await Promise.all(devices.filter((d) => d !== device).map(async (d) => tokens(await d.all())))).flat())

  /** Tokens only this device holds vanish with it, through no fault of sync. */
  async function discard(device: Device, work: () => Promise<void>) {
    const elsewhere = await heldElsewhere(device)
    const before = tokens(await device.all())
    await work()
    const after = new Set(tokens(await device.all()))
    for (const gone of before) if (!after.has(gone) && !elsewhere.has(gone)) removed.add(gone)
  }

  const old = new Map<string, unknown>()
  async function sync(phone: Device, faults: boolean): Promise<SyncResult> {
    const real = wire(pc, undefined)
    const send: SyncSend = async (request) => {
      const { type, chatId = '' } = request as { type: string; chatId?: string }
      const key = `${phone.name}:${type}:${type.startsWith('blob') ? JSON.stringify(request) : chatId}`
      expect(JSON.stringify(request)).not.toContain('perm-')
      if (faults) {
        if (chance(0.01)) throw new Error('request lost')
        if (chance(0.08)) await operate(chance(0.5) ? pc : phone)
        if (chance(0.05)) await real(request)
        if (chance(0.05)) {
          const target = chance(0.5) ? pc : phone
          target.blobs.clean(await target.referenced())
        }
      }
      const response = await real(request)
      expect(JSON.stringify(response)).not.toContain('perm-')
      if (faults) {
        if (chance(0.01)) throw new Error('response lost')
        const earlier = old.get(key)
        old.set(key, response)
        if (earlier && chance(0.04)) return earlier
      }
      return response
    }
    const result = await phone.engine().client.sync(send)
    stats.syncs++
    stats.copies += result.copies.length
    stats.deletions += result.deletedHere.length + result.deletedThere.length
    stats.skipped += result.skipped.length
    if (result.status !== 'complete') stats.interrupted++
    return result
  }

  for (let step = 0; step < STEPS; step++) {
    const roll = next()
    const device = pick(devices)
    if (roll < 0.55) await operate(device)
    else if (roll < 0.87) {
      const phone = pick(phones)
      const target = chance(0.5) ? pc : phone
      for (const d of [pc, phone]) {
        for (const id of await d.rows.listSessionIds()) if (chance(0.05)) d.busy.set(id, 'editing')
      }
      if (chance(0.15)) target.fuse = 1 + Math.floor(next() * 5)
      if (chance(0.2)) target.beforeRun = async (id) => (chance(0.15) ? operate(target, id) : undefined)
      await sync(phone, true)
      for (const d of [pc, phone]) {
        d.busy.clear()
        d.beforeRun = null
        d.revive()
      }
    } else if (roll < 0.91) {
      backups.set(device.name, await device.image())
      exported.set(
        device.name,
        (await device.all()).map((session) => ({
          session,
          files: (blobKeys(session) ?? []).map((k): [string, string] => [k, device.blobs.files.get(k) as string]),
        }))
      )
    } else if (roll < 0.94) {
      const file = pick(exported.get(device.name) ?? [])
      // A backup brings its files. A cloned phone may use a key for something else by now.
      const fits = file?.files.every(([k, value]) => (device.blobs.files.get(k) ?? value) === value)
      if (file && fits) {
        stats.imports++
        for (const [k, value] of file.files) if (!device.blobs.files.has(k)) device.blobs.put(k, value)
        await discard(device, () => device.importBackup(file.session))
      }
    } else if (roll < 0.98) {
      // A restore of its own backup, or for a phone a copy of the other phone.
      const source = device !== pc && chance(0.4) ? phones.find((p) => p !== device) : undefined
      const image = source ? await source.image() : backups.get(device.name)
      if (image) {
        stats.restores++
        if (source) cloned.add(device)
        await discard(device, () => device.restore(image))
      }
    }
  }

  for (let round = 0; round < 4; round++) for (const phone of phones) await sync(phone, false)
  const views = await Promise.all(devices.map((d) => d.view()))
  expect(views[1], 'p1 differs').toEqual(views[0])
  expect(views[2], 'p2 differs').toEqual(views[0])
  // Equal views also mean equal file content; none may be unreadable.
  expect(JSON.stringify(views[0])).not.toContain('unresolved')
  for (const d of devices) expect(d.broken, `${d.name} stored a chat without its file`).toEqual([])
  for (const phone of phones) {
    pc.contentReads = phone.contentReads = 0
    pc.blobs.reads = phone.blobs.reads = 0
    const again = await sync(phone, false)
    expect(again).toMatchObject({ status: 'complete', received: [], sent: [], copies: [], skipped: [] })
    expect([pc.contentReads, phone.contentReads]).toEqual([0, 0])
    expect([pc.blobs.reads, phone.blobs.reads]).toEqual([0, 0])
  }
  for (const d of devices) {
    const have = new Set(tokens(await d.all()))
    const lost = [...written].filter((value) => !removed.has(value) && !have.has(value))
    expect(lost, `lost on ${d.name}`).toEqual([])
    if (cloned.size && d !== pc) continue
    for (const session of await d.all()) {
      for (const path of session.settings?.workingDirectories ?? []) expect(path).toBe(`/perm-${d.name}`)
    }
  }
}

describe('sync engine under random histories', () => {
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
