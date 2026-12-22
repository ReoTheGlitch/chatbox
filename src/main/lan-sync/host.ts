import { randomBytes } from 'node:crypto'
import os from 'node:os'
import { encodePairingText, limitPairingName, PAIRING_MAX_HOSTS } from '../../shared/lan-sync/pairing-text'
import { LAN_SYNC_PORT, LAN_SYNC_PORT_COUNT } from '../../shared/lan-sync/protocol'
import type { LanSyncHostError, LanSyncHostState, LanSyncHostStatus, LanSyncPairing } from '../../shared/lan-sync/types'
import { listLanAddresses } from './addresses'
import { certificateFingerprint, generateCertificate } from './certificate'
import { type Advertise, type Advertisement, createAdvertiser } from './mdns'
import { type LanSyncAnswer, LanSyncServer, type LanSyncServerLimits, type LanSyncStorage } from './server'
import { type KeyProtector, type LanSyncPersistedState, LanSyncStateStore } from './state-store'

export interface LanSyncHostOptions {
  /** The state file, for example in userData. */
  file: string
  protector?: KeyProtector
  hostName: string
  answer: LanSyncAnswer
  canAnswer?: () => boolean
  onStateChange?: (state: LanSyncHostState) => void
  /** Addresses to listen on, the most likely one first. */
  getAddresses?: () => string[]
  advertise?: Advertise
  ports?: number[]
  networkPollMs?: number
  limits?: Partial<LanSyncServerLimits>
  now?: () => number
}

const DEFAULT_PORTS = Array.from({ length: LAN_SYNC_PORT_COUNT }, (_, index) => LAN_SYNC_PORT + index)
/** "Last seen" is saved at most this often for each phone. */
const LAST_SEEN_SAVE_MS = 60_000

/** Turns sync on and off: identity, saved devices, listener, network changes and mDNS. */
export class LanSyncHost {
  private readonly store: LanSyncStateStore
  private readonly getAddresses: () => string[]
  private readonly advertise: Advertise
  private readonly ports: number[]
  private readonly now: () => number
  private data: LanSyncPersistedState | null = null
  private server: LanSyncServer | null = null
  private advertisements: Advertisement[] = []
  private status: LanSyncHostStatus = 'off'
  private error: LanSyncHostError | undefined
  private poll: NodeJS.Timeout | undefined
  private tasks: Promise<unknown> = Promise.resolve()
  private disposed = false
  private readonly lastSeenSaved = new Map<string, number>()

  constructor(private readonly options: LanSyncHostOptions) {
    this.store = new LanSyncStateStore(options.file, options.protector)
    this.getAddresses = options.getAddresses ?? (() => listLanAddresses(os.networkInterfaces()))
    this.advertise = options.advertise ?? createAdvertiser()
    this.ports = options.ports ?? DEFAULT_PORTS
    this.now = options.now ?? Date.now
  }

  /** Whether the owner has turned sync on, whatever the listener's state is. */
  get isEnabled(): boolean {
    return this.data?.enabled === true
  }

  getState(): LanSyncHostState {
    return {
      enabled: this.isEnabled,
      status: this.status,
      ...(this.error ? { error: this.error } : {}),
      ...(this.status === 'listening' && this.server ? { port: this.server.port } : {}),
      addresses: this.status === 'listening' && this.server ? this.sorted(this.server.addresses) : [],
      devices: (this.data?.devices ?? []).map(({ id, name, pairedAt, lastSeenAt }) => ({
        id,
        name,
        pairedAt,
        lastSeenAt,
      })),
    }
  }

  /** Reads the saved state and starts listening if sync was on. Creates nothing otherwise. */
  init(): Promise<void> {
    return this.run(async () => {
      const loaded = await this.store.load()
      if (loaded.kind === 'damaged') {
        this.error = 'failed'
        this.changed()
        return
      }
      if (loaded.kind === 'ok') this.data = loaded.state
      if (this.data?.enabled) await this.start()
    })
  }

  setEnabled(enabled: boolean): Promise<LanSyncHostState> {
    return this.run(async () => {
      if (enabled) {
        if (!this.data) {
          this.data = {
            enabled: true,
            hostId: randomBytes(16).toString('base64url'),
            port: 0,
            certificate: await generateCertificate(),
            devices: [],
          }
        }
        this.data.enabled = true
        await this.store.save(this.data)
        if (this.status !== 'listening') await this.start()
      } else {
        await this.stop()
        if (this.data) {
          this.data.enabled = false
          await this.store.save(this.data)
        }
        this.error = undefined
        this.changed()
      }
      return this.getState()
    })
  }

  createPairing(): Promise<LanSyncPairing> {
    return this.run(async () => {
      if (this.status !== 'listening' || !this.server || !this.data) throw new Error('LAN sync is not listening')
      const { code, expiresAt } = this.server.createPairingCode()
      const text = encodePairingText({
        v: 1,
        id: this.data.hostId,
        name: limitPairingName(this.options.hostName),
        hosts: this.sorted(this.server.addresses).slice(0, PAIRING_MAX_HOSTS),
        port: this.server.port,
        fp: certificateFingerprint(this.data.certificate.cert),
        code,
      })
      return { text, expiresAt }
    })
  }

  cancelPairing(): void {
    this.server?.cancelPairingCode()
  }

  revokeDevice(deviceId: string): Promise<void> {
    return this.run(async () => {
      if (this.server) await this.server.revokeDevice(deviceId)
      else {
        await this.storage().removeDevice(deviceId)
        this.changed()
      }
    })
  }

  /** For app quit: closes sockets at once, without waiting for queued work. */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.stop()
    await this.store.flush()
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tasks.then(task)
    this.tasks = result.catch(() => {})
    return result
  }

  private sorted(addresses: string[]): string[] {
    const order = this.getAddresses()
    return [...addresses].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  }

  private changed(): void {
    this.options.onStateChange?.(this.getState())
  }

  private fail(error: LanSyncHostError): void {
    this.status = 'error'
    this.error = error
    this.changed()
  }

  private storage(): LanSyncStorage {
    const save = async () => {
      if (this.data) await this.store.save(this.data)
    }
    return {
      listDevices: () => this.data?.devices ?? [],
      addDevice: async (device) => {
        if (!this.data) throw new Error('LAN sync is off')
        const previousPort = this.data.port
        this.data.devices = [...this.data.devices, device]
        // The phone is told this port, so it is the one to keep.
        this.data.port = this.server?.port ?? previousPort
        try {
          await save()
        } catch (error) {
          // Only the new phone: another may have been removed while this was being saved.
          this.data.devices = this.data.devices.filter((item) => item.id !== device.id)
          this.data.port = previousPort
          throw error
        }
      },
      removeDevice: async (deviceId) => {
        if (!this.data) return
        this.data.devices = this.data.devices.filter((device) => device.id !== deviceId)
        await save()
      },
      touchDevice: (deviceId, at) => {
        const device = this.data?.devices.find((item) => item.id === deviceId)
        if (!device) return
        device.lastSeenAt = at
        if (at - (this.lastSeenSaved.get(deviceId) ?? 0) >= LAST_SEEN_SAVE_MS) {
          this.lastSeenSaved.set(deviceId, at)
          save().catch(() => {})
        }
        this.changed()
      },
    }
  }

  private async start(): Promise<void> {
    if (this.disposed || !this.data) return
    this.startPolling()
    this.status = 'starting'
    this.error = undefined
    this.changed()
    try {
      this.server ??= new LanSyncServer({
        storage: this.storage(),
        certificate: this.data.certificate,
        answer: this.options.answer,
        canAnswer: this.options.canAnswer,
        hostId: this.data.hostId,
        hostName: limitPairingName(this.options.hostName),
        onDevicesChanged: () => this.changed(),
        limits: this.options.limits,
        now: this.now,
      })
      await this.listen(this.server)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      this.fail(code === 'EADDRINUSE' ? 'port-in-use' : code === 'EADDRNOTAVAIL' ? 'no-network' : 'failed')
      return
    }
    // Quit may have happened while listening.
    if (this.disposed) {
      await this.stop()
      return
    }
    this.status = 'listening'
    this.startAdvertising()
    this.changed()
  }

  /** The kept port first, then the others of the range. */
  private async listen(server: LanSyncServer): Promise<void> {
    if (!this.data) return
    const addresses = this.getAddresses()
    if (addresses.length === 0) throw Object.assign(new Error('No network'), { code: 'EADDRNOTAVAIL' })
    const kept = this.data.port
    const candidates = kept ? [kept, ...this.ports.filter((port) => port !== kept)] : this.ports
    let lastError: unknown
    for (const port of candidates) {
      try {
        const chosen = await server.listen(addresses, port)
        // With paired devices the kept port stays, so a passing conflict does not move it for good.
        if (chosen !== kept && (this.data.devices.length === 0 || !kept)) {
          this.data.port = chosen
          await this.store.save(this.data)
        }
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
        lastError = error
      }
    }
    throw lastError
  }

  private async stop(): Promise<void> {
    clearInterval(this.poll)
    this.poll = undefined
    this.stopAdvertising()
    const server = this.server
    this.server = null
    this.status = 'off'
    await server?.close()
  }

  private startPolling(): void {
    if (this.poll) return
    this.poll = setInterval(() => {
      this.run(() => this.followNetwork()).catch(() => this.fail('failed'))
    }, this.options.networkPollMs ?? 5_000)
    this.poll.unref()
  }

  private async followNetwork(): Promise<void> {
    if (this.disposed || !this.data?.enabled) return
    if (this.status !== 'listening' || !this.server) {
      await this.start()
      return
    }
    const wanted = this.getAddresses()
    const current = this.server.addresses
    if (wanted.length === current.length && wanted.every((address) => current.includes(address))) return
    this.stopAdvertising()
    try {
      await this.server.setAddresses(wanted)
    } catch {
      // The port is taken on a new address: start again, which may pick another port.
      await this.server.close()
    }
    if (this.server.addresses.length === 0) {
      this.fail('no-network')
      return
    }
    this.startAdvertising()
    this.changed()
  }

  private startAdvertising(): void {
    const { server, data } = this
    if (!server || !data) return
    for (const address of server.addresses) {
      try {
        this.advertisements.push(this.advertise({ hostId: data.hostId, port: server.port, address }))
      } catch {
        // Sync works without mDNS.
      }
    }
  }

  private stopAdvertising(): void {
    for (const advertisement of this.advertisements.splice(0)) {
      try {
        advertisement.stop()
      } catch {
        // Nothing to do.
      }
    }
  }
}
