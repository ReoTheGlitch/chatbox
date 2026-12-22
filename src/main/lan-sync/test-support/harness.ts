/** Helpers for the server tests: an in-memory store and a running server on 127.0.0.1. */
import { certificateFingerprint, generateCertificate, type LanSyncCertificate } from '../certificate'
import { type LanSyncAnswer, LanSyncServer, type LanSyncServerOptions, type StoredDevice } from '../server'
import { PinnedClient } from './pinned-client'

let certificate: Promise<LanSyncCertificate> | undefined

export function memoryStorage() {
  let devices: StoredDevice[] = []
  return {
    listDevices: () => devices,
    addDevice: async (device: StoredDevice) => {
      devices = [...devices, device]
    },
    removeDevice: async (id: string) => {
      devices = devices.filter((device) => device.id !== id)
    },
    touchDevice: (id: string, at: number) => {
      const device = devices.find((item) => item.id === id)
      if (device) device.lastSeenAt = at
    },
  }
}

export async function startServer(options: Partial<LanSyncServerOptions> = {}) {
  certificate ??= generateCertificate()
  const used = await certificate
  const storage = memoryStorage()
  const answer: LanSyncAnswer = async (_device, body) => body
  const server = new LanSyncServer({
    storage,
    certificate: used,
    answer,
    hostId: 'test-host',
    hostName: 'Test PC',
    ...options,
  })
  const port = await server.listen(['127.0.0.1'], 0)
  const client = new PinnedClient('127.0.0.1', port, certificateFingerprint(used.cert))
  return { server, storage, client, port }
}

export async function pairDevice(server: LanSyncServer, client: PinnedClient) {
  const response = await client.pair(server.createPairingCode().code)
  if (response.status !== 200) throw new Error(`Pairing failed with ${response.status}`)
  return JSON.parse(response.body) as { token: string; deviceId: string; hostId: string; hostName: string }
}
