import { isPrivateIPv4 } from './address'
import type { LanSyncPairingPayload } from './types'

export const PAIRING_TEXT_PREFIX = 'CBSYNC1:'
export const PAIRING_TEXT_MAX_BYTES = 1024
export const PAIRING_MAX_HOSTS = 8
export const PAIRING_MAX_NAME_LENGTH = 64

const BASE64URL = /^[A-Za-z0-9_-]+$/
const KEYS = ['code', 'fp', 'hosts', 'id', 'name', 'port', 'v']

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

/** Cuts to the name limit without splitting a surrogate pair. */
export function limitPairingName(name: string): string {
  let result = ''
  for (const char of name) {
    if (result.length + char.length > PAIRING_MAX_NAME_LENGTH) break
    result += char
  }
  return result
}

export function encodePairingText(payload: LanSyncPairingPayload): string {
  const text = PAIRING_TEXT_PREFIX + toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))
  if (text.length > PAIRING_TEXT_MAX_BYTES) throw new Error('Pairing text is too long')
  return text
}

/** Returns null for anything that is not exactly a version 1 pairing text. */
export function decodePairingText(text: string, options?: { allowLoopback?: boolean }): LanSyncPairingPayload | null {
  if (text.length > PAIRING_TEXT_MAX_BYTES || !text.startsWith(PAIRING_TEXT_PREFIX)) return null
  const encoded = text.slice(PAIRING_TEXT_PREFIX.length)
  if (!BASE64URL.test(encoded)) return null
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(encoded)))
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  if (keys.length !== KEYS.length || keys.some((key, index) => key !== KEYS[index])) return null
  const { v, id, name, hosts, port, fp, code } = record
  const isHost = (host: unknown) =>
    typeof host === 'string' && (isPrivateIPv4(host) || (options?.allowLoopback === true && host === '127.0.0.1'))
  if (
    v !== 1 ||
    typeof id !== 'string' ||
    id.length > 64 ||
    !BASE64URL.test(id) ||
    typeof name !== 'string' ||
    name.length > PAIRING_MAX_NAME_LENGTH ||
    !Array.isArray(hosts) ||
    hosts.length < 1 ||
    hosts.length > PAIRING_MAX_HOSTS ||
    !hosts.every(isHost) ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof fp !== 'string' ||
    fp.length !== 43 ||
    !BASE64URL.test(fp) ||
    typeof code !== 'string' ||
    code.length !== 22 ||
    !BASE64URL.test(code)
  ) {
    return null
  }
  return { v, id, name, hosts: hosts as string[], port, fp, code }
}
