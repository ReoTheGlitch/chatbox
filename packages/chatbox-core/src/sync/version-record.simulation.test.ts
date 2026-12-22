/**
 * Runs the real sync modules through the random-history harness in test/sync-simulation.
 * The adapter below plays the storage layer: it only executes plans and checks their `expect`.
 *
 * SYNC_SIM_SEEDS sets the number of seeds per profile (default 120).
 */
import { createRequire } from 'node:module'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import { describe, expect, it } from 'vitest'
import {
  orderCopiesFirst,
  parentChatId,
  planHubChat,
  planHubCopy,
  planImport,
  planPhoneApply,
  rootChatId,
} from './clash-plan'
import {
  type ChatState,
  type ChatWrite,
  commitVersion,
  isVersioned,
  parseVersionRecord,
  type StoredVersionRecord,
} from './version-record'

type Content = unknown
interface SimState {
  chats: Record<string, Content>
  meta: Record<string, StoredVersionRecord>
  recovery: { id: string; content: Content }[]
  // written by the simulation's plain delete
  tombs: Record<string, number>
}
interface Ctx {
  uid: () => string
  yield: () => void
}
interface Request {
  chats: Record<string, { content: Content; record: unknown }>
}
type Step = (() => unknown) & { chat: string }
type Design = ReturnType<typeof adapter>

const require_ = createRequire(import.meta.url)
const simulation = '../../../../test/sync-simulation'
const harness = require_(`${simulation}/harness.cjs`) as {
  generate: (seed: number, profile: object, length: number) => unknown[]
  run: (make: () => Design, events: unknown[]) => { inv: string; msg: string } | null
  stats: Record<string, number>
}
const { proposed, stable, clone } = require_(`${simulation}/designs.cjs`) as {
  proposed: () => { view: (s: SimState) => Record<string, unknown> } & Record<string, unknown>
  stable: (x: unknown) => string
  clone: <T>(x: T) => T
}

const hashOf = (content: Content): string | null =>
  content === undefined || content === null ? null : bytesToHex(sha256(utf8ToBytes(stable(content))))

const stateOf = (s: SimState, chatId: string): ChatState => ({
  chatId,
  hash: hashOf(s.chats[chatId]),
  record: s.meta[chatId] ?? null,
})

const allIds = (s: SimState) => [...new Set([...Object.keys(s.chats), ...Object.keys(s.meta)])].sort()

const copiesOf = (s: SimState, chatId: string) =>
  allIds(s)
    .filter((id) => id.startsWith(`${rootChatId(chatId)}~`))
    .map((id) => stateOf(s, id))

function adapter() {
  const plain = proposed()
  const moved = new Set<string>()

  function apply(s: SimState, write: ChatWrite, incoming?: Content) {
    const id = write.chatId
    const current = stateOf(s, id)
    if (current.hash !== write.expect.hash || stable(current.record) !== stable(write.expect.record)) {
      throw new Error(`stale plan for ${id}: ${write.reason}`)
    }
    if (write.saveRecovery) s.recovery.push({ id, content: clone(s.chats[id]) })
    if (write.content === 'delete') delete s.chats[id]
    if (write.content === 'incoming') s.chats[id] = clone(incoming)
    s.meta[id] = clone(write.record)
    if (write.reason === 'copy-moved-forward') moved.add(id)
    if (
      write.reason !== 'import-reset' &&
      write.content !== 'keep' &&
      isVersioned(write.record) &&
      hashOf(s.chats[id]) !== write.record.hash
    ) {
      throw new Error(`plan content does not match its record for ${id}: ${write.reason}`)
    }
  }

  function commit(s: SimState, ctx: Ctx, id: string) {
    const result = commitVersion(stateOf(s, id), ctx.uid)
    if (result.status === 'absent') return null
    if (result.status === 'new') apply(s, result.write)
    return { content: s.chats[id] ? clone(s.chats[id]) : null, record: clone(result.record) }
  }

  function snapshot(s: SimState, ctx: Ctx, pause: boolean): Request {
    const chats: Request['chats'] = {}
    for (const id of allIds(s)) {
      const read = commit(s, ctx, id)
      if (read) chats[id] = read
      if (pause) ctx.yield()
    }
    return { chats }
  }

  // records cross the network, so parse them like a receiver would
  const received = (record: unknown) => {
    const parsed = parseVersionRecord(record)
    if (!parsed.ok) throw new Error(`rejected record: ${parsed.reason}`)
    return parsed.record
  }

  function hubSteps(h: SimState, id: string, remote: Request['chats'][string], ctx: Ctx): Step[] {
    let copyId: string | null = null
    const input = () => ({
      chat: stateOf(h, id),
      theirs: received(remote.record),
      copies: copiesOf(h, id),
      newId: ctx.uid,
    })
    const first = () => {
      const plan = planHubCopy(input())
      for (const write of plan.writes) apply(h, write, remote.content)
      copyId = plan.copyId
      return false // the chat itself is not updated yet
    }
    const second = () => {
      for (const write of planHubChat({ ...input(), copyId }).writes) apply(h, write, remote.content)
    }
    return [first, second].map((step) => Object.assign(step, { chat: id }))
  }

  return {
    ...plain,
    whole: true,
    moved,
    init: (): SimState => ({ chats: {}, meta: {}, recovery: [], tombs: {} }),
    dirty: (s: SimState, id: string) => {
      const record = s.meta[id] ?? null
      return !isVersioned(record) || record.hash !== hashOf(s.chats[id])
    },
    importChat(s: SimState, id: string, content: Content) {
      const parentId = parentChatId(id)
      const parent = parentId !== null && s.meta[parentId] ? stateOf(s, parentId) : null
      for (const write of planImport({ chat: stateOf(s, id), parent })) apply(s, write, content)
    },
    request: (s: SimState, ctx: Ctx) => snapshot(s, ctx, true),
    hubHandle(h: SimState, request: Request, ctx: Ctx) {
      const writes = orderCopiesFirst(Object.keys(request.chats)).flatMap((id) =>
        hubSteps(h, id, request.chats[id], ctx)
      )
      return { writes, response: () => snapshot(h, ctx, false) }
    },
    phoneApply(p: SimState, response: Request, ctx: Ctx): Step[] {
      return orderCopiesFirst(Object.keys(response.chats)).map((id) =>
        Object.assign(
          () => {
            const remote = response.chats[id]
            const plan = planPhoneApply(stateOf(p, id), received(remote.record), ctx.uid)
            if (plan.write) apply(p, plan.write, remote.content)
            return plan.relation !== 'clash'
          },
          { chat: id }
        )
      )
    },
  }
}

const SEEDS = Number(process.env.SYNC_SIM_SEEDS ?? 120)
const base = { during: true }
const PROFILES = {
  clean: { ...base },
  faults: { ...base, faults: true },
  restore: { ...base, faults: true, restore: true },
  import: { ...base, faults: true, restore: true, imports: true },
}

describe('sync modules under the simulation', () => {
  it.each(Object.entries(PROFILES))(
    'keep I1 to I6 in the %s profile',
    (name, profile) => {
      for (const key in harness.stats) delete harness.stats[key]
      const failures: Record<string, { count: number; seed: number; msg: string }> = {}
      for (let seed = 1; seed <= SEEDS; seed++) {
        const events = harness.generate(seed, profile, 40 + (seed % 5) * 25)
        let failure: { inv: string; msg: string } | null
        try {
          failure = harness.run(adapter, events)
        } catch (error) {
          failure = { inv: 'CRASH', msg: error instanceof Error ? (error.stack ?? error.message) : String(error) }
        }
        if (failure) {
          failures[failure.inv] ??= { count: 0, seed, msg: failure.msg }
          failures[failure.inv].count++
        }
      }
      if (process.env.SYNC_SIM_SEEDS) {
        console.info(`${name}: seeds=1..${SEEDS} failures=${JSON.stringify(failures)} ${JSON.stringify(harness.stats)}`)
      }
      expect(failures).toEqual({})
      expect(harness.stats['user ops']).toBeGreaterThan(SEEDS * 10)
    },
    Math.max(30_000, SEEDS * 100)
  )

  // The case from scenarios.cjs that random histories do not reach.
  it('keeps the phone version when a backup is imported over its conflict copy', () => {
    const D = adapter()
    // biome-ignore lint/suspicious/noExplicitAny: the plain operations of the simulation are untyped
    const ops = D as any
    let u = 0
    const ctx: Ctx = { uid: () => `r${++u}`, yield() {} }
    const hub = D.init()
    const phone = D.init()
    const thread = (s: SimState) => ops.view(s).c.threads[0]
    const hubSide = () => {
      const handled = D.hubHandle(hub, D.request(phone, ctx), ctx)
      for (const step of handled.writes) step()
      return handled.response()
    }
    const sync = () => {
      for (const step of D.phoneApply(phone, hubSide(), ctx)) step()
    }

    ops.create(hub, ctx, 'hub', 'c', 'T')
    sync()
    ops.add(phone, ctx, 'p1', 'c', thread(phone), 'm1', 'phone')
    ops.add(hub, ctx, 'hub', 'c', thread(hub), 'm2', 'pc')
    hubSide() // clash: copy made on the PC, response lost
    const copy = Object.keys(hub.chats).find((id) => id.includes('~')) as string
    D.importChat(hub, copy, { title: 'T', settings: 'default', cur: [{ mid: 'm0', ver: 'old' }], th: [] })
    sync()
    sync()

    expect(JSON.stringify(ops.view(phone))).toContain('"ver":"phone"')
    expect(JSON.stringify(ops.view(hub))).toContain('"ver":"phone"')
  })
})
