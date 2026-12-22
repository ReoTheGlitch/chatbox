/**
 * The phone's side: pairing, when to sync, and what to tell the user. Rules: a sync never overlaps
 * another, automatic runs fail quietly with growing delays, nothing new is sent in the background, and
 * many deletions are only applied when the user says so.
 */
import type { SessionApplicationEvent, SessionEventBus } from '@chatbox/core/application/session'
import type { SyncClient, SyncProgress, SyncResult, SyncSend } from '@chatbox/core/sync/engine'
import type { AndroidLanSyncPlugin, LanSyncErrorCode } from '@/platform/android_lan_sync'
import type { CharacterChangeListener } from '@/stores/memoryRuntime'
import type {
  HeldChat,
  HeldDeletions,
  LanSyncClientState,
  LanSyncStore,
  PairProblem,
  SyncCounts,
  SyncProblem,
  SyncSummary,
} from './lan-sync-store'
import { copilotEditorId } from './open-editors'
import type { LanSyncPrefsStore } from './prefs'

export const CHANGE_DEBOUNCE_MS = 4_000
export const RETRY_DELAYS_MS = [30_000, 120_000, 300_000, 900_000]
/** Titles asked from the PC for the deletion question. */
const MAX_TITLES_FROM_PC = 50
/** How often the screen hears of a transfer under way. */
export const PROGRESS_INTERVAL_MS = 250

export interface LanSyncClientControllerOptions {
  plugin: AndroidLanSyncPlugin
  createClient: () => Promise<SyncClient>
  /** The title of a chat on this phone, or null. */
  chatName: (chatId: string) => Promise<string | null>
  /** The name of a character on this phone, or null. */
  characterName?: (characterId: string) => Promise<string | null>
  /** Changes the user made to the characters; what sync writes is not reported. */
  characterChanges?: { subscribe(listener: CharacterChangeListener): () => void }
  events: Pick<SessionEventBus, 'subscribe'>
  /** Events of what folder sync wrote itself, which must not start another sync. */
  isOwnWrite?: (event: SessionApplicationEvent) => boolean
  lifecycle: { isActive(): boolean; subscribe(listener: (active: boolean) => void): () => void }
  deviceName: () => Promise<string>
  prefs: LanSyncPrefsStore
  store: LanSyncStore
  now?: () => number
  debounceMs?: number
  retryDelaysMs?: readonly number[]
}

export interface LanSyncClientController {
  start(): Promise<void>
  stop(): void
  syncNow(): Promise<void>
  /** Something changed chats without a session event, such as a restored copy. */
  notifyChange(): void
  /** Opens the camera. Null if the user went back; problems go to the store. */
  scan(): Promise<string | null>
  pair(text: string): Promise<boolean>
  unpair(): Promise<void>
  setAutoSync(on: boolean): void
  /** Applies exactly the deletions that were shown. */
  applyDeletions(shown: readonly HeldChat[]): Promise<void>
  keepDeletions(): void
  reviewDeletions(): void
}

const REJECTS: Partial<Record<LanSyncErrorCode, SyncProblem>> = {
  NOT_PAIRED: 'not-paired',
  UNREACHABLE: 'unreachable',
  WRONG_CERTIFICATE: 'wrong-certificate',
  TIMEOUT: 'timeout',
}

const STATUSES: Record<number, SyncProblem> = { 401: 'unpaired', 413: 'too-large', 503: 'unavailable' }

const PAIR_PROBLEMS: readonly PairProblem[] = [
  'BAD_TEXT',
  'BAD_CODE',
  'EXPIRED',
  'UNREACHABLE',
  'WRONG_CERTIFICATE',
  'CAMERA_DENIED',
]

/** How a chat or a character is named in the settings of this device, which hold both. */
const prefKey = ({ kind, chatId }: Pick<HeldChat, 'kind' | 'chatId'>): string =>
  kind === 'character' ? copilotEditorId(chatId) : chatId

type Confirmed = Record<HeldChat['kind'], readonly string[]>

const nothingConfirmed: Confirmed = { chat: [], character: [] }

const pairProblem = (error: unknown): PairProblem => {
  const code = (error as { code?: unknown } | null)?.code
  return PAIR_PROBLEMS.find((known) => known === code) ?? 'FAILED'
}

export function createLanSyncClientController(options: LanSyncClientControllerOptions): LanSyncClientController {
  const { plugin, prefs, store, lifecycle } = options
  const now = options.now ?? Date.now
  const debounceMs = options.debounceMs ?? CHANGE_DEBOUNCE_MS
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS

  let client: Promise<SyncClient> | null = null
  let running: Promise<void> | null = null
  let dirty = false
  let active = lifecycle.isActive()
  let stopped = false
  let failures = 0
  /** Runs in a row that left a chat without one of its files. */
  let fileFailures = 0
  /** Raised by pairing and unpairing: the outcome of an older run is then ignored. */
  let pairingGeneration = 0
  let debounce: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  /** Unlike `retry`, a change on the phone does not wait for it. */
  let fileRetry: ReturnType<typeof setTimeout> | undefined
  let progressTimer: ReturnType<typeof setTimeout> | undefined
  let progressShownAt = Number.NEGATIVE_INFINITY
  let latestProgress: SyncProgress | null = null
  let subscriptions: Array<() => void> = []

  const state = () => store.getState().client
  const update = (patch: Partial<LanSyncClientState>) =>
    store.setState((current) => ({ client: { ...current.client, ...patch } }))

  const automaticAllowed = () => !stopped && active && state().paired && state().autoSync && !state().revoked

  function clearTimers(): void {
    clearTimeout(debounce)
    clearTimeout(retry)
    clearTimeout(fileRetry)
    debounce = undefined
    retry = undefined
    fileRetry = undefined
  }

  function showProgress(): void {
    progressTimer = undefined
    progressShownAt = now()
    update({ progress: latestProgress })
  }

  function reportProgress(progress: SyncProgress): void {
    latestProgress = { files: progress.files, chars: progress.chars }
    if (progressTimer !== undefined) return
    const wait = progressShownAt + PROGRESS_INTERVAL_MS - now()
    if (wait <= 0) showProgress()
    else progressTimer = setTimeout(showProgress, wait)
  }

  function clearProgress(): void {
    clearTimeout(progressTimer)
    progressTimer = undefined
    progressShownAt = Number.NEGATIVE_INFINITY
    update({ progress: null })
  }

  /** A change on this phone: sync once it has been quiet for a moment. */
  function changed(): void {
    if (running) {
      dirty = true
      return
    }
    // After a failure the retry timer decides when to try again.
    if (!automaticAllowed() || retry !== undefined) return
    clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = undefined
      automatic()
    }, debounceMs)
  }

  /** Start, return to the foreground, debounce or retry: sync at once. */
  function automatic(): void {
    if (!automaticAllowed()) return
    if (running) {
      dirty = true
      return
    }
    void run(nothingConfirmed)
  }

  async function run(confirmed: Confirmed): Promise<void> {
    while (running) await running
    if (!state().paired) return
    clearTimers()
    dirty = false
    const current = once(confirmed, pairingGeneration)
      .catch(() => {
        update({ problem: 'failed' })
      })
      .finally(() => {
        running = null
        clearProgress()
        update({ running: false })
        if (dirty) changed()
      })
    running = current
    update({ running: true })
    await current
  }

  async function once(confirmed: Confirmed, generation: number): Promise<void> {
    // Cast: it is set inside `send`, which the compiler does not follow.
    let problem = null as SyncProblem | null
    let interrupted = false
    let version: Record<string, unknown> = {}
    const send: SyncSend = async (request) => {
      if (generation !== pairingGeneration) throw new Error('No longer paired')
      // Writes already under way finish; only the next request is held back.
      if (!active) {
        interrupted = true
        throw new Error('In the background')
      }
      const { protocol, fingerprint } = request as Record<string, unknown>
      version = { protocol, fingerprint }
      let response: { status: number; body: string }
      try {
        response = await plugin.request({ body: JSON.stringify(request) })
      } catch (error) {
        problem = REJECTS[(error as { code?: LanSyncErrorCode }).code ?? 'FAILED'] ?? 'failed'
        throw error
      }
      if (response.status !== 200) {
        problem = STATUSES[response.status] ?? 'failed'
        throw new Error('Refused')
      }
      try {
        return JSON.parse(response.body)
      } catch (error) {
        problem = 'invalid-response'
        throw error
      }
    }

    client ??= options.createClient()
    const result = await (await client).sync(send, {
      confirmedDeletions: confirmed.chat,
      confirmedCharacterDeletions: confirmed.character,
      onProgress: (progress) => {
        if (generation === pairingGeneration) reportProgress(progress)
      },
    })
    if (generation !== pairingGeneration) return

    if (result.status === 'incompatible') problem = 'incompatible'
    else if (result.status === 'interrupted') problem ??= result.error === 'transport' ? 'failed' : result.error
    // Stopped by going to the background: not a failure. The return to the foreground syncs again.
    if (interrupted) problem = null

    if (result.status === 'complete' || changedSomething(result)) update({ lastSync: await summarise(result) })
    await holdDeletions(result, send, () => version)
    if (generation !== pairingGeneration) return
    update({ problem })

    if (problem === 'unpaired') {
      prefs.write({ revoked: true })
      update({ revoked: true })
      clearTimers()
      return
    }
    if (problem === 'not-paired') {
      update({ paired: false })
      return
    }
    if (!problem) {
      failures = 0
      // A file that did not arrive: nothing on this phone will change, so ask again later.
      const skipped = [...result.skipped, ...result.characters.skipped]
      if (!skipped.some((skip) => skip.reason === 'attachments')) fileFailures = 0
      else if (automaticAllowed()) {
        fileRetry = setTimeout(() => {
          fileRetry = undefined
          automatic()
        }, delayAfter(fileFailures++))
      }
      return
    }
    const delay = delayAfter(failures)
    failures += 1
    dirty = false
    if (automaticAllowed()) {
      retry = setTimeout(() => {
        retry = undefined
        automatic()
      }, delay)
    }
  }

  const delayAfter = (count: number) => retryDelays[Math.min(count, retryDelays.length - 1)]

  const changedSomething = (result: SyncResult) =>
    !!(result.folders?.changed || result.folders?.moved) ||
    [result, result.characters].some(
      (part) => part.received.length + part.sent.length + part.deletedHere.length + part.deletedThere.length > 0
    )

  async function counts(kind: HeldChat['kind'], part: SyncResult | SyncResult['characters']): Promise<SyncCounts> {
    const skipped = await Promise.all(
      part.skipped.map(async (skip) => ({ ...skip, name: await knownName(kind, skip.chatId) }))
    )
    return {
      received: part.received.length,
      sent: part.sent.length,
      copies: part.copies.length,
      deletedHere: part.deletedHere.length,
      deletedThere: part.deletedThere.length,
      skipped,
    }
  }

  async function summarise(result: SyncResult): Promise<SyncSummary> {
    return {
      at: now(),
      ...(await counts('chat', result)),
      characters: await counts('character', result.characters),
      ...(result.folders ? { folders: result.folders } : {}),
    }
  }

  async function knownName(kind: HeldChat['kind'], chatId: string): Promise<string | null> {
    const here = kind === 'chat' ? options.chatName(chatId) : options.characterName?.(chatId)
    return (await here) ?? new Map(prefs.read().deletedNames).get(prefKey({ kind, chatId })) ?? null
  }

  /** The PC's title of a chat or name of a character already deleted here. Asking changes nothing there. */
  async function nameFromPc(
    kind: HeldChat['kind'],
    chatId: string,
    send: SyncSend,
    version: object
  ): Promise<string | null> {
    try {
      const answer = (await send({ ...version, type: 'chat', kind, chatId, allowDelete: false, mine: null })) as {
        chats?: { chatId?: unknown; content?: { name?: unknown } | null }[]
      }
      const name = answer.chats?.find((chat) => chat.chatId === chatId)?.content?.name
      return typeof name === 'string' ? name : null
    } catch {
      return null
    }
  }

  async function holdDeletions(result: SyncResult, send: SyncSend, version: () => object): Promise<void> {
    const complete = result.status === 'complete'
    const waiting = { chat: result.needsConfirmation, character: result.characters.needsConfirmation }
    if (!waiting.chat && !waiting.character) {
      // Only a complete run proves that nothing is waiting any more.
      if (complete) {
        prefs.write({ kept: { here: [], there: [] } })
        update({ held: null, asking: false })
      }
      return
    }
    const before = state().held
    const known = new Map([...(before?.here ?? []), ...(before?.there ?? [])].map((chat) => [prefKey(chat), chat.name]))
    let asked = 0
    const named = async (kind: HeldChat['kind'], chatId: string): Promise<HeldChat> => {
      let name = known.get(prefKey({ kind, chatId })) ?? (await knownName(kind, chatId))
      if (name === null && asked++ < MAX_TITLES_FROM_PC) name = await nameFromPc(kind, chatId, send, version())
      return { kind, chatId, name }
    }
    const list: HeldDeletions = { here: [], there: [] }
    for (const kind of ['chat', 'character'] as const) {
      for (const side of ['here', 'there'] as const) {
        const held = waiting[kind]
        if (held) for (const chatId of held[side]) list[side].push(await named(kind, chatId))
        // A run cut short may not have looked at this kind: what was held stays.
        else if (!complete) list[side].push(...(before?.[side].filter((chat) => chat.kind === kind) ?? []))
      }
    }
    const { kept } = prefs.read()
    const decided = new Set([...kept.here, ...kept.there])
    const open = [...list.here, ...list.there].some((chat) => !decided.has(prefKey(chat)))
    update({ held: list, asking: open })
  }

  async function loadPairing(): Promise<void> {
    const native = await plugin.getState()
    update({ paired: native.paired, hostName: native.hostName, lastAddress: native.lastAddress })
  }

  function forget(): void {
    pairingGeneration += 1
    failures = 0
    fileFailures = 0
    clearTimers()
    clearProgress()
    client = null
    prefs.write({ revoked: false, kept: { here: [], there: [] } })
    update({ revoked: false, problem: null, pairProblem: null, lastSync: null, held: null, asking: false })
  }

  return {
    async start() {
      stopped = false
      store.setState({ role: 'client' })
      const saved = prefs.read()
      update({ autoSync: saved.auto, revoked: saved.revoked })
      subscriptions = [
        lifecycle.subscribe((isActive) => {
          if (isActive === active) return
          active = isActive
          if (!active) clearTimers()
          else automatic()
        }),
        options.events.subscribe(async (event) => {
          if (event.type === 'session-will-delete' && event.operation !== 'sync deletion') {
            for (const chatId of event.ids) {
              const name = await options.chatName(chatId)
              if (name !== null) prefs.rememberDeletedName(chatId, name)
            }
            return
          }
          if (options.isOwnWrite?.(event)) return
          // What sync itself writes is reported as `session-synced` or `bySync`, and must not start a sync.
          if (
            event.type === 'session-command-committed' ||
            event.type === 'session-created' ||
            event.type === 'session-folders-changed' ||
            (event.type === 'session-deleted' && !event.bySync)
          ) {
            changed()
          }
        }),
        options.characterChanges?.subscribe((removed) => {
          if (removed) prefs.rememberDeletedName(copilotEditorId(removed.id), removed.name)
          changed()
        }) ?? (() => {}),
      ]
      await loadPairing()
      automatic()
    },
    stop() {
      stopped = true
      clearTimers()
      for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
    },
    async syncNow() {
      failures = 0
      fileFailures = 0
      // A manual run asks again about deletions that were kept.
      prefs.write({ kept: { here: [], there: [] } })
      if (running) return running
      await run(nothingConfirmed)
    },
    notifyChange: changed,
    async scan() {
      update({ pairProblem: null })
      try {
        return (await plugin.scan()).text
      } catch (error) {
        update({ pairProblem: pairProblem(error) })
        return null
      }
    },
    async pair(text) {
      update({ pairing: true, pairProblem: null })
      try {
        const native = await plugin.pair({ text: text.trim(), deviceName: await options.deviceName() })
        forget()
        update({ paired: native.paired, hostName: native.hostName, lastAddress: native.lastAddress })
      } catch (error) {
        update({ pairProblem: pairProblem(error) })
        return false
      } finally {
        update({ pairing: false })
      }
      // Pairing turns automatic sync on again.
      prefs.write({ auto: true })
      update({ autoSync: true })
      void run(nothingConfirmed)
      return true
    },
    async unpair() {
      pairingGeneration += 1
      await plugin.unpair()
      forget()
      update({ paired: false, hostName: undefined, lastAddress: undefined })
    },
    setAutoSync(on) {
      prefs.write({ auto: on })
      update({ autoSync: on })
      if (on) automatic()
      else clearTimers()
    },
    async applyDeletions(shown) {
      update({ asking: false })
      prefs.write({ kept: { here: [], there: [] } })
      const ids = (kind: HeldChat['kind']) => shown.filter((chat) => chat.kind === kind).map((chat) => chat.chatId)
      await run({ chat: ids('chat'), character: ids('character') })
    },
    keepDeletions() {
      const held = state().held
      if (held) {
        prefs.write({
          kept: { here: held.here.map(prefKey), there: held.there.map(prefKey) },
        })
      }
      update({ asking: false })
    },
    reviewDeletions() {
      if (state().held) update({ asking: true })
    },
  }
}
