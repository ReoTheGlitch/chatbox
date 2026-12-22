import tls from 'node:tls'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateCertificate } from './certificate'
import type { LanSyncServer } from './server'
import { pairDevice, startServer } from './test-support/harness'
import { connectPinned, PinnedClient, WrongCertificateError } from './test-support/pinned-client'

const running: LanSyncServer[] = []
const start: typeof startServer = async (options) => {
  const started = await startServer(options)
  running.push(started.server)
  return started
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()))
})

const auth = (token: string) => ({ Authorization: `Bearer ${token}` })
const unknownToken = 'A'.repeat(43)

/** Sends raw bytes over TLS and collects what comes back until the server closes. */
function raw(client: PinnedClient, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    connectPinned(client.host, client.port, client.fp).then((socket) => {
      let received = ''
      socket.on('data', (chunk) => {
        received += chunk
      })
      socket.on('error', () => {})
      socket.on('close', () => resolve(received))
      socket.write(text)
    }, reject)
  })
}

describe('pairing', () => {
  it('issues a token once and keeps only its hash', async () => {
    const { server, client, storage } = await start()
    const { code } = server.createPairingCode()
    const response = await client.pair(code, ' Test\u0007 phone ')
    expect(response.status).toBe(200)
    const body = JSON.parse(response.body)
    expect(body).toMatchObject({ hostId: 'test-host', hostName: 'Test PC' })
    expect(Buffer.from(body.token, 'base64url')).toHaveLength(32)
    expect(storage.listDevices()).toMatchObject([{ id: body.deviceId, name: 'Test phone' }])
    expect(JSON.stringify(storage.listDevices())).not.toContain(body.token)

    const reused = await client.pair(code)
    expect([reused.status, reused.body]).toEqual([410, '{"error":"expired"}'])
    expect(storage.listDevices()).toHaveLength(1)
  })

  it('refuses a wrong, replaced, expired or cancelled code', async () => {
    let time = 1_000_000
    const { server, client, storage } = await start({ now: () => time })
    expect((await client.pair('x'.repeat(22))).status).toBe(410)

    const first = server.createPairingCode()
    const second = server.createPairingCode()
    const replaced = await client.pair(first.code)
    expect([replaced.status, replaced.body]).toEqual([403, '{"error":"bad-code"}'])

    time = second.expiresAt
    expect((await client.pair(second.code)).status).toBe(410)

    const third = server.createPairingCode()
    server.cancelPairingCode()
    expect((await client.pair(third.code)).status).toBe(410)
    expect(storage.listDevices()).toHaveLength(0)
  })

  it('voids the code after five wrong attempts', async () => {
    const { server, client } = await start()
    const { code } = server.createPairingCode()
    for (let attempt = 0; attempt < 4; attempt++) expect((await client.pair('wrong')).status).toBe(403)
    const fifthTime = server.createPairingCode()
    for (let attempt = 0; attempt < 5; attempt++) expect((await client.pair(code)).status).toBe(403)
    expect((await client.pair(fifthTime.code)).status).toBe(410)
  })

  it('lets only one of two simultaneous uses of a code pair', async () => {
    const { server, client, storage } = await start()
    const { code } = server.createPairingCode()
    const statuses = (await Promise.all([client.pair(code), client.pair(code)])).map((r) => r.status)
    expect(statuses.sort()).toEqual([200, 410])
    expect(storage.listDevices()).toHaveLength(1)
  })

  it('rate limits attempts, even with the right code', async () => {
    let time = 0
    const { server, client } = await start({ now: () => time, limits: { pairPerAddress: 3 } })
    for (let attempt = 0; attempt < 3; attempt++) await client.pair('wrong')
    const { code } = server.createPairingCode()
    expect((await client.pair(code)).status).toBe(503)
    time += 60_001
    expect((await client.pair(code)).status).toBe(200)
  })
})

describe('authentication', () => {
  it('serves ping and sync to a paired device and refuses others', async () => {
    const answer = vi.fn(async () => 'ok')
    const { server, client } = await start({ answer })
    const { token, deviceId } = await pairDevice(server, client)

    expect(await client.ping(token)).toMatchObject({ status: 200, body: '{"hostId":"test-host"}' })
    expect((await client.sync(token, '{"a":1}')).body).toBe('ok')
    expect(answer).toHaveBeenCalledWith(deviceId, '{"a":1}', expect.anything())

    for (const response of [await client.ping(unknownToken), await client.sync(unknownToken, '{}')]) {
      expect([response.status, response.body]).toEqual([401, '{"error":"unpaired"}'])
    }
    expect((await client.request('/v1/sync', { body: '{}' })).status).toBe(401)

    await server.revokeDevice(deviceId)
    expect((await client.sync(token, '{}')).status).toBe(401)
    expect((await client.ping(token)).status).toBe(401)
    expect(answer).toHaveBeenCalledTimes(1)
  })

  it('drops a request that is waiting when its device is revoked', async () => {
    let signal: AbortSignal | undefined
    const { server, client } = await start({
      answer: (_device, _body, received) => {
        signal = received
        return new Promise(() => {})
      },
    })
    const { token, deviceId } = await pairDevice(server, client)
    const response = client.sync(token, '{}')
    await vi.waitFor(() => expect(signal).toBeDefined())
    await server.revokeDevice(deviceId)
    expect((await response).status).toBe(401)
    expect(signal?.aborted).toBe(true)
  })

  it('limits repeated bad tokens without affecting a paired device', async () => {
    const { server, client } = await start({ limits: { badTokenPerAddress: 2 } })
    const { token } = await pairDevice(server, client)
    const statuses = []
    for (let attempt = 0; attempt < 3; attempt++) statuses.push((await client.ping(unknownToken)).status)
    expect(statuses).toEqual([401, 401, 503])
    expect((await client.ping(token)).status).toBe(200)
  })
})

describe('request limits', () => {
  it('answers a bad token at once, without reading the announced body', async () => {
    const { client } = await start()
    const response = await client.request('/v1/sync', {
      unfinished: true,
      headers: { ...auth(unknownToken), 'Content-Length': 90 * 1024 * 1024 },
      timeoutMs: 3_000,
    })
    expect(response.status).toBe(401)
    expect(response.headers.connection).toBe('close')
  })

  it('does not ask for the body of a bad token that waits for 100 Continue', async () => {
    const { client } = await start()
    const text = await raw(
      client,
      `POST /v1/sync HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nExpect: 100-continue\r\nAuthorization: Bearer ${unknownToken}\r\n\r\n`
    )
    expect(text).toMatch(/^HTTP\/1\.1 401/)
    expect(text).not.toContain('100 Continue')
  })

  it('refuses bodies over the limit, before reading them', async () => {
    const answer = vi.fn(async () => 'ok')
    const { server, client } = await start({ answer, limits: { maxSyncBodyBytes: 100 } })
    const { token } = await pairDevice(server, client)
    expect((await client.sync(token, 'a'.repeat(100))).status).toBe(200)
    const over = await client.sync(token, 'a'.repeat(101))
    expect([over.status, over.body]).toEqual([413, '{"error":"too-large"}'])
    const declared = await client.request('/v1/pair', {
      unfinished: true,
      headers: { 'Content-Length': 4097 },
      timeoutMs: 3_000,
    })
    expect(declared.status).toBe(413)
    expect(answer).toHaveBeenCalledTimes(1)
  })

  it('refuses any request with an Origin header', async () => {
    const { server, client } = await start()
    const { token } = await pairDevice(server, client)
    for (const path of ['/v1/ping', '/v1/pair', '/nothing']) {
      const response = await client.request(path, {
        body: '{}',
        headers: { ...auth(token), Origin: 'https://example.test' },
      })
      expect([response.status, response.body]).toEqual([403, ''])
    }
  })

  it('answers 404 without detail to anything else', async () => {
    const { server, client } = await start()
    const { token } = await pairDevice(server, client)
    const headers = auth(token)
    const responses = [
      await client.request('/', { headers }),
      await client.request('/v1/ping?x=1', { headers }),
      await client.request('/v1/ping', { headers, method: 'GET' }),
      await client.request('/v1/ping', { headers: { ...headers, 'Content-Type': 'text/plain' } }),
      await client.request('/v1/ping', { headers: { ...headers, 'Transfer-Encoding': 'chunked' }, unfinished: true }),
      await client.request('/v1/pair', { body: 'not json' }),
    ]
    for (const response of responses) expect([response.status, response.body]).toEqual([404, ''])
    const noLength = await raw(
      client,
      `POST /v1/ping HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nAuthorization: Bearer ${token}\r\n\r\n`
    )
    expect(noLength).toMatch(/^HTTP\/1\.1 404/)
  })

  it('closes connections that are slow with headers or bodies', async () => {
    const { server, client } = await start({
      limits: { headersTimeoutMs: 300, smallBodyTimeoutMs: 300, idleTimeoutMs: 600 },
    })
    const { token } = await pairDevice(server, client)
    const began = Date.now()
    const [partial, silent] = await Promise.all([raw(client, 'POST /v1/ping HTTP/1.1\r\nHost: x\r\n'), raw(client, '')])
    expect(partial + silent).not.toMatch(/ 200 /)
    await expect(
      client.request('/v1/pair', { unfinished: true, body: '{"co', headers: { 'Content-Length': 100 } })
    ).rejects.toThrow(/socket hang up|ECONNRESET/)
    await expect(
      client.request('/v1/sync', {
        unfinished: true,
        body: 'half',
        headers: { ...auth(token), 'Content-Length': 100 },
      })
    ).rejects.toThrow(/socket hang up|ECONNRESET/)
    expect(Date.now() - began).toBeLessThan(5_000)
  })

  it('limits connections per address', async () => {
    const { client } = await start({ limits: { maxConnectionsPerAddress: 2 } })
    const held = [
      await connectPinned(client.host, client.port, client.fp),
      await connectPinned(client.host, client.port, client.fp),
    ]
    await expect(connectPinned(client.host, client.port, client.fp)).rejects.toThrow()
    for (const socket of held) socket.destroy()
    await vi.waitFor(async () => expect((await client.ping(unknownToken)).status).toBe(401))
  })

  it('refuses TLS below 1.2 and a client that pins another certificate', async () => {
    const { client, port } = await start()
    await expect(
      new Promise((resolve, reject) => {
        const socket = tls.connect({
          port,
          host: '127.0.0.1',
          rejectUnauthorized: false,
          minVersion: 'TLSv1.1',
          maxVersion: 'TLSv1.1',
          ciphers: 'DEFAULT@SECLEVEL=0',
        })
        socket.on('secureConnect', resolve)
        socket.on('error', reject)
      })
    ).rejects.toThrow()
    const other = new PinnedClient('127.0.0.1', port, client.fp.replace(/^./, client.fp[0] === 'A' ? 'B' : 'A'))
    await expect(other.ping(unknownToken)).rejects.toBeInstanceOf(WrongCertificateError)
    expect((await generateCertificate()).cert).toContain('BEGIN CERTIFICATE')
  })
})

describe('answers', () => {
  it('passes a 20 MB message with unicode through intact', async () => {
    const message = JSON.stringify({ text: 'héllo — 漢字 🙂 \u0000 \ufeff'.repeat(700_000) })
    expect(Buffer.byteLength(message)).toBeGreaterThan(20 * 1024 * 1024)
    let received = ''
    const { server, client } = await start({
      answer: async (_device, body) => {
        received = body
        return body
      },
    })
    const { token } = await pairDevice(server, client)
    const response = await client.sync(token, message)
    expect(response.status).toBe(200)
    expect(received === message).toBe(true)
    expect(response.body === message).toBe(true)
  }, 60_000)

  it('answers 503 when there is no answer', async () => {
    const answers = [async () => null, () => Promise.reject(new Error('x'))]
    for (const answer of answers) {
      const { server, client } = await start({ answer })
      const { token } = await pairDevice(server, client)
      const response = await client.sync(token, '{}')
      expect([response.status, response.body]).toEqual([503, '{"error":"unavailable"}'])
    }
    const answer = vi.fn(async () => 'ok')
    const { server, client } = await start({ answer, canAnswer: () => false })
    const { token } = await pairDevice(server, client)
    const early = await client.request('/v1/sync', {
      unfinished: true,
      headers: { ...auth(token), 'Content-Length': 1000 },
      timeoutMs: 3_000,
    })
    expect(early.status).toBe(503)
    expect(answer).not.toHaveBeenCalled()
  })

  it('gives up on a late answer and ignores it', async () => {
    let late: ((value: string) => void) | undefined
    let signal: AbortSignal | undefined
    const { server, client } = await start({
      limits: { answerTimeoutMs: 200 },
      answer: (_device, body, received) => {
        if (body === 'second') return Promise.resolve('second answer')
        signal = received
        return new Promise((resolve) => {
          late = resolve
        })
      },
    })
    const { token } = await pairDevice(server, client)
    expect((await client.sync(token, 'first')).status).toBe(503)
    expect(signal?.aborted).toBe(true)
    late?.('too late')
    expect((await client.sync(token, 'second')).body).toBe('second answer')
  })

  it('hands over one request at a time and refuses those that wait too long', async () => {
    const release: (() => void)[] = []
    let atOnce = 0
    let most = 0
    const { server, client } = await start({
      answer: async (_device, body) => {
        most = Math.max(most, ++atOnce)
        await new Promise<void>((resolve) => release.push(resolve))
        atOnce--
        return body
      },
      limits: { queueWaitMs: 500 },
    })
    const { token } = await pairDevice(server, client)

    const first = client.sync(token, 'one')
    await vi.waitFor(() => expect(release).toHaveLength(1))
    const second = client.sync(token, 'two')
    await new Promise((resolve) => setTimeout(resolve, 100))
    release[0]()
    expect((await first).body).toBe('one')
    await vi.waitFor(() => expect(release).toHaveLength(2))
    const third = client.sync(token, 'three')
    expect((await third).status).toBe(503)
    release[1]()
    expect((await second).body).toBe('two')
    expect(most).toBe(1)
  })

  it('refuses more sync requests than it may hold', async () => {
    const release: (() => void)[] = []
    const { server, client } = await start({
      answer: () => new Promise((resolve) => release.push(() => resolve('ok'))),
      limits: { maxSyncRequests: 1 },
    })
    const { token } = await pairDevice(server, client)
    const first = client.sync(token, 'one')
    await vi.waitFor(() => expect(release).toHaveLength(1))
    expect((await client.sync(token, 'two')).status).toBe(503)
    release[0]()
    expect((await first).status).toBe(200)
  })

  it('closes promptly with a request in progress', async () => {
    let asked = false
    const { server, client } = await start({
      answer: () => {
        asked = true
        return new Promise(() => {})
      },
    })
    const { token } = await pairDevice(server, client)
    const response = client.sync(token, '{}').catch(() => 'dropped')
    await vi.waitFor(() => expect(asked).toBe(true))
    const began = Date.now()
    await server.close()
    expect(await response).toBe('dropped')
    expect(Date.now() - began).toBeLessThan(1_000)
  })
})
