import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'

const BUFFER_SIZE = 64 * 1024

/**
 * Canonical binary encoding fed straight into SHA-256. Every value starts with a
 * tag and every variable-length item carries its length or count, so two
 * different values never produce the same bytes.
 *
 * Strings are written as their UTF-16 length followed by WTF-8: UTF-8 that also
 * encodes a lone surrogate as itself. `TextEncoder` would replace lone
 * surrogates with U+FFFD and make different strings look equal.
 */
export class CanonicalHasher {
  private readonly hash = sha256.create()
  private readonly buffer = new Uint8Array(BUFFER_SIZE)
  private used = 0

  /** One ASCII character marking the kind of what follows. */
  tag(tag: string): void {
    this.reserve(1)
    this.buffer[this.used++] = tag.charCodeAt(0)
  }

  count(value: number): void {
    this.reserve(4)
    this.buffer[this.used++] = value >>> 24
    this.buffer[this.used++] = (value >>> 16) & 0xff
    this.buffer[this.used++] = (value >>> 8) & 0xff
    this.buffer[this.used++] = value & 0xff
  }

  private text(value: string): void {
    this.count(value.length)
    for (let index = 0; index < value.length; index += 1) {
      this.reserve(4)
      let code = value.charCodeAt(index)
      if (code < 0x80) {
        this.buffer[this.used++] = code
        continue
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = value.charCodeAt(index + 1)
        if (low >= 0xdc00 && low <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
          index += 1
        }
      }
      if (code < 0x800) {
        this.buffer[this.used++] = 0xc0 | (code >> 6)
      } else if (code < 0x10000) {
        this.buffer[this.used++] = 0xe0 | (code >> 12)
        this.buffer[this.used++] = 0x80 | ((code >> 6) & 0x3f)
      } else {
        this.buffer[this.used++] = 0xf0 | (code >> 18)
        this.buffer[this.used++] = 0x80 | ((code >> 12) & 0x3f)
        this.buffer[this.used++] = 0x80 | ((code >> 6) & 0x3f)
      }
      this.buffer[this.used++] = 0x80 | (code & 0x3f)
    }
  }

  /**
   * A JSON-like value, with the same reading storage gives it: `toJSON` applies,
   * non-finite numbers are `null`, `-0` is `0`, object members that are
   * `undefined` or functions are absent, and such array items are `null`.
   */
  value(input: unknown): void {
    const value = hasToJson(input) ? input.toJSON() : input
    if (typeof value === 'string') {
      this.tag('S')
      this.text(value)
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        this.tag('Z')
        return
      }
      this.tag('N')
      this.text(String(value))
    } else if (typeof value === 'boolean') {
      this.tag(value ? 'T' : 'F')
    } else if (value === null || value === undefined || typeof value === 'function' || typeof value === 'symbol') {
      this.tag('Z')
    } else if (Array.isArray(value)) {
      this.tag('A')
      this.count(value.length)
      for (const item of value) this.value(item)
    } else if (typeof value === 'object') {
      const record = value as Record<string, unknown>
      const keys = Object.keys(record)
        .filter((key) => isPresent(record[key]))
        .sort()
      this.tag('O')
      this.count(keys.length)
      for (const key of keys) {
        this.text(key)
        this.value(record[key])
      }
    } else {
      throw new TypeError(`Cannot fingerprint a ${typeof value}`)
    }
  }

  /** Ends the stream. The hasher cannot be used afterwards. */
  digestHex(): string {
    this.flush()
    return bytesToHex(this.hash.digest())
  }

  private reserve(bytes: number): void {
    if (this.used + bytes > BUFFER_SIZE) this.flush()
  }

  private flush(): void {
    if (this.used === 0) return
    this.hash.update(this.buffer.subarray(0, this.used))
    this.used = 0
  }
}

function hasToJson(value: unknown): value is { toJSON(): unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { toJSON?: unknown }).toJSON === 'function'
}

function isPresent(value: unknown): boolean {
  return value !== undefined && typeof value !== 'function' && typeof value !== 'symbol'
}
