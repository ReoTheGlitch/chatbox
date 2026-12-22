import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import https from 'node:https'
import type { Socket } from 'node:net'
import {
  LAN_SYNC_ANSWER_TIMEOUT_MS,
  LAN_SYNC_CODE_LIFETIME_MS,
  LAN_SYNC_CODE_MAX_ATTEMPTS,
  LAN_SYNC_MAX_SMALL_BODY_BYTES,
  LAN_SYNC_MAX_SYNC_BODY_BYTES,
} from '../../shared/lan-sync/protocol'
import type { LanSyncCertificate } from './certificate'
import { Gate, RateLimiter } from './limits'

export interface StoredDevice {
  id: string
  name: string
  /** base64url SHA-256 of the token; the token itself is never kept. */
  tokenHash: string
  pairedAt: number
  lastSeenAt: number | null
}

export interface LanSyncStorage {
  listDevices(): readonly StoredDevice[]
  /** Resolves only once the device is saved. */
  addDevice(device: StoredDevice): Promise<void>
  removeDevice(deviceId: string): Promise<void>
  touchDevice(deviceId: string, at: number): void
}

/** Returns the answer of the sync engine, or null when nothing can answer. */
export type LanSyncAnswer = (deviceId: string, body: string, signal: AbortSignal) => Promise<string | null>

export interface LanSyncServerLimits {
  maxSyncBodyBytes: number
  maxSmallBodyBytes: number
  codeLifetimeMs: number
  codeMaxAttempts: number
  answerTimeoutMs: number
  /** How long a sync request waits for the one before it. */
  queueWaitMs: number
  /** Sync requests whose bodies may be held in memory at once. */
  maxSyncRequests: number
  handshakeTimeoutMs: number
  headersTimeoutMs: number
  /** Time for a whole request to arrive. */
  requestTimeoutMs: number
  /** Time for a pairing or ping body to arrive. */
  smallBodyTimeoutMs: number
  idleTimeoutMs: number
  /** How long a refused connection stays open so that the client can read the refusal. */
  lingerMs: number
  maxConnections: number
  maxConnectionsPerAddress: number
  rateWindowMs: number
  pairPerAddress: number
  pairTotal: number
  badTokenPerAddress: number
  maxDevices: number
}

const DEFAULT_LIMITS: LanSyncServerLimits = {
  maxSyncBodyBytes: LAN_SYNC_MAX_SYNC_BODY_BYTES,
  maxSmallBodyBytes: LAN_SYNC_MAX_SMALL_BODY_BYTES,
  codeLifetimeMs: LAN_SYNC_CODE_LIFETIME_MS,
  codeMaxAttempts: LAN_SYNC_CODE_MAX_ATTEMPTS,
  answerTimeoutMs: LAN_SYNC_ANSWER_TIMEOUT_MS,
  queueWaitMs: 15_000,
  maxSyncRequests: 3,
  handshakeTimeoutMs: 10_000,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 5 * 60_000,
  smallBodyTimeoutMs: 10_000,
  idleTimeoutMs: 30_000,
  lingerMs: 1_000,
  maxConnections: 32,
  maxConnectionsPerAddress: 8,
  rateWindowMs: 60_000,
  pairPerAddress: 10,
  pairTotal: 30,
  badTokenPerAddress: 20,
  maxDevices: 16,
}

export interface LanSyncServerOptions {
  storage: LanSyncStorage
  certificate: LanSyncCertificate
  answer: LanSyncAnswer
  /** Checked before a sync body is read. */
  canAnswer?: () => boolean
  hostId: string
  hostName: string
  onDevicesChanged?: () => void
  now?: () => number
  limits?: Partial<LanSyncServerLimits>
}

type Route = '/v1/pair' | '/v1/sync' | '/v1/ping'

interface PairingCode {
  hash: Uint8Array
  expiresAt: number
  wrongAttempts: number
}

const ROUTES: readonly string[] = ['/v1/pair', '/v1/sync', '/v1/ping']
const JSON_TYPE = /^application\/json(\s*;\s*charset=utf-8)?$/i
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/

// Plain Uint8Array copies, because the Node typings of this repository do not accept a Buffer everywhere.
const sha256 = (value: string) => new Uint8Array(createHash('sha256').update(value).digest())

function cleanDeviceName(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  return Array.from(cleaned).slice(0, 64).join('') || 'Phone'
}

/** Phones of one model report the same name, so a later one gets a number. */
function unusedName(name: string, devices: readonly StoredDevice[]): string {
  const used = new Set(devices.map((device) => device.name))
  let candidate = name
  for (let number = 2; used.has(candidate); number++) candidate = `${name} (${number})`
  return candidate
}

export class LanSyncServer {
  private readonly limits: LanSyncServerLimits
  private readonly now: () => number
  private readonly servers = new Map<string, https.Server>()
  private readonly connections = new Map<Socket, string>()
  private readonly active = new Set<{ deviceId: string; controller: AbortController }>()
  private readonly gate = new Gate()
  private readonly pairByAddress: RateLimiter
  private readonly pairOverall: RateLimiter
  private readonly badTokens: RateLimiter
  private code: PairingCode | null = null
  private syncRequests = 0
  private currentPort = 0

  constructor(private readonly options: LanSyncServerOptions) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits }
    this.now = options.now ?? Date.now
    this.pairByAddress = new RateLimiter(this.limits.pairPerAddress, this.limits.rateWindowMs, this.now)
    this.pairOverall = new RateLimiter(this.limits.pairTotal, this.limits.rateWindowMs, this.now)
    this.badTokens = new RateLimiter(this.limits.badTokenPerAddress, this.limits.rateWindowMs, this.now)
  }

  get port(): number {
    return this.currentPort
  }

  get addresses(): string[] {
    return [...this.servers.keys()]
  }

  /**
   * Listens on every address. Throws with code EADDRINUSE when the port is taken on any of them, and
   * EADDRNOTAVAIL when none of them exists. Port 0 picks a free port.
   */
  async listen(addresses: readonly string[], port: number): Promise<number> {
    this.currentPort = port
    try {
      await this.addAddresses(addresses)
    } catch (error) {
      await this.close()
      throw error
    }
    if (this.servers.size === 0) {
      throw Object.assign(new Error('No address to listen on'), { code: 'EADDRNOTAVAIL' })
    }
    return this.currentPort
  }

  /** Follows a network change without disturbing connections on addresses that stay. */
  async setAddresses(addresses: readonly string[]): Promise<void> {
    for (const [address, server] of this.servers) {
      if (addresses.includes(address)) continue
      this.servers.delete(address)
      server.close()
      for (const [socket] of this.connections) {
        if (socket.localAddress === address) socket.destroy()
      }
    }
    await this.addAddresses(addresses.filter((address) => !this.servers.has(address)))
  }

  private async addAddresses(addresses: readonly string[]): Promise<void> {
    for (const address of addresses) {
      const server = this.createServer()
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen({ host: address, port: this.currentPort, exclusive: true }, () => {
            server.off('error', reject)
            resolve()
          })
        })
      } catch (error) {
        server.close()
        if ((error as NodeJS.ErrnoException).code === 'EADDRNOTAVAIL') continue
        throw error
      }
      server.on('error', () => {})
      const bound = server.address()
      if (this.currentPort === 0 && bound && typeof bound === 'object') this.currentPort = bound.port
      this.servers.set(address, server)
    }
  }

  /** Drops every connection and pending request. */
  async close(): Promise<void> {
    this.code = null
    for (const request of this.active) request.controller.abort()
    const closing = [...this.servers.values()].map((server) => new Promise<void>((done) => server.close(() => done())))
    this.servers.clear()
    for (const [socket] of this.connections) socket.destroy()
    this.connections.clear()
    await Promise.all(closing)
  }

  /** A new code replaces any earlier one. */
  createPairingCode(): { code: string; expiresAt: number } {
    const code = randomBytes(16).toString('base64url')
    const expiresAt = this.now() + this.limits.codeLifetimeMs
    this.code = { hash: sha256(code), expiresAt, wrongAttempts: 0 }
    return { code, expiresAt }
  }

  cancelPairingCode(): void {
    this.code = null
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const saved = this.options.storage.removeDevice(deviceId)
    for (const request of this.active) {
      if (request.deviceId === deviceId) request.controller.abort()
    }
    await saved
    this.options.onDevicesChanged?.()
  }

  private createServer(): https.Server {
    const server = https.createServer({
      cert: this.options.certificate.cert,
      key: this.options.certificate.key,
      minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'],
      handshakeTimeout: this.limits.handshakeTimeoutMs,
      connectionsCheckingInterval: Math.min(1_000, this.limits.headersTimeoutMs),
      maxHeaderSize: 8 * 1024,
    })
    server.headersTimeout = this.limits.headersTimeoutMs
    server.requestTimeout = this.limits.requestTimeoutMs
    server.keepAliveTimeout = 5_000
    server.maxHeadersCount = 32
    server.timeout = this.limits.idleTimeoutMs
    server.on('connection', (socket: Socket) => this.admit(socket))
    server.on('request', (req, res) => this.handle(req, res, false))
    // Without this, Node asks for the body before anything has been checked.
    server.on('checkContinue', (req, res) => this.handle(req, res, true))
    server.on('clientError', (_error, socket) => socket.destroy())
    server.on('tlsClientError', (_error, socket) => socket.destroy())
    return server
  }

  private admit(socket: Socket): void {
    const address = socket.remoteAddress ?? ''
    let sameAddress = 0
    for (const other of this.connections.values()) {
      if (other === address) sameAddress++
    }
    if (this.connections.size >= this.limits.maxConnections || sameAddress >= this.limits.maxConnectionsPerAddress) {
      socket.destroy()
      return
    }
    this.connections.set(socket, address)
    socket.once('close', () => this.connections.delete(socket))
  }

  private handle(req: IncomingMessage, res: ServerResponse, expectsContinue: boolean): void {
    this.route(req, res, expectsContinue).catch(() => {
      // Reading or writing failed. No detail is logged: it could contain request text.
      req.socket.destroy()
    })
  }

  private async route(req: IncomingMessage, res: ServerResponse, expectsContinue: boolean): Promise<void> {
    if (req.headers.origin !== undefined) return this.refuse(res, 403)
    const length = req.headers['content-length']
    if (
      req.method !== 'POST' ||
      req.httpVersion !== '1.1' ||
      !ROUTES.includes(req.url ?? '') ||
      !JSON_TYPE.test(req.headers['content-type'] ?? '') ||
      req.headers['transfer-encoding'] !== undefined ||
      length === undefined ||
      !/^\d{1,12}$/.test(length)
    ) {
      return this.refuse(res, 404)
    }
    const route = req.url as Route
    const address = req.socket.remoteAddress ?? ''

    let device: StoredDevice | undefined
    if (route !== '/v1/pair') {
      device = this.authenticate(req.headers.authorization)
      if (!device) {
        return this.badTokens.take(address) ? this.refuse(res, 401, 'unpaired') : this.refuse(res, 503, 'unavailable')
      }
    }

    const size = Number(length)
    const limit = route === '/v1/sync' ? this.limits.maxSyncBodyBytes : this.limits.maxSmallBodyBytes
    if (size > limit) return this.refuse(res, 413, 'too-large')

    const readBody = (totalMs: number) => {
      if (expectsContinue) res.writeContinue()
      return this.readBody(req, size, totalMs)
    }

    if (route === '/v1/pair') {
      if (!this.pairByAddress.take(address) || !this.pairOverall.take('all')) {
        return this.refuse(res, 503, 'unavailable')
      }
      return this.pair(res, await readBody(this.limits.smallBodyTimeoutMs))
    }

    const deviceId = (device as StoredDevice).id
    this.options.storage.touchDevice(deviceId, this.now())
    if (route === '/v1/ping') {
      await readBody(this.limits.smallBodyTimeoutMs)
      return this.send(res, 200, JSON.stringify({ hostId: this.options.hostId }))
    }

    if (this.syncRequests >= this.limits.maxSyncRequests || this.options.canAnswer?.() === false) {
      return this.refuse(res, 503, 'unavailable')
    }
    this.syncRequests++
    const request = { deviceId, controller: new AbortController() }
    const gone = new AbortController()
    res.once('close', () => gone.abort())
    this.active.add(request)
    try {
      await this.sync(req, res, request, gone.signal, await readBody(this.limits.requestTimeoutMs))
    } finally {
      this.syncRequests--
      this.active.delete(request)
    }
  }

  private async sync(
    req: IncomingMessage,
    res: ServerResponse,
    request: { deviceId: string; controller: AbortController },
    gone: AbortSignal,
    bytes: Buffer
  ): Promise<void> {
    let body: string
    try {
      body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      return this.refuse(res, 404)
    }
    // Waiting for the window is not idleness of the client.
    req.socket.setTimeout(0)
    const { signal } = request.controller
    const release = await this.gate.acquire(this.limits.queueWaitMs, AbortSignal.any([signal, gone]))
    let answer: string | null = null
    if (release) {
      try {
        // The client may be gone or revoked by now.
        if (!gone.aborted && !signal.aborted) answer = await this.ask(request, body)
      } finally {
        release()
      }
    }
    if (gone.aborted) return
    req.socket.setTimeout(this.limits.idleTimeoutMs)
    if (!this.options.storage.listDevices().some((device) => device.id === request.deviceId)) {
      return this.refuse(res, 401, 'unpaired')
    }
    if (answer === null) return this.refuse(res, 503, 'unavailable')
    this.send(res, 200, answer)
  }

  /** Resolves with null on timeout, abort or failure; a later answer is ignored. */
  private ask(request: { deviceId: string; controller: AbortController }, body: string): Promise<string | null> {
    const { signal } = request.controller
    return new Promise((resolve) => {
      const finish = (answer: string | null) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(answer)
      }
      const onAbort = () => finish(null)
      const timer = setTimeout(() => request.controller.abort(), this.limits.answerTimeoutMs)
      signal.addEventListener('abort', onAbort)
      new Promise<string | null>((answered) => answered(this.options.answer(request.deviceId, body, signal))).then(
        finish,
        () => finish(null)
      )
    })
  }

  private async pair(res: ServerResponse, bytes: Buffer): Promise<void> {
    let input: { code?: unknown; deviceName?: unknown }
    try {
      input = JSON.parse(bytes.toString('utf8')) ?? {}
    } catch {
      return this.refuse(res, 404)
    }
    const { code, deviceName } = input
    if (typeof code !== 'string' || typeof deviceName !== 'string') return this.refuse(res, 404)

    // Checked and consumed without an await in between, so a code cannot be used twice.
    const active = this.code
    if (!active || this.now() >= active.expiresAt) {
      this.code = null
      return this.refuse(res, 410, 'expired')
    }
    if (!timingSafeEqual(sha256(code), active.hash)) {
      active.wrongAttempts++
      if (active.wrongAttempts >= this.limits.codeMaxAttempts) this.code = null
      return this.refuse(res, 403, 'bad-code')
    }
    if (this.options.storage.listDevices().length >= this.limits.maxDevices) {
      return this.refuse(res, 503, 'unavailable')
    }
    this.code = null

    const token = randomBytes(32).toString('base64url')
    const device: StoredDevice = {
      id: randomBytes(16).toString('base64url'),
      name: unusedName(cleanDeviceName(deviceName), this.options.storage.listDevices()),
      tokenHash: Buffer.from(sha256(token)).toString('base64url'),
      pairedAt: this.now(),
      lastSeenAt: null,
    }
    try {
      await this.options.storage.addDevice(device)
    } catch {
      return this.refuse(res, 503, 'unavailable')
    }
    this.options.onDevicesChanged?.()
    this.send(
      res,
      200,
      JSON.stringify({ token, deviceId: device.id, hostId: this.options.hostId, hostName: this.options.hostName })
    )
  }

  private authenticate(header: string | undefined): StoredDevice | undefined {
    const match = BEARER.exec(header ?? '')
    if (!match) return undefined
    const hash = sha256(match[1])
    let found: StoredDevice | undefined
    for (const device of this.options.storage.listDevices()) {
      const stored = new Uint8Array(Buffer.from(device.tokenHash, 'base64url'))
      if (stored.length === hash.length && timingSafeEqual(stored, hash)) found = device
    }
    return found
  }

  private readBody(req: IncomingMessage, size: number, totalMs: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let received = 0
      const timer = setTimeout(() => fail(), totalMs)
      const fail = () => {
        clearTimeout(timer)
        chunks.length = 0
        req.socket.destroy()
        reject(new Error('Body not received'))
      }
      req.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > size) return fail()
        chunks.push(chunk)
      })
      req.once('end', () => {
        clearTimeout(timer)
        if (received === size) resolve(Buffer.concat(chunks as unknown as Uint8Array[], received))
        else fail()
      })
      req.once('error', fail)
      req.once('close', () => {
        if (!req.complete) fail()
      })
    })
  }

  private send(res: ServerResponse, status: number, body: string, headers?: Record<string, string>): void {
    if (res.destroyed || res.headersSent) return
    const bytes = Buffer.from(body, 'utf8')
    res.writeHead(status, {
      ...(bytes.length > 0 ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      ...headers,
    })
    res.end(bytes)
  }

  /** Answers and then closes the connection, without keeping any of the unread body. */
  private refuse(res: ServerResponse, status: number, error?: string): void {
    const socket = res.req.socket
    res.once('finish', () => {
      setTimeout(() => socket.destroy(), this.limits.lingerMs).unref()
    })
    this.send(res, status, error ? JSON.stringify({ error }) : '', { Connection: 'close' })
  }
}
