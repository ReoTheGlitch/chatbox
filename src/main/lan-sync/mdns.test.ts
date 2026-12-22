import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { answerMdnsQuery, createAdvertiser, mdnsRecords } from './mdns'

const service = { hostId: 'abc_DEF-123', port: 41789, address: '192.168.1.20' }
const instance = 'abc_DEF-123._cbsync._tcp.local'

describe('mDNS', () => {
  it('publishes only the host id, the port, the address and v=1', () => {
    const response = answerMdnsQuery(service, [{ name: '_cbsync._tcp.local', type: 'PTR' }])
    expect(response?.answers).toEqual([expect.objectContaining({ type: 'PTR', data: instance })])
    const records = [...(response?.answers ?? []), ...(response?.additionals ?? [])]
    expect(records.map((record) => record.type).sort()).toEqual(['A', 'PTR', 'SRV', 'TXT'])
    expect(records.find((record) => record.type === 'TXT')?.data).toEqual(['v=1'])
    expect(records.find((record) => record.type === 'A')?.data).toBe('192.168.1.20')
    expect(mdnsRecords(service).host.name).toMatch(/^cbsync-[0-9a-f]{16}\.local$/)
    expect(answerMdnsQuery(service, [{ name: '_http._tcp.local', type: 'PTR' }])).toBeNull()
  })

  it('answers private addresses only and says goodbye', () => {
    const socket = Object.assign(new EventEmitter(), {
      respond: vi.fn((_response, _rinfo, done?: () => void) => done?.()),
      destroy: vi.fn(),
    })
    const advertisement = createAdvertiser(() => socket as never)(service)
    const query = { id: 7, questions: [{ name: instance, type: 'SRV' }] }
    socket.emit('query', query, { address: '203.0.113.5', port: 5353 })
    expect(socket.respond).not.toHaveBeenCalled()
    socket.emit('query', query, { address: '192.168.1.30', port: 5353 })
    expect(socket.respond).toHaveBeenCalledTimes(1)
    socket.emit('error', new Error('EADDRINUSE'))
    advertisement.stop()
    expect(socket.respond.mock.calls.at(-1)?.[0].answers.every((record: { ttl: number }) => record.ttl === 0)).toBe(
      true
    )
    expect(socket.destroy).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the socket cannot be made', () => {
    const advertise = createAdvertiser(() => {
      throw new Error('no multicast')
    })
    expect(() => advertise(service).stop()).not.toThrow()
  })
})
