/** An in-memory character store that keeps to the port's comments, and devices that have one. */
import type { CopilotDetail } from '@shared/types'
import type {
  CopilotRecovery,
  CopilotSyncApply,
  CopilotSyncRead,
  CopilotSyncRun,
  CopilotSyncStorePort,
  CopilotSyncTransaction,
} from '../../ports/copilot-sync-store'
import { characterBlobKeys, fingerprintCharacter } from '../character-content'
import { parseStoredVersionRecord, type StoredVersionRecord } from '../version-record'
import type { SyncClientOptions } from './client'
import { Device, sha } from './engine.test-support'

/** Stored objects are never changed, only replaced: the engine may rely on that. */
function frozen<T>(value: T): T {
  const copy = structuredClone(value)
  const freeze = (item: unknown) => {
    if (typeof item !== 'object' || item === null) return
    Object.values(item).forEach(freeze)
    Object.freeze(item)
  }
  freeze(copy)
  return copy
}

export interface CharacterImage {
  list: CopilotDetail[]
  marks: Set<string>
  records: Map<string, unknown>
  recovery: CopilotRecovery[]
}

export class MemoryCharacters implements CopilotSyncStorePort {
  /** `list` is what the app keeps under `myCopilots`, `marks` and `records` under `copilot-sync`. */
  items: CopilotDetail[] = []
  marks = new Set<string>()
  records = new Map<string, unknown>()
  recovery: CopilotRecovery[] = []
  readonly editing = new Set<string>()
  unreadable = false
  /** Characters stored while one of their pictures could not be read. */
  readonly broken: string[] = []
  /** Writes made by `apply`, each of which a dying device can stop at. */
  writes = 0
  beforeRun: ((id: string) => unknown) | null = null
  private locked = false
  private saved = 0

  constructor(private readonly device: Device) {}

  private write(change: () => void) {
    const { device } = this
    if (device.dead || device.fuse <= 1) {
      device.dead = true
      throw new Error('killed')
    }
    device.fuse -= 1
    this.writes += 1
    change()
  }

  private read(id: string): CopilotSyncRead {
    const stored = this.records.get(id)
    let record: StoredVersionRecord | null | 'corrupt' = null
    if (stored !== undefined) {
      const parsed = parseStoredVersionRecord(stored)
      record = parsed.ok ? parsed.record : 'corrupt'
    }
    const copilot = this.get(id)
    if (copilot) return { copilotId: id, record, state: 'present', copilot }
    return { copilotId: id, record, state: this.marks.has(id) ? 'deleted' : 'missing', copilot: null }
  }

  list(): Promise<CopilotSyncRead[]> {
    if (this.unreadable) return Promise.reject(new Error('the list cannot be read'))
    const ids = new Set([...this.items.map((copilot) => copilot.id), ...this.records.keys()])
    return Promise.resolve([...ids].map((id) => this.read(id)))
  }

  async run<T>(id: string, work: (transaction: CopilotSyncTransaction) => Promise<T>): Promise<CopilotSyncRun<T>> {
    await this.beforeRun?.(id)
    if (this.editing.has(id)) return { status: 'busy', reason: 'editing' }
    if (this.unreadable) throw new Error('the list cannot be read')
    if (this.locked) throw new Error('nested run')
    this.locked = true
    try {
      const transaction: CopilotSyncTransaction = {
        read: () => Promise.resolve(this.read(id)),
        apply: (request) => this.apply(id, request),
      }
      return { status: 'done', value: await work(transaction) }
    } finally {
      this.locked = false
    }
  }

  // biome-ignore lint/suspicious/useAwait: a throw has to reject, as in a real store
  private async apply(id: string, { change, record, saveRecovery }: CopilotSyncApply): Promise<void> {
    const parsed = parseStoredVersionRecord(record)
    if (!parsed.ok) throw new Error(`invalid version record: ${parsed.reason}`)
    const current = this.get(id)
    if (saveRecovery && current) {
      this.write(() => {
        const entry = { id: `r${++this.saved}`, copilotId: id, name: current.name, ...saveRecovery, copilot: current }
        this.recovery.push(entry)
      })
    }
    if (change.kind === 'replace') {
      if (change.copilot.id !== id) throw new Error('wrong character')
      const stored = frozen(change.copilot)
      if (characterBlobKeys(stored).some((key) => !this.device.blobs.files.has(key))) this.broken.push(id)
      this.write(() => this.put(stored))
    } else if (change.kind === 'delete' && current) {
      this.write(() => {
        this.items = this.items.filter((copilot) => copilot.id !== id)
      })
    }
    this.write(() => {
      this.records.set(id, structuredClone(parsed.record))
      if (change.kind === 'delete') this.marks.add(id)
      // A mark left beside a character that is here would turn a later loss into a deletion.
      else if (change.kind === 'replace' || current) this.marks.delete(id)
    })
  }

  private put(copilot: CopilotDetail) {
    this.items = this.items.some((other) => other.id === copilot.id)
      ? this.items.map((other) => (other.id === copilot.id ? copilot : other))
      : [copilot, ...this.items]
  }

  get(id: string): CopilotDetail | undefined {
    return this.items.find((copilot) => copilot.id === id)
  }

  /** A normal save by the app. */
  save(copilot: CopilotDetail) {
    this.put(frozen(copilot))
  }

  edit(id: string, change: (copilot: CopilotDetail) => void) {
    const current = this.get(id)
    if (!current) throw new Error(`no character ${id}`)
    const next = structuredClone(current)
    change(next)
    this.save(next)
  }

  remove(id: string) {
    this.lose(id)
    this.marks.add(id)
  }

  /** Gone from the list without a deletion mark, as damage would. */
  lose(id: string) {
    this.items = this.items.filter((copilot) => copilot.id !== id)
  }

  /** A backup import: every version is forgotten, then the list is replaced. */
  importBackup(list: CopilotDetail[]) {
    const ids = new Set([...this.records.keys(), ...this.items.map((c) => c.id), ...list.map((c) => c.id)])
    for (const id of ids) this.records.set(id, { format: 1, reset: true })
    for (const copilot of [...this.items, ...list]) this.marks.delete(copilot.id)
    this.items = list.map(frozen)
  }

  image(): CharacterImage {
    return structuredClone({ list: this.items, marks: this.marks, records: this.records, recovery: this.recovery })
  }

  restore(image: CharacterImage) {
    const { list, marks, records, recovery } = structuredClone(image)
    this.items = list.map(frozen)
    this.marks = marks
    this.records = records
    this.recovery = recovery
  }

  /** Id to fingerprint, by what the pictures' files really hold. */
  view(): Record<string, string> {
    const view: Record<string, string> = {}
    for (const copilot of [...this.items].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const result = fingerprintCharacter(copilot, (key) => {
        const value = this.device.blobs.files.get(key)
        return value === undefined ? undefined : sha(value)
      })
      view[copilot.id] = result.ok ? result.fingerprint : result.reason
    }
    return view
  }
}

export function characterDevice(name: string, options: Partial<SyncClientOptions> = {}) {
  const extra: Partial<SyncClientOptions> = { ...options }
  const device = new Device(name, extra)
  const people = new MemoryCharacters(device)
  extra.characters = people
  return { device, people }
}

export type CharacterDevice = ReturnType<typeof characterDevice>

export const character = (id: string, prompt: string, extra: Partial<CopilotDetail> = {}): CopilotDetail => ({
  id,
  name: `character ${id}`,
  prompt,
  ...extra,
})
