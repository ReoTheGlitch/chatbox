import { describe, expect, it } from 'vitest'
import { listLanAddresses, type NetworkInterfaces } from './addresses'

const entry = (address: string, extra: Partial<{ internal: boolean; family: string; mac: string }> = {}) =>
  [{ address, family: 'IPv4', internal: false, mac: '02:00:00:00:00:01', netmask: '', cidr: null, ...extra }] as never

describe('listLanAddresses', () => {
  it('keeps private IPv4 addresses, physical adapters first', () => {
    const interfaces: NetworkInterfaces = {
      lo: entry('127.0.0.1', { internal: true }),
      docker0: entry('172.17.0.1'),
      'br-0a1b': entry('172.18.0.1'),
      tun0: entry('10.8.0.2'),
      'vEthernet (WSL)': entry('172.20.0.1'),
      'vEthernet (Home)': entry('192.168.50.2'),
      'Ethernet 2': entry('10.0.0.5'),
      'Wi-Fi': entry('192.168.1.20'),
      public: entry('203.0.113.9'),
      linklocal: entry('169.254.1.1'),
      cgnat: entry('100.64.0.1'),
      six: entry('fd00::1', { family: 'IPv6' }),
    }
    expect(listLanAddresses(interfaces)).toEqual(['192.168.1.20', '10.0.0.5', '192.168.50.2'])
  })
})
