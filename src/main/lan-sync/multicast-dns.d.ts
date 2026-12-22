declare module 'multicast-dns' {
  import type { EventEmitter } from 'node:events'

  export interface MdnsRecord {
    name: string
    type: 'A' | 'PTR' | 'SRV' | 'TXT'
    ttl: number
    flush?: boolean
    data: string | string[] | { port: number; target: string }
  }

  export interface MdnsQuestion {
    name: string
    type: string
  }

  export interface MdnsQuery {
    id?: number
    questions: MdnsQuestion[]
  }

  export interface MdnsResponse {
    id?: number
    questions?: MdnsQuestion[]
    answers: MdnsRecord[]
    additionals?: MdnsRecord[]
  }

  export interface MulticastDns extends EventEmitter {
    respond(response: MdnsResponse, rinfo?: { address: string; port: number } | null, done?: () => void): void
    destroy(done?: () => void): void
  }

  export default function multicastDns(options?: { interface?: string; bind?: string; port?: number }): MulticastDns
}
