import { createHash } from 'node:crypto'
import multicastDns, { type MdnsQuestion, type MdnsRecord, type MdnsResponse, type MulticastDns } from 'multicast-dns'
import { isPrivateIPv4 } from '../../shared/lan-sync/address'
import { LAN_SYNC_MDNS_TYPE } from '../../shared/lan-sync/protocol'

export interface MdnsService {
  hostId: string
  port: number
  address: string
}

export interface Advertisement {
  stop(): void
}

export type Advertise = (service: MdnsService) => Advertisement

const SERVICE = `${LAN_SYNC_MDNS_TYPE}.local`
const DIRECTORY = '_services._dns-sd._udp.local'

/** The records of one address. The host name is made up, so the PC's own name is never sent. */
export function mdnsRecords({ hostId, port, address }: MdnsService) {
  const instance = `${hostId}.${SERVICE}`
  const target = `cbsync-${createHash('sha256').update(hostId).digest('hex').slice(0, 16)}.local`
  const pointer: MdnsRecord = { name: SERVICE, type: 'PTR', ttl: 4500, data: instance }
  const directory: MdnsRecord = { name: DIRECTORY, type: 'PTR', ttl: 4500, data: SERVICE }
  const server: MdnsRecord = { name: instance, type: 'SRV', ttl: 120, flush: true, data: { port, target } }
  const text: MdnsRecord = { name: instance, type: 'TXT', ttl: 4500, flush: true, data: ['v=1'] }
  const host: MdnsRecord = { name: target, type: 'A', ttl: 120, flush: true, data: address }
  return { directory, pointer, server, text, host, all: [pointer, server, text, host] }
}

/** The answer to a query, or null when it asks for nothing of ours. */
export function answerMdnsQuery(service: MdnsService, questions: readonly MdnsQuestion[]): MdnsResponse | null {
  const records = mdnsRecords(service)
  const own = [records.directory, ...records.all]
  const answers = own.filter((record) =>
    questions.some(
      (question) =>
        question.name.toLowerCase() === record.name.toLowerCase() &&
        (question.type === 'ANY' || question.type === record.type)
    )
  )
  if (answers.length === 0) return null
  return { answers, additionals: records.all.filter((record) => !answers.includes(record)) }
}

/** Advertises on one address. Every failure is ignored: the addresses in the pairing text still work. */
export function createAdvertiser(create: typeof multicastDns = multicastDns): Advertise {
  return (service) => {
    let socket: MulticastDns
    try {
      // Bound to all addresses because multicast is not delivered to a socket bound to one of them.
      socket = create({ interface: service.address, bind: '0.0.0.0' })
    } catch {
      return { stop: () => {} }
    }
    const ignore = () => {}
    socket.on('error', ignore)
    socket.on('warning', ignore)
    const records = mdnsRecords(service)
    const announce = () => socket.respond({ answers: records.all }, null, ignore)
    socket.on('query', (query, rinfo: { address: string; port: number }) => {
      if (!isPrivateIPv4(rinfo.address)) return
      const response = answerMdnsQuery(service, query.questions)
      if (!response) return
      // A query from another port is a plain DNS client: it needs a direct reply that repeats the question.
      if (rinfo.port === 5353) socket.respond(response, null, ignore)
      else socket.respond({ ...response, id: query.id, questions: query.questions }, rinfo, ignore)
    })
    let again: NodeJS.Timeout | undefined
    socket.on('ready', () => {
      announce()
      again = setTimeout(announce, 1_000)
      again.unref()
    })
    return {
      stop: () => {
        clearTimeout(again)
        let destroyed = false
        const destroy = () => {
          if (destroyed) return
          destroyed = true
          try {
            socket.destroy()
          } catch {
            // Already closed.
          }
        }
        try {
          socket.respond({ answers: records.all.map((record) => ({ ...record, ttl: 0 })) }, null, destroy)
        } catch {
          destroy()
        }
        setTimeout(destroy, 200).unref()
      },
    }
  }
}
