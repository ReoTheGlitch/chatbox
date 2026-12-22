const IPV4 = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/

/** RFC 1918 addresses only, in canonical dotted form. */
export function isPrivateIPv4(address: string): boolean {
  const match = IPV4.exec(address)
  if (!match) return false
  const [a, b, c, d] = match.slice(1).map(Number)
  if (a > 255 || b > 255 || c > 255 || d > 255) return false
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}
