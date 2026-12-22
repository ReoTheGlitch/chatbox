/**
 * A Node client of the LAN sync transport that pins the server certificate the way the phone does.
 * For tests only.
 */
import { createHash } from 'node:crypto'
import http, { type OutgoingHttpHeaders } from 'node:http'
import tls from 'node:tls'
import { decodePairingText } from '../../../shared/lan-sync/pairing-text'

export interface PinnedResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

export interface PinnedRequestOptions {
  method?: string
  headers?: OutgoingHttpHeaders
  body?: string | Buffer
  /** Send the headers and `body` but do not finish the request. */
  unfinished?: boolean
  timeoutMs?: number
}

export class WrongCertificateError extends Error {}

/** Connects and checks the pin during the handshake, before any request byte is sent. */
export function connectPinned(host: string, port: number, fp: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] })
    socket.once('error', reject)
    socket.once('secureConnect', () => {
      const raw = socket.getPeerCertificate(true).raw
      if (createHash('sha256').update(new Uint8Array(raw)).digest('base64url') !== fp) {
        socket.destroy()
        reject(new WrongCertificateError('The certificate does not match the pin'))
        return
      }
      socket.off('error', reject)
      resolve(socket)
    })
  })
}

export class PinnedClient {
  constructor(
    readonly host: string,
    readonly port: number,
    readonly fp: string
  ) {}

  /** For pairing texts made by a host that listens on 127.0.0.1 in a test. */
  static fromPairingText(text: string): { client: PinnedClient; code: string; hostId: string } {
    const payload = decodePairingText(text, { allowLoopback: true })
    if (!payload) throw new Error('Invalid pairing text')
    const client = new PinnedClient(payload.hosts[0], payload.port, payload.fp)
    return { client, code: payload.code, hostId: payload.id }
  }

  async request(path: string, options: PinnedRequestOptions = {}): Promise<PinnedResponse> {
    const socket = await connectPinned(this.host, this.port, this.fp)
    const given = options.body ?? ''
    const body = new Uint8Array(typeof given === 'string' ? Buffer.from(given) : (given as unknown as Uint8Array))
    return new Promise((resolve, reject) => {
      const req = http.request({
        createConnection: () => socket,
        host: this.host,
        port: this.port,
        method: options.method ?? 'POST',
        path,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...(options.unfinished ? {} : { 'Content-Length': body.length }),
          ...options.headers,
        },
      })
      const timer = setTimeout(() => req.destroy(new Error('Client timeout')), options.timeoutMs ?? 30_000)
      const fail = (error: Error) => {
        clearTimeout(timer)
        socket.destroy()
        reject(error)
      }
      req.on('error', fail)
      req.on('response', (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('error', fail)
        res.on('end', () => {
          clearTimeout(timer)
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks as unknown as Uint8Array[]).toString('utf8'),
          })
          socket.destroy()
        })
      })
      if (options.unfinished) {
        req.flushHeaders()
        if (body.length > 0) req.write(body)
      } else {
        req.end(body)
      }
    })
  }

  pair(code: string, deviceName = 'Test phone'): Promise<PinnedResponse> {
    return this.request('/v1/pair', { body: JSON.stringify({ code, deviceName }) })
  }

  sync(token: string, body: string): Promise<PinnedResponse> {
    return this.request('/v1/sync', { body, headers: { Authorization: `Bearer ${token}` }, timeoutMs: 120_000 })
  }

  ping(token: string): Promise<PinnedResponse> {
    return this.request('/v1/ping', { body: '{}', headers: { Authorization: `Bearer ${token}` } })
  }
}
