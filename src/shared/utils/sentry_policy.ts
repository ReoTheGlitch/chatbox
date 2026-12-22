// Errors are only written to the local app log. The file keeps its old name so that call sites stay untouched.

export type SentryErrorPriority = 'critical' | 'high' | 'normal'

const SAFE_DESCRIPTOR_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,63}$/i
const SECRET_LIKE_PATTERN = /^(?:sk-|bearer)/i
const CODE_LOCATION_PATTERN = /([A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx))(?:\?[^\s:)]*)?:(\d+):(\d+)\)?\s*$/

function valueKind(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function safeErrorDescriptor(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && SAFE_DESCRIPTOR_PATTERN.test(value) && !SECRET_LIKE_PATTERN.test(value)) return value
  return undefined
}

/**
 * Turn values thrown by third-party/provider code into a real Error without
 * copying the original object, message, request body, credentials, or user data.
 */
export function normalizeErrorForSentry(error: unknown): Error {
  if (error instanceof Error) return error

  const descriptors: string[] = [valueKind(error)]
  if (typeof error === 'number') {
    const value = safeErrorDescriptor(error)
    if (value) {
      descriptors.push(`value=${value}`)
    }
  }
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    try {
      const record = error as Record<string, unknown>
      const nested = record.error && typeof record.error === 'object' ? (record.error as Record<string, unknown>) : null
      const sources = nested ? [record, nested] : [record]
      const fields = [
        ['name', 'name'],
        ['type', 'type'],
        ['code', 'code'],
        ['status', 'status'],
        ['statusCode', 'status_code'],
      ] as const

      for (const source of sources) {
        for (const [field, label] of fields) {
          const value = safeErrorDescriptor(source[field])
          if (value && !descriptors.includes(`${label}=${value}`)) {
            descriptors.push(`${label}=${value}`)
          }
        }
      }
    } catch {
      // Proxies and throwing getters are intentionally reduced to their type.
    }
  }

  const normalized = new Error(`Non-Error exception (${descriptors.join('; ')})`)
  normalized.name = 'NonErrorException'
  return normalized
}

/** Code locations only: the header of a stack repeats the message, and paths can name the user. */
function codeLocations(error: Error): string[] {
  let stack = error.stack ?? ''
  const messageStart = error.message ? stack.indexOf(error.message) : -1
  if (messageStart >= 0) stack = stack.slice(messageStart + error.message.length)
  return stack
    .split('\n')
    .flatMap((line) => {
      const match = CODE_LOCATION_PATTERN.exec(line)
      return match ? [`${match[1]}:${match[2]}:${match[3]}`] : []
    })
    .slice(0, 10)
}

/**
 * One log line for an unexpected error. It never holds the message of a thrown Error, which can quote
 * chat text, prompts, file names or keys. Of the context it keeps numbers, booleans and short identifiers.
 */
export function formatErrorForLog(
  error: unknown,
  tags: Record<string, unknown> = {},
  extras: Record<string, unknown> = {}
): string {
  const parts: string[] = []
  try {
    const normalized = normalizeErrorForSentry(error)
    parts.push(safeErrorDescriptor(normalized.name) ?? 'Error')
    // Built above from safe fields only.
    if (normalized.name === 'NonErrorException') parts.push(normalized.message)
    const { code, status } = normalized as Error & { code?: unknown; status?: unknown }
    for (const [key, value] of Object.entries({ code, status })) {
      const safe = safeErrorDescriptor(value)
      if (safe) parts.push(`${key}=${safe}`)
    }
    for (const [key, value] of Object.entries(tags)) {
      const safe = typeof value === 'boolean' ? String(value) : safeErrorDescriptor(value)
      if (safe) parts.push(`${key}=${safe}`)
    }
    for (const [key, value] of Object.entries(extras)) {
      if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}=${value}`)
    }
    const locations = codeLocations(normalized)
    if (locations.length > 0) parts.push(`at ${locations.join(' < ')}`)
  } catch {
    parts.push('(details unavailable)')
  }
  return parts.join(' ')
}

export interface SentryErrorDimensions {
  domain: string
  operation: string
  priority?: SentryErrorPriority
  handled?: boolean
}

/** Applies the searchable error dimensions shared by every error log line. */
export function setErrorScopeTags(
  scope: { setTag(key: string, value: string): unknown },
  dimensions: SentryErrorDimensions
): void {
  scope.setTag('component', dimensions.domain)
  scope.setTag('operation', dimensions.operation)
  scope.setTag('error_domain', dimensions.domain)
  scope.setTag('error_operation', dimensions.operation)
  scope.setTag('error_priority', dimensions.priority ?? 'normal')
  scope.setTag('error_handled', String(dimensions.handled ?? true))
}
