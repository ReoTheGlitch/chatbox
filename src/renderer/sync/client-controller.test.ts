/** When the phone syncs, and what it does when that fails. The engine and the plugin are fakes. */
import { type SessionApplicationEvent, SessionEventBus } from '@chatbox/core/application/session'
import type { SyncClient, SyncResult } from '@chatbox/core/sync/engine'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AndroidLanSyncPlugin } from '@/platform/android_lan_sync'
import type { CharacterChangeListener } from '@/stores/memoryRuntime'
import { createLanSyncClientController } from './client-controller'
import { createLanSyncStore } from './lan-sync-store'
import { createLanSyncPrefs } from './prefs'

const emptyResult = (patch: Partial<SyncResult> = {}): SyncResult => ({
  status: 'complete',
  error: null,
  received: [],
  sent: [],
  copies: [],
  deletedHere: [],
  deletedThere: [],
  skipped: [],
  needsConfirmation: null,
  characters: {
    received: [],
    sent: [],
    copies: [],
    deletedHere: [],
    deletedThere: [],
    skipped: [],
    needsConfirmation: null,
  },
  ...patch,
})

const committed = { type: 'session-command-committed' } as SessionApplicationEvent

function setup(
  options: {
    paired?: boolean
    storage?: Map<string, string>
    isOwnWrite?: (event: SessionApplicationEvent) => boolean
  } = {}
) {
  let characterListener: CharacterChangeListener = () => {}
  const transport = {
    answer: (): Promise<{ status: number; body: string }> => Promise.resolve({ status: 200, body: '{}' }),
  }
  const plugin = {
    isSupported: vi.fn(async () => ({ supported: true })),
    getState: vi.fn(async () => ({ paired: options.paired ?? true, hostName: 'Test PC' })),
    scan: vi.fn(async () => ({ text: null as string | null })),
    pair: vi.fn(async () => ({ paired: true, hostName: 'Test PC' })),
    request: vi.fn(() => transport.answer()),
    cancel: vi.fn(async () => {}),
    unpair: vi.fn(async () => {}),
  } satisfies AndroidLanSyncPlugin
  const runs = { active: 0, most: 0, total: 0, requestsPerRun: 1 }
  /** Stands for the engine: a run is some requests, and a failed one stops it. */
  const client: SyncClient = {
    async sync(send) {
      runs.total += 1
      runs.active += 1
      runs.most = Math.max(runs.most, runs.active)
      try {
        for (let index = 0; index < runs.requestsPerRun; index++) {
          await send({ protocol: 1, fingerprint: 'v1', type: 'heads' })
        }
        return emptyResult()
      } catch {
        return emptyResult({ status: 'interrupted', error: 'transport' })
      } finally {
        runs.active -= 1
      }
    },
  }
  const events = new SessionEventBus()
  let listener = (_active: boolean) => {}
  const lifecycle = {
    isActive: () => true,
    subscribe(callback: (active: boolean) => void) {
      listener = callback
      return () => {}
    },
  }
  const values = options.storage ?? new Map<string, string>()
  const prefs = createLanSyncPrefs({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  })
  const store = createLanSyncStore()
  const controller = createLanSyncClientController({
    plugin,
    createClient: async () => client,
    chatName: async (id) => `name of ${id}`,
    characterName: async (id) => (id === 'gone' ? null : `character ${id}`),
    characterChanges: {
      subscribe(listener) {
        characterListener = listener
        return () => {}
      },
    },
    events,
    isOwnWrite: options.isOwnWrite,
    lifecycle,
    deviceName: async () => 'Test phone',
    prefs,
    store,
    debounceMs: 1_000,
    retryDelaysMs: [10_000, 60_000],
  })
  return {
    controller,
    plugin,
    transport,
    client,
    runs,
    events,
    store,
    values,
    state: () => store.getState().client,
    setActive: (active: boolean) => listener(active),
    change: () => events.publish(committed),
    changeCharacter: (removed?: { id: string; name: string }) => characterListener(removed),
  }
}

const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const reject = (code: string) => () => Promise.reject(Object.assign(new Error('x'), { code }))
const status = (value: number) => () => Promise.resolve({ status: value, body: '{}' })

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('when the phone syncs', () => {
  it('syncs at start and on return to the foreground, and only when paired', async () => {
    const h = setup()
    await h.controller.start()
    await wait()
    expect(h.runs.total).toBe(1)
    h.setActive(false)
    h.setActive(true)
    await wait()
    expect(h.runs.total).toBe(2)

    const unpaired = setup({ paired: false })
    await unpaired.controller.start()
    await unpaired.change()
    await wait(100_000)
    await unpaired.controller.syncNow()
    expect(unpaired.runs.total).toBe(0)
  })

  it('waits until changes are quiet', async () => {
    const h = setup()
    await h.controller.start()
    await wait()
    for (let index = 0; index < 5; index++) {
      await h.change()
      await wait(900)
    }
    expect(h.runs.total).toBe(1)
    await wait(100)
    expect(h.runs.total).toBe(2)
  })

  it('does not take what sync wrote, or other events, for a change', async () => {
    const h = setup()
    await h.controller.start()
    await wait()
    await h.events.publish({ type: 'session-synced', sessionId: 'a' })
    await h.events.publish({ type: 'session-deleted', ids: ['a'], bySync: true })
    await h.events.publish({ type: 'session-list-reset' })
    await wait(100_000)
    expect(h.runs.total).toBe(1)
    await h.events.publish({ type: 'session-deleted', ids: ['a'] })
    await wait(1_000)
    expect(h.runs.total).toBe(2)
  })

  it('never runs two at once, and runs once more for changes made meanwhile', async () => {
    const h = setup()
    let release = () => {}
    h.transport.answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ status: 200, body: '{}' })
      })
    await h.controller.start()
    await wait()
    const manual = [h.controller.syncNow(), h.controller.syncNow()]
    h.setActive(false)
    h.setActive(true)
    await h.change()
    await wait(5_000)
    expect(h.runs.total).toBe(1)
    h.transport.answer = status(200)
    release()
    await Promise.all(manual)
    await wait(5_000)
    expect(h.runs).toMatchObject({ total: 2, most: 1 })
  })

  it('tries again with growing delays, quietly, and at once on return to the foreground', async () => {
    const h = setup()
    h.transport.answer = reject('UNREACHABLE')
    await h.controller.start()
    await wait()
    expect(h.state().problem).toBe('unreachable')
    // A change does not cut the delay short.
    await h.change()
    await wait(9_999)
    expect(h.runs.total).toBe(1)
    await wait(1)
    expect(h.runs.total).toBe(2)
    await wait(59_999)
    expect(h.runs.total).toBe(2)
    await wait(1)
    expect(h.runs.total).toBe(3)
    await wait(60_000)
    expect(h.runs.total).toBe(4)
    h.transport.answer = status(200)
    h.setActive(false)
    h.setActive(true)
    await wait()
    expect(h.runs.total).toBe(5)
    expect(h.state().problem).toBeNull()
    await wait(1_000_000)
    expect(h.runs.total).toBe(5)
  })

  it('sends nothing new and starts nothing in the background', async () => {
    const h = setup()
    h.runs.requestsPerRun = 3
    let release = () => {}
    h.transport.answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ status: 200, body: '{}' })
      })
    await h.controller.start()
    await wait()
    h.setActive(false)
    release()
    await wait(100_000)
    await h.change()
    await wait(100_000)
    expect(h.plugin.request).toHaveBeenCalledTimes(1)
    expect(h.plugin.cancel).not.toHaveBeenCalled()
    expect(h.state().problem).toBeNull()
    h.transport.answer = status(200)
    h.setActive(true)
    await wait()
    expect(h.plugin.request).toHaveBeenCalledTimes(4)
  })

  it('stops when the switch is off, and remembers that on this device', async () => {
    const h = setup()
    await h.controller.start()
    await wait()
    h.controller.setAutoSync(false)
    await h.change()
    h.setActive(false)
    h.setActive(true)
    await wait(100_000)
    expect(h.runs.total).toBe(1)
    const again = setup({ storage: h.values })
    await again.controller.start()
    await wait()
    expect(again.state().autoSync).toBe(false)
    expect(again.runs.total).toBe(0)
    // By hand it still works.
    await again.controller.syncNow()
    expect(again.runs.total).toBe(1)
  })
})

describe('what can go wrong', () => {
  it.each([
    [reject('UNREACHABLE'), 'unreachable'],
    [reject('WRONG_CERTIFICATE'), 'wrong-certificate'],
    [reject('TIMEOUT'), 'timeout'],
    [reject('FAILED'), 'failed'],
    [status(413), 'too-large'],
    [status(503), 'unavailable'],
    [status(500), 'failed'],
    [() => Promise.resolve({ status: 200, body: 'not json' }), 'invalid-response'],
  ])('reports %#', async (answer, problem) => {
    const h = setup()
    h.transport.answer = answer
    await h.controller.start()
    await wait()
    expect(h.state().problem).toBe(problem)
  })

  it.each([
    [{ status: 'incompatible' as const, error: null }, 'incompatible'],
    [{ status: 'interrupted' as const, error: 'too-many-chats' as const }, 'too-many-chats'],
    [{ status: 'interrupted' as const, error: 'host' as const }, 'host'],
    [{ status: 'interrupted' as const, error: 'local' as const }, 'local'],
  ])('reports what the engine found: %o', async (patch, problem) => {
    const h = setup()
    h.client.sync = async () => emptyResult(patch)
    await h.controller.start()
    await wait()
    expect(h.state().problem).toBe(problem)
  })

  it('stops trying once the PC has removed this phone, also after a restart', async () => {
    const h = setup()
    h.transport.answer = status(401)
    await h.controller.start()
    await wait()
    expect(h.state()).toMatchObject({ revoked: true, problem: 'unpaired' })
    await h.change()
    h.setActive(false)
    h.setActive(true)
    await wait(10_000_000)
    expect(h.runs.total).toBe(1)
    const again = setup({ storage: h.values })
    await again.controller.start()
    await wait(10_000_000)
    expect(again.runs.total).toBe(0)
    // Pairing again clears it.
    await again.controller.pair('CBSYNC1:invented')
    await wait()
    expect(again.state()).toMatchObject({ revoked: false, problem: null, autoSync: true })
    expect(again.runs.total).toBe(1)
  })

  it('notices that the pairing is gone on the phone', async () => {
    const h = setup()
    h.transport.answer = reject('NOT_PAIRED')
    await h.controller.start()
    await wait(100_000)
    expect(h.state()).toMatchObject({ paired: false, problem: 'not-paired' })
    expect(h.runs.total).toBe(1)
  })

  it.each(['BAD_TEXT', 'BAD_CODE', 'EXPIRED', 'UNREACHABLE', 'WRONG_CERTIFICATE', 'FAILED'] as const)(
    'reports the pairing refusal %s and does not sync',
    async (code) => {
      const h = setup({ paired: false })
      h.plugin.pair.mockRejectedValueOnce(Object.assign(new Error('x'), { code }))
      await h.controller.start()
      expect(await h.controller.pair('text')).toBe(false)
      expect(h.state()).toMatchObject({ pairProblem: code, paired: false, pairing: false })
      await wait(100_000)
      expect(h.runs.total).toBe(0)
    }
  )

  it('reports a camera that was not allowed, and a scan the user left', async () => {
    const h = setup({ paired: false })
    expect(await h.controller.scan()).toBeNull()
    expect(h.state().pairProblem).toBeNull()
    h.plugin.scan.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'CAMERA_DENIED' }))
    expect(await h.controller.scan()).toBeNull()
    expect(h.state().pairProblem).toBe('CAMERA_DENIED')
  })

  it('forgets everything on disconnect, even while a sync runs', async () => {
    const h = setup()
    let release = () => {}
    h.transport.answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ status: 401, body: '{}' })
      })
    await h.controller.start()
    await wait()
    await h.controller.unpair()
    release()
    await wait(100_000)
    expect(h.plugin.unpair).toHaveBeenCalled()
    expect(h.state()).toMatchObject({ paired: false, revoked: false, problem: null })
    expect(h.runs.total).toBe(1)
  })
})

describe('files', () => {
  const skipped = (reason: 'attachments' | 'attachment-too-large') =>
    emptyResult({ skipped: [{ chatId: 'a', side: 'phone', reason }] })

  it('shows what was transferred, at most four times a second, and only while running', async () => {
    const h = setup()
    const shown: unknown[] = []
    h.store.subscribe((now, before) => {
      if (now.client.progress !== before.client.progress) shown.push(now.client.progress)
    })
    let release = () => {}
    let report = (_files: number, _chars: number) => {}
    h.client.sync = (_send, options) => {
      report = (files, chars) => options?.onProgress?.({ files, chars })
      return new Promise((resolve) => {
        release = () => resolve(emptyResult())
      })
    }
    await h.controller.start()
    await wait()
    report(1, 10)
    report(1, 20)
    report(2, 30)
    expect(shown).toEqual([{ files: 1, chars: 10 }])
    await wait(250)
    expect(shown).toEqual([
      { files: 1, chars: 10 },
      { files: 2, chars: 30 },
    ])
    report(3, 40)
    release()
    await wait(1_000)
    expect(h.state().progress).toBeNull()
    expect(shown.at(-1)).toBeNull()
  })

  it('tries again later while a file has not arrived, without holding back changes', async () => {
    const h = setup()
    let result = skipped('attachments')
    const sync = vi.fn(async () => result)
    h.client.sync = sync
    await h.controller.start()
    await wait()
    expect(h.state().problem).toBeNull()
    await wait(10_000)
    expect(sync).toHaveBeenCalledTimes(2)
    await wait(59_999)
    expect(sync).toHaveBeenCalledTimes(2)
    await wait(1)
    expect(sync).toHaveBeenCalledTimes(3)
    await h.change()
    await wait(1_000)
    expect(sync).toHaveBeenCalledTimes(4)
    result = emptyResult()
    await wait(60_000)
    expect(sync).toHaveBeenCalledTimes(5)
    await wait(1_000_000)
    expect(sync).toHaveBeenCalledTimes(5)
  })

  it('does not try again for a file that is too large', async () => {
    const h = setup()
    const sync = vi.fn(async () => skipped('attachment-too-large'))
    h.client.sync = sync
    await h.controller.start()
    await wait(1_000_000)
    expect(sync).toHaveBeenCalledTimes(1)
  })
})

describe('characters', () => {
  const part = (patch: Partial<SyncResult['characters']>): SyncResult['characters'] => ({
    ...emptyResult().characters,
    ...patch,
  })

  it('syncs after the user changed one', async () => {
    const h = setup()
    await h.controller.start()
    await wait()
    h.changeCharacter()
    await wait(1_000)
    expect(h.runs.total).toBe(2)
  })

  it('counts them apart from chats and tries again for a picture that did not arrive', async () => {
    const h = setup()
    const sync = vi.fn(async () =>
      emptyResult({
        status: 'interrupted',
        error: 'local',
        characters: part({ received: ['c'], skipped: [{ chatId: 'd', side: 'pc', reason: 'attachments' }] }),
      })
    )
    h.client.sync = sync
    await h.controller.start()
    await wait()
    expect(h.state().lastSync).toMatchObject({
      received: 0,
      characters: { received: 1, skipped: [{ chatId: 'd', name: 'character d' }] },
    })
    sync.mockImplementation(async () =>
      emptyResult({ characters: part({ skipped: [{ chatId: 'd', side: 'pc', reason: 'attachments' }] }) })
    )
    await h.controller.syncNow()
    await wait(10_000)
    expect(sync).toHaveBeenCalledTimes(3)
  })

  it('holds their deletions apart, names them, and confirms each kind by its own list', async () => {
    const h = setup()
    const confirmed: unknown[] = []
    h.client.sync = async (_send, options) => {
      confirmed.push([options?.confirmedDeletions, options?.confirmedCharacterDeletions])
      return emptyResult({
        needsConfirmation: { here: ['x'], there: [] },
        characters: part({ needsConfirmation: { here: ['x'], there: ['gone'] } }),
      })
    }
    await h.controller.start()
    await wait()
    h.changeCharacter({ id: 'gone', name: 'Remembered' })
    await h.controller.syncNow()
    const held = h.state().held
    expect(held).toEqual({
      here: [
        { kind: 'chat', chatId: 'x', name: 'name of x' },
        { kind: 'character', chatId: 'x', name: 'character x' },
      ],
      there: [{ kind: 'character', chatId: 'gone', name: 'Remembered' }],
    })
    h.controller.keepDeletions()
    expect(JSON.parse(h.values.get('chatbox-lan-sync') ?? '{}').kept).toEqual({
      here: ['x', 'copilot:x'],
      there: ['copilot:gone'],
    })
    await h.controller.applyDeletions([...(held?.there ?? []), ...(held?.here ?? []).slice(0, 1)])
    expect(confirmed.at(-1)).toEqual([['x'], ['gone']])
  })

  it('takes decisions kept in the old form for chats only', async () => {
    const storage = new Map([['chatbox-lan-sync', JSON.stringify({ kept: { here: ['x'], there: [] } })]])
    const h = setup({ storage })
    let character = false
    h.client.sync = async () =>
      emptyResult({
        needsConfirmation: { here: ['x'], there: [] },
        characters: part({ needsConfirmation: character ? { here: ['x'], there: [] } : null }),
      })
    await h.controller.start()
    await wait()
    expect(h.state().asking).toBe(false)
    character = true
    h.setActive(false)
    h.setActive(true)
    await wait()
    expect(h.state().asking).toBe(true)
  })

  it('keeps what was held of a kind that a cut run did not reach', async () => {
    const h = setup()
    let result = emptyResult({ characters: part({ needsConfirmation: { here: ['c'], there: [] } }) })
    h.client.sync = async () => result
    await h.controller.start()
    await wait()
    result = emptyResult({ status: 'interrupted', error: 'local', needsConfirmation: { here: ['x'], there: [] } })
    await h.controller.syncNow()
    expect(h.state().held?.here.map((item) => [item.kind, item.chatId])).toEqual([
      ['chat', 'x'],
      ['character', 'c'],
    ])
  })
})

it('syncs after a folder change made here, not after one sync made itself', async () => {
  const own = { type: 'session-folders-changed', folders: [] } as SessionApplicationEvent
  const h = setup({ isOwnWrite: (event) => event === own })
  await h.controller.start()
  await vi.advanceTimersByTimeAsync(0)
  const before = h.runs.total
  await h.events.publish(own)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(h.runs.total).toBe(before)
  await h.events.publish({ type: 'session-folders-changed', folders: [] })
  await vi.advanceTimersByTimeAsync(5_000)
  expect(h.runs.total).toBe(before + 1)
})
