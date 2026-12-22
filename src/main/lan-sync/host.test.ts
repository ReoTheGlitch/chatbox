import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LanSyncHost, type LanSyncHostOptions } from './host'
import type { KeyProtector } from './state-store'
import { PinnedClient } from './test-support/pinned-client'

let directory: string
let file: string
const hosts: LanSyncHost[] = []
const blockers: net.Server[] = []

beforeEach(async () => {
  directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lan-sync-'))
  file = path.join(directory, 'lan-sync.json')
})
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.dispose()))
  for (const blocker of blockers.splice(0)) blocker.close()
  await fs.promises.rm(directory, { recursive: true, force: true })
})

async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => net.createServer())
  const ports = await Promise.all(
    servers.map(
      (server) =>
        new Promise<number>((resolve) =>
          server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port))
        )
    )
  )
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  return ports
}

function block(port: number): Promise<net.Server> {
  const server = net.createServer()
  blockers.push(server)
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)))
}

const advertise = vi.fn(() => ({ stop: vi.fn() }))

function createHost(options: Partial<LanSyncHostOptions> = {}): LanSyncHost {
  const host = new LanSyncHost({
    file,
    hostName: 'Test PC',
    answer: async (_device, body) => body,
    getAddresses: () => ['127.0.0.1'],
    advertise,
    ...options,
  })
  hosts.push(host)
  return host
}

async function pair(host: LanSyncHost) {
  const { text } = await host.createPairing()
  const { client, code, hostId } = PinnedClient.fromPairingText(text)
  const response = await client.pair(code)
  expect(response.status).toBe(200)
  return { client, hostId, token: JSON.parse(response.body).token as string }
}

const protector: KeyProtector = {
  isAvailable: () => true,
  encrypt: (text) => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x5a)),
  decrypt: (data) => Buffer.from([...data].map((byte) => byte ^ 0x5a)).toString(),
}

describe('LanSyncHost', () => {
  it('creates nothing until sync is turned on', async () => {
    advertise.mockClear()
    const host = createHost()
    await host.init()
    expect(host.getState()).toEqual({ enabled: false, status: 'off', addresses: [], devices: [] })
    await host.setEnabled(false)
    await expect(host.createPairing()).rejects.toThrow()
    expect(fs.existsSync(file)).toBe(false)
    expect(advertise).not.toHaveBeenCalled()
  })

  it('keeps identity, port and devices across a restart', async () => {
    const ports = await freePorts(2)
    const first = createHost({ ports, protector })
    await first.init()
    const state = await first.setEnabled(true)
    expect(state).toMatchObject({ enabled: true, status: 'listening', port: ports[0], addresses: ['127.0.0.1'] })
    const paired = await pair(first)
    await first.dispose()
    await expect(paired.client.ping(paired.token)).rejects.toThrow()

    const saved = await fs.promises.readFile(file, 'utf8')
    expect(saved).not.toContain('PRIVATE KEY')
    expect(saved).not.toContain(paired.token)
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(directory)).toEqual(['lan-sync.json'])

    const second = createHost({ ports, protector })
    await second.init()
    expect(second.getState()).toMatchObject({ status: 'listening', port: ports[0] })
    expect(second.getState().devices).toMatchObject([{ name: 'Test phone' }])
    // The same client still pins the same certificate.
    expect((await paired.client.ping(paired.token)).status).toBe(200)
    expect(second.getState().devices[0].lastSeenAt).not.toBeNull()
  })

  it('tells two phones of one model apart and saves when each was last seen', async () => {
    const host = createHost({ ports: await freePorts(1) })
    await host.init()
    await host.setEnabled(true)
    const one = await pair(host)
    const two = await pair(host)
    expect(host.getState().devices.map((device) => device.name)).toEqual(['Test phone', 'Test phone (2)'])
    // One right after the other: the first must not use up the second's save.
    await one.client.ping(one.token)
    await two.client.ping(two.token)
    await host.dispose()
    const saved = JSON.parse(await fs.promises.readFile(file, 'utf8')).devices
    expect(saved.map((device: { lastSeenAt: number | null }) => typeof device.lastSeenAt)).toEqual(['number', 'number'])
  })

  it('stops listening when turned off and keeps the pairing for later', async () => {
    const host = createHost({ ports: await freePorts(1) })
    await host.init()
    await host.setEnabled(true)
    const paired = await pair(host)
    expect((await host.setEnabled(false)).status).toBe('off')
    await expect(paired.client.ping(paired.token)).rejects.toThrow()
    await host.setEnabled(true)
    expect((await paired.client.ping(paired.token)).status).toBe(200)
    await host.revokeDevice(host.getState().devices[0].id)
    expect((await paired.client.ping(paired.token)).status).toBe(401)
    expect(host.getState().devices).toEqual([])
  })

  it.each([
    ['not JSON', '{"version":1,'],
    ['the wrong shape', '{"version":1,"enabled":true}'],
    ['a key that does not parse', ''],
  ])('treats a state file with %s as sync off and starts again', async (_name, content) => {
    const ports = await freePorts(1)
    const first = createHost({ ports })
    await first.init()
    await first.setEnabled(true)
    const paired = await pair(first)
    await first.dispose()
    const good = JSON.parse(await fs.promises.readFile(file, 'utf8'))
    await fs.promises.writeFile(file, content || JSON.stringify({ ...good, key: { protection: 'none', data: 'no' } }))

    const second = createHost({ ports })
    await second.init()
    expect(second.getState()).toMatchObject({ enabled: false, status: 'off', error: 'failed', devices: [] })
    await second.setEnabled(true)
    expect(second.getState()).toMatchObject({ status: 'listening', devices: [] })
    await expect(paired.client.ping(paired.token)).rejects.toThrow(/pin/)
  })

  it('takes the next free port, and returns to the paired one later', async () => {
    const ports = await freePorts(3)
    const blocker = await block(ports[0])
    const first = createHost({ ports })
    await first.init()
    expect((await first.setEnabled(true)).port).toBe(ports[1])
    await pair(first)
    await first.dispose()
    blocker.close()

    const temporary = await block(ports[1])
    const second = createHost({ ports })
    await second.init()
    expect(second.getState().port).toBe(ports[0])
    await second.dispose()
    temporary.close()

    const third = createHost({ ports })
    await third.init()
    expect(third.getState().port).toBe(ports[1])
  })

  it('reports port-in-use and recovers when a port frees', async () => {
    const ports = await freePorts(1)
    const blocker = await block(ports[0])
    const states: string[] = []
    const host = createHost({
      ports,
      networkPollMs: 50,
      onStateChange: (state) => states.push(state.error ?? state.status),
    })
    await host.init()
    expect(await host.setEnabled(true)).toMatchObject({ enabled: true, status: 'error', error: 'port-in-use' })
    expect(states).toContain('port-in-use')
    blocker.close()
    await vi.waitFor(() => expect(host.getState().status).toBe('listening'))
  })

  it('follows network changes and advertises what it listens on', async () => {
    let addresses: string[] = []
    const stops: ReturnType<typeof vi.fn>[] = []
    const spy = vi.fn(() => {
      const stop = vi.fn()
      stops.push(stop)
      return { stop }
    })
    const host = createHost({
      ports: await freePorts(1),
      getAddresses: () => addresses,
      advertise: spy,
      networkPollMs: 50,
    })
    await host.init()
    expect(await host.setEnabled(true)).toMatchObject({ status: 'error', error: 'no-network' })
    addresses = ['127.0.0.1']
    await vi.waitFor(() => expect(host.getState().status).toBe('listening'))
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ address: '127.0.0.1' }))
    const paired = await pair(host)

    addresses = ['127.0.0.2', '127.0.0.1']
    await vi.waitFor(() => expect(host.getState().addresses).toEqual(['127.0.0.2', '127.0.0.1']))
    const second = new PinnedClient('127.0.0.2', paired.client.port, paired.client.fp)
    expect((await second.ping(paired.token)).status).toBe(200)

    addresses = ['127.0.0.2']
    await vi.waitFor(() => expect(host.getState().addresses).toEqual(['127.0.0.2']))
    await expect(paired.client.ping(paired.token)).rejects.toThrow()

    addresses = []
    await vi.waitFor(() => expect(host.getState().error).toBe('no-network'))
    expect(stops.every((stop) => stop.mock.calls.length === 1)).toBe(true)
  })

  it('works when advertising fails', async () => {
    const host = createHost({
      ports: await freePorts(1),
      advertise: () => {
        throw new Error('no multicast')
      },
    })
    await host.init()
    expect((await host.setEnabled(true)).status).toBe('listening')
    const paired = await pair(host)
    expect((await paired.client.sync(paired.token, 'x')).body).toBe('x')
  })

  it('uses port 41789 first and a short name in the pairing text', async () => {
    const host = createHost({ hostName: 'n'.repeat(100) })
    await host.init()
    const state = await host.setEnabled(true)
    expect(state.port).toBeGreaterThanOrEqual(41789)
    expect(state.port).toBeLessThan(41799)
    const { text, expiresAt } = await host.createPairing()
    expect(text.length).toBeLessThanOrEqual(1024)
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(5 * 60_000)
    const { client, code } = PinnedClient.fromPairingText(text)
    host.cancelPairing()
    expect((await client.pair(code)).status).toBe(410)
  })
})
