import type os from 'node:os'
import { isPrivateIPv4 } from '../../shared/lan-sync/address'
import { PAIRING_MAX_HOSTS } from '../../shared/lan-sync/pairing-text'

export type NetworkInterfaces = ReturnType<typeof os.networkInterfaces>

/** Tunnels and networks that exist only inside this PC: a phone on the home network cannot reach them. */
const UNREACHABLE_NAME =
  /^(docker|br-|veth(?!ernet)|virbr|vmnet|vboxnet|utun|tun|tap|wg|zt|ppp|ipsec|awdl|llw)|tailscale|zerotier|wireguard|openvpn|\bvpn\b|\bwsl\b|default switch|virtualbox|vmware|\bdocker\b/i
/** Possibly virtual, possibly the real LAN (a Hyper-V external switch, a bridge): listed after physical ones. */
const VIRTUAL_NAME = /^(vethernet|bridge)|virtual|hyper-v|\bbr\d/i
const VIRTUAL_MAC = /^(00:00:00:00:00:00|00:15:5d|08:00:27|00:50:56|00:0c:29|00:05:69|02:42)/i

function rangeRank(address: string): number {
  if (address.startsWith('192.168.')) return 0
  return address.startsWith('10.') ? 1 : 2
}

/** Private IPv4 addresses to listen on, the most likely one first. */
export function listLanAddresses(interfaces: NetworkInterfaces): string[] {
  const found: { address: string; rank: number }[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    if (UNREACHABLE_NAME.test(name)) continue
    for (const entry of entries ?? []) {
      // Node 18.0 to 18.3 reported the family as a number.
      const family = entry.family as string | number
      if ((family !== 'IPv4' && family !== 4) || entry.internal || !isPrivateIPv4(entry.address)) continue
      const virtual = VIRTUAL_NAME.test(name) || VIRTUAL_MAC.test(entry.mac)
      found.push({ address: entry.address, rank: (virtual ? 10 : 0) + rangeRank(entry.address) })
    }
  }
  found.sort((a, b) => a.rank - b.rank || a.address.localeCompare(b.address))
  return [...new Set(found.map((item) => item.address))].slice(0, PAIRING_MAX_HOSTS)
}
