import { describe, expect, it } from 'vitest'
import { decodePairingText, encodePairingText, limitPairingName } from './pairing-text'
import type { LanSyncPairingPayload } from './types'

const payload: LanSyncPairingPayload = {
  v: 1,
  id: 'host_ID-1',
  name: 'Büro 🙂',
  hosts: ['192.168.1.20', '10.0.0.2'],
  port: 41789,
  fp: 'f'.repeat(43),
  code: 'c'.repeat(22),
}

const wrap = (value: unknown) =>
  `CBSYNC1:${Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')}`

describe('pairing text', () => {
  it('round trips', () => {
    const text = encodePairingText(payload)
    expect(text).toMatch(/^CBSYNC1:[A-Za-z0-9_-]+$/)
    expect(decodePairingText(text)).toEqual(payload)
  })

  it.each([
    ['another prefix', encodePairingText(payload).replace('1:', '2:')],
    ['padding', `${encodePairingText(payload)}=`],
    ['bad JSON', wrap('{')],
    ['an array', wrap([])],
    ['an extra key', wrap({ ...payload, extra: 1 })],
    ['a missing key', wrap({ ...payload, code: undefined })],
    ['another version', wrap({ ...payload, v: 2 })],
    ['a public host', wrap({ ...payload, hosts: ['203.0.113.1'] })],
    ['loopback', wrap({ ...payload, hosts: ['127.0.0.1'] })],
    ['a host name', wrap({ ...payload, hosts: ['pc.local'] })],
    ['no hosts', wrap({ ...payload, hosts: [] })],
    ['nine hosts', wrap({ ...payload, hosts: Array(9).fill('10.0.0.1') })],
    ['a bad port', wrap({ ...payload, port: 65536 })],
    ['a short pin', wrap({ ...payload, fp: 'f' })],
    ['a short code', wrap({ ...payload, code: 'c' })],
    ['a long name', wrap({ ...payload, name: 'n'.repeat(65) })],
    ['too much text', wrap({ ...payload, name: 'n'.repeat(2000) })],
  ])('rejects %s', (_name, text) => {
    expect(decodePairingText(text)).toBeNull()
  })

  it('cuts a long name without splitting a character', () => {
    expect(limitPairingName(`${'a'.repeat(63)}🙂`)).toBe('a'.repeat(63))
  })
})
