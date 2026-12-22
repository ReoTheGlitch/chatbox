import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createSecureContext } from 'node:tls'
import type { LanSyncCertificate } from './certificate'
import type { StoredDevice } from './server'

/** Encrypts the private key with a key of the operating system (Electron safeStorage). */
export interface KeyProtector {
  isAvailable(): boolean
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
}

export interface LanSyncPersistedState {
  enabled: boolean
  hostId: string
  port: number
  certificate: LanSyncCertificate
  devices: StoredDevice[]
}

export type LoadResult = { kind: 'none' } | { kind: 'damaged' } | { kind: 'ok'; state: LanSyncPersistedState }

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function isDevice(value: unknown): value is StoredDevice {
  const device = value as StoredDevice | null
  return (
    !!device &&
    isString(device.id) &&
    typeof device.name === 'string' &&
    isString(device.tokenHash) &&
    isTime(device.pairedAt) &&
    (device.lastSeenAt === null || isTime(device.lastSeenAt))
  )
}

/** The sync state has its own file, so that it is not part of settings backups. */
export class LanSyncStateStore {
  private writes: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly file: string,
    private readonly protector?: KeyProtector
  ) {}

  async load(): Promise<LoadResult> {
    let text: string
    try {
      text = await fs.promises.readFile(this.file, 'utf8')
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'damaged' }
    }
    try {
      const data = JSON.parse(text)
      const { version, enabled, hostId, port, certificate, key, devices } = data
      if (
        version !== 1 ||
        typeof enabled !== 'boolean' ||
        !isString(hostId) ||
        !Number.isInteger(port) ||
        port < 0 ||
        port > 65535 ||
        !isString(certificate) ||
        !isString(key?.data) ||
        (key.protection !== 'os' && key.protection !== 'none') ||
        !Array.isArray(devices) ||
        !devices.every(isDevice)
      ) {
        return { kind: 'damaged' }
      }
      let pem: string = key.data
      if (key.protection === 'os') {
        if (!this.protector?.isAvailable()) return { kind: 'damaged' }
        pem = this.protector.decrypt(Buffer.from(key.data, 'base64'))
      }
      createSecureContext({ cert: certificate, key: pem })
      return { kind: 'ok', state: { enabled, hostId, port, certificate: { cert: certificate, key: pem }, devices } }
    } catch {
      return { kind: 'damaged' }
    }
  }

  /** Writes to a temporary file and renames it over the old one. Saves happen in call order. */
  save(state: LanSyncPersistedState): Promise<void> {
    const key = this.protector?.isAvailable()
      ? { protection: 'os', data: this.protector.encrypt(state.certificate.key).toString('base64') }
      : { protection: 'none', data: state.certificate.key }
    const text = JSON.stringify({
      version: 1,
      enabled: state.enabled,
      hostId: state.hostId,
      port: state.port,
      certificate: state.certificate.cert,
      key,
      devices: state.devices,
    })
    const write = this.writes.then(async () => {
      const temp = `${this.file}.${randomUUID()}.tmp`
      try {
        await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
        const handle = await fs.promises.open(temp, 'w', 0o600)
        try {
          await handle.writeFile(text, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
        await fs.promises.rename(temp, this.file)
      } catch (error) {
        await fs.promises.rm(temp, { force: true })
        throw error
      }
    })
    this.writes = write.catch(() => {})
    return write
  }

  /** Waits for the saves made so far. */
  async flush(): Promise<void> {
    await this.writes
  }
}
