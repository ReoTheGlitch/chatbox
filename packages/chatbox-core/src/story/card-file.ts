import { Inflate, Unzlib } from 'fflate'
import { SLASH_KEY } from './lore'
import { type CharacterProfile, LORE_LIMITS, type Lorebook, type LoreEntry } from './types'

export interface ImportNotes {
  regexEntries: number
  ignoredDecorators: number
  droppedEntries: number
}

export interface ImportedCard {
  name: string
  description?: string
  tags: string[]
  /** Composed, placeholders kept. */
  prompt: string
  character: CharacterProfile
  /** PNG without the card text; CHARX main icon. */
  picture?: { bytes: Uint8Array; mediaType: string }
  notes: ImportNotes
}

export interface ImportedLorebook {
  lorebook: Lorebook
  notes: ImportNotes
}

export class CardImportError extends Error {
  constructor(readonly code: 'not-a-card' | 'too-large' | 'damaged' | 'no-name') {
    super(`Card import failed: ${code}`)
    this.name = 'CardImportError'
  }
}

const MAX_FILE = 64 * 1024 * 1024
const MAX_JSON = 16 * 1024 * 1024
const MAX_BASE64 = Math.ceil(MAX_JSON / 3) * 4 + 1024
const DEFAULT_ROLE =
  'You are {{char}}. Stay in character and write the next reply in this conversation between {{char}} and {{user}}.'
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const METADATA_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf'])

type Json = Record<string, unknown>
type Picture = NonNullable<ImportedCard['picture']>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

// Bytes

const startsWith = (bytes: Uint8Array, prefix: number[], at = 0) => prefix.every((byte, i) => bytes[at + i] === byte)
const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8)
const u32 = (b: Uint8Array, at: number) => (u16(b, at) | (u16(b, at + 2) << 16)) >>> 0
const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')

function concat(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    result.set(part, at)
    at += part.length
  }
  return result
}

/** Feeds the input in slices so that a bomb is stopped soon after it passes the limit. */
function inflate(data: Uint8Array, Stream: typeof Inflate | typeof Unzlib, limit: number): Uint8Array {
  const parts: Uint8Array[] = []
  let size = 0
  try {
    const stream = new Stream((chunk) => {
      size += chunk.length
      if (size > limit) throw new CardImportError('too-large')
      parts.push(chunk)
    })
    const step = 16 * 1024
    for (let at = 0; at === 0 || at < data.length; at += step) {
      stream.push(data.subarray(at, at + step), at + step >= data.length)
    }
  } catch (error) {
    throw error instanceof CardImportError ? error : new CardImportError('damaged')
  }
  return concat(parts)
}

// PNG

interface Chunk {
  type: string
  data: Uint8Array
  whole: Uint8Array
}

function pngChunks(bytes: Uint8Array): Chunk[] {
  const chunks: Chunk[] = []
  for (let at = PNG_SIGNATURE.length; at < bytes.length; ) {
    if (at + 12 > bytes.length) throw new CardImportError('damaged')
    const length = ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0
    const end = at + 12 + length
    if (end > bytes.length) throw new CardImportError('damaged')
    const type = latin1(bytes.subarray(at + 4, at + 8))
    chunks.push({ type, data: bytes.subarray(at + 8, end - 4), whole: bytes.subarray(at, end) })
    if (type === 'IEND') break
    at = end
  }
  return chunks
}

function stripPng(chunks: Chunk[]): Picture {
  const kept = chunks.filter((chunk) => !METADATA_CHUNKS.has(chunk.type)).map((chunk) => chunk.whole)
  return { bytes: concat([new Uint8Array(PNG_SIGNATURE), ...kept]), mediaType: 'image/png' }
}

function pngText(chunk: Chunk): { keyword: string; read: () => Uint8Array } | undefined {
  const { type, data } = chunk
  const end = data.indexOf(0)
  if (end < 1 || end > 79 || !['tEXt', 'zTXt', 'iTXt'].includes(type)) return undefined
  const keyword = latin1(data.subarray(0, end)).toLowerCase()
  const rest = data.subarray(end + 1)
  if (type === 'tEXt') return { keyword, read: () => rest }
  if (type === 'zTXt') return { keyword, read: () => inflate(rest.subarray(1), Unzlib, MAX_BASE64) }
  // iTXt: compression flag, method, language, translated keyword, text.
  const language = rest.indexOf(0, 2)
  const translated = language < 0 ? -1 : rest.indexOf(0, language + 1)
  if (translated < 0) return undefined
  const text = rest.subarray(translated + 1)
  return { keyword, read: () => (rest[0] ? inflate(text, Unzlib, MAX_BASE64) : text) }
}

function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new CardImportError('damaged')
  let binary: string
  try {
    binary = atob(clean)
  } catch {
    throw new CardImportError('damaged')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// Zip. Read by hand: fflate's unzipSync cannot skip a prefix before the archive,
// and silently truncates an entry that is larger than it claims to be.

interface ZipEntry {
  size: number
  read: (limit: number) => Uint8Array
}

function zipEntries(bytes: Uint8Array): Map<string, ZipEntry> | undefined {
  let end = bytes.length - 22
  const lowest = Math.max(0, end - 0xffff)
  while (end >= lowest && u32(bytes, end) !== 0x06054b50) end--
  if (end < lowest) return undefined
  const count = u16(bytes, end + 10)
  const directorySize = u32(bytes, end + 12)
  const directoryOffset = u32(bytes, end + 16)
  const prefix = end - directorySize - directoryOffset
  if (prefix < 0) return undefined
  const entries = new Map<string, ZipEntry>()
  let at = prefix + directoryOffset
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || u32(bytes, at) !== 0x02014b50) throw new CardImportError('damaged')
    const method = u16(bytes, at + 10)
    const compressedSize = u32(bytes, at + 20)
    const size = u32(bytes, at + 24)
    const nameLength = u16(bytes, at + 28)
    const local = prefix + u32(bytes, at + 42)
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))
    at += 46 + nameLength + u16(bytes, at + 30) + u16(bytes, at + 32)
    entries.set(name, {
      size,
      read: (limit) => {
        if (size > limit) throw new CardImportError('too-large')
        if (local + 30 > bytes.length || u32(bytes, local) !== 0x04034b50) throw new CardImportError('damaged')
        const start = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28)
        if (start + compressedSize > bytes.length || (method !== 0 && method !== 8)) {
          throw new CardImportError('damaged')
        }
        const data = bytes.subarray(start, start + compressedSize)
        // The declared size is the cap, so an entry that lies about it fails.
        const result = method === 0 ? data.slice() : inflate(data, Inflate, size)
        if (result.length !== size) throw new CardImportError('damaged')
        return result
      },
    })
  }
  return entries
}

// Containers

function parseJson(bytes: Uint8Array): unknown {
  if (bytes.length > MAX_JSON) throw new CardImportError('too-large')
  try {
    // TextDecoder drops a byte order mark.
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new CardImportError('damaged')
  }
}

function sniffImage(bytes: Uint8Array): Picture | undefined {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    try {
      return stripPng(pngChunks(bytes))
    } catch {
      return undefined
    }
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { bytes, mediaType: 'image/jpeg' }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return { bytes, mediaType: 'image/webp' }
  }
  return undefined
}

function charxIcon(card: unknown, entries: Map<string, ZipEntry>): Picture | undefined {
  const data = isObject(card) && isObject(card.data) ? card.data : undefined
  const assets = Array.isArray(data?.assets) ? data.assets.filter(isObject) : []
  const icons = assets.filter((asset) => asset.type === 'icon')
  const icon = icons.find((asset) => asset.name === 'main') ?? icons[0]
  const path = typeof icon?.uri === 'string' ? /^embedd?ed:\/\/(.+)$/.exec(icon.uri)?.[1] : undefined
  const entry = path ? entries.get(path) : undefined
  try {
    return entry && sniffImage(entry.read(MAX_FILE))
  } catch {
    // A broken picture does not spoil the card.
    return undefined
  }
}

function avatarPicture(card: unknown): Picture | undefined {
  if (!isObject(card)) return undefined
  const avatar = (isObject(card.data) && card.data.avatar) || card.avatar
  if (typeof avatar !== 'string') return undefined
  const header = /^data:image\/(?:png|jpeg|webp);base64,/.exec(avatar)?.[0]
  if (!header) return undefined
  try {
    return sniffImage(decodeBase64(avatar.slice(header.length)))
  } catch {
    return undefined
  }
}

interface Source {
  json: () => unknown
  picture: (card: unknown) => Picture | undefined
}

/** The places in a file that may hold a card, best first. */
function openFile(bytes: Uint8Array): Source[] {
  if (bytes.length > MAX_FILE) throw new CardImportError('too-large')
  if (startsWith(bytes, PNG_SIGNATURE)) {
    const chunks = pngChunks(bytes)
    const texts = chunks.flatMap((chunk) => pngText(chunk) ?? [])
    const sources = ['ccv3', 'chara'].flatMap((keyword) => {
      const found = texts.find((text) => text.keyword === keyword)
      if (!found) return []
      const json = () => {
        const encoded = found.read()
        if (encoded.length > MAX_BASE64) throw new CardImportError('too-large')
        return parseJson(decodeBase64(new TextDecoder().decode(encoded)))
      }
      return [{ json, picture: () => stripPng(chunks) }]
    })
    if (!sources.length) throw new CardImportError('not-a-card')
    return sources
  }
  const head = new TextDecoder().decode(bytes.subarray(0, 64)).trimStart()
  if (head.startsWith('{')) return [{ json: () => parseJson(bytes), picture: avatarPicture }]
  // A CHARX may follow a JPEG or other data, so look for the zip from the end.
  const entries = zipEntries(bytes)
  const card = entries?.get('card.json')
  if (!entries || !card)
    throw new CardImportError(startsWith(bytes, [0x50, 0x4b]) && !entries ? 'damaged' : 'not-a-card')
  return [{ json: () => parseJson(card.read(MAX_JSON)), picture: (value) => charxIcon(value, entries) }]
}

function readFirst<T>(bytes: Uint8Array, read: (json: unknown, source: Source) => T): T {
  let failure: unknown = new CardImportError('not-a-card')
  for (const source of openFile(bytes)) {
    try {
      return read(source.json(), source)
    } catch (error) {
      failure = error
    }
  }
  throw failure
}

// Fields. Real cards omit things, use null and mix types, so anything odd counts as absent.

function str(value: unknown): string {
  if (typeof value === 'number') return String(value)
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : ''
}

function num(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined
}

const bool = (value: unknown) => (typeof value === 'boolean' ? value : undefined)

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).map(str).filter(Boolean)
}

function keyList(value: unknown): string[] {
  if (typeof value !== 'string') return Array.isArray(value) ? strings(value) : []
  const text = value.trim()
  return SLASH_KEY.test(text) ? [text] : strings(text.split(','))
}

const clamp = (value: number | undefined, min: number, max: number) =>
  value === undefined ? undefined : Math.min(max, Math.max(min, Math.trunc(value)))

// Lore

function readEntry(raw: Json, id: string, notes: ImportNotes): LoreEntry {
  const extensions = isObject(raw.extensions) ? raw.extensions : {}
  let content = str(raw.content)
  let at = 0
  while (content.startsWith('@@', at)) {
    const newline = content.indexOf('\n', at)
    at = newline < 0 ? content.length : newline + 1
    notes.ignoredDecorators++
  }
  content = content.slice(at).trim()

  const keys = keyList(raw.keys ?? raw.key)
  // SillyTavern's NOT logic would be inverted by requiring the secondary keys, so they are left out.
  const logic = num(raw.selectiveLogic ?? extensions.selectiveLogic)
  const secondaryKeys =
    raw.selective === true && logic !== 1 && logic !== 2 ? keyList(raw.secondary_keys ?? raw.keysecondary) : []
  // SillyTavern writes use_regex on every entry it exports; there only /pattern/ keys are expressions.
  const sillyTavern = raw.key !== undefined || 'selectiveLogic' in extensions || 'position' in extensions
  const regex = (!sillyTavern && raw.use_regex === true) || [...keys, ...secondaryKeys].some((k) => SLASH_KEY.test(k))
  if (regex) notes.regexEntries++

  const name = str(raw.name) || str(raw.comment)
  const caseSensitive = bool(raw.case_sensitive) ?? bool(raw.caseSensitive) ?? bool(extensions.case_sensitive)
  const wholeWords = bool(extensions.match_whole_words) ?? bool(raw.matchWholeWords)
  const priority = num(raw.priority)
  return {
    id,
    ...(name && { name }),
    keys,
    ...(secondaryKeys.length && { secondaryKeys }),
    content,
    enabled: raw.disable !== true && raw.enabled !== false,
    ...(raw.constant === true && { constant: true }),
    ...(caseSensitive !== undefined && { caseSensitive }),
    ...(wholeWords !== undefined && { wholeWords }),
    ...(regex && { regex }),
    order: num(raw.insertion_order) ?? num(raw.order) ?? 100,
    ...(priority !== undefined && { priority }),
  }
}

const isBook = (value: unknown): value is Json =>
  isObject(value) && (Array.isArray(value.entries) || isObject(value.entries))

function readBook(book: Json, notes: ImportNotes): Lorebook {
  const source = Object.values(book.entries as Json | unknown[])
  const entries: LoreEntry[] = []
  let chars = 0
  for (const raw of source) {
    if (!isObject(raw) || entries.length >= LORE_LIMITS.entries) {
      notes.droppedEntries++
      continue
    }
    const entry = readEntry(raw, String(entries.length + 1), notes)
    for (const text of [entry.name ?? '', entry.content, ...entry.keys, ...(entry.secondaryKeys ?? [])]) {
      chars += text.length
    }
    if (chars > LORE_LIMITS.chars) throw new CardImportError('too-large')
    entries.push(entry)
  }
  const name = str(book.name)
  const scanDepth = clamp(num(book.scan_depth ?? book.scanDepth), 1, LORE_LIMITS.scanDepth)
  const tokenBudget = clamp(num(book.token_budget ?? book.tokenBudget), 0, LORE_LIMITS.tokenBudget)
  const recursive = bool(book.recursive_scanning ?? book.recursive)
  return {
    ...(name && { name }),
    ...(scanDepth !== undefined && { scanDepth }),
    ...(tokenBudget !== undefined && { tokenBudget }),
    ...(recursive !== undefined && { recursive }),
    entries,
  }
}

const newNotes = (): ImportNotes => ({ regexEntries: 0, ignoredDecorators: 0, droppedEntries: 0 })

// Card

const CHARACTER_FIELDS = [
  'description',
  'personality',
  'scenario',
  'first_mes',
  'mes_example',
  'system_prompt',
  'post_history_instructions',
]

/** Greetings are shown as messages, and a picture link there would be fetched. It becomes a plain link. */
const withoutPictures = (text: string) => text.replace(/!(?=\[)/g, '')

const withoutOriginal = (text: string) => text.replace(/\{\{\s*original\s*\}\}/gi, '').trim()

function composePrompt(data: Json): string {
  const section = (heading: string, text: string) => (text ? `${heading}:\n${text}` : '')
  const examples = str(data.mes_example)
    .replace(/<START>/gi, '\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return [
    withoutOriginal(str(data.system_prompt)) || DEFAULT_ROLE,
    section('Description', str(data.description)),
    section('Personality', str(data.personality)),
    section('Scenario', str(data.scenario)),
    section('Example dialogue', examples),
  ]
    .filter(Boolean)
    .join('\n\n')
}

function readCard(json: unknown, source: Source): ImportedCard {
  if (!isObject(json) || json.spec === 'lorebook_v3') throw new CardImportError('not-a-card')
  const data = isObject(json.data) ? json.data : json
  const book = isBook(data.character_book) ? data.character_book : undefined
  const spec = json.spec === 'chara_card_v2' || json.spec === 'chara_card_v3'
  if (!spec && !book && !CHARACTER_FIELDS.some((field) => str(data[field]))) throw new CardImportError('not-a-card')

  const nickname = str(data.nickname)
  const name = str(data.name) || nickname
  if (!name) throw new CardImportError('no-name')

  const notes = newNotes()
  const alternates = Array.isArray(data.alternate_greetings) ? data.alternate_greetings : []
  const finalInstructions = withoutOriginal(str(data.post_history_instructions))
  const creator = str(data.creator)
  const creatorNotes = str(data.creator_notes) || str(data.creatorcomment)
  const version = str(data.character_version)
  const picture = source.picture(json)
  return {
    name,
    tags: [...new Set(strings(data.tags))],
    prompt: composePrompt(data),
    character: {
      ...(nickname && { nickname }),
      greetings: [...new Set(strings([data.first_mes, ...alternates]).map(withoutPictures))],
      ...(finalInstructions && { finalInstructions }),
      ...(book && { lorebook: readBook(book, notes) }),
      ...(creator && { creator }),
      ...(creatorNotes && { creatorNotes }),
      ...(version && { version }),
    },
    ...(picture && { picture }),
    notes,
  }
}

export function readCharacterCard(bytes: Uint8Array): ImportedCard {
  return readFirst(bytes, readCard)
}

export function readLorebookFile(bytes: Uint8Array): ImportedLorebook {
  return readFirst(bytes, (json) => {
    if (!isObject(json)) throw new CardImportError('not-a-card')
    const data = isObject(json.data) ? json.data : json
    const book = isBook(data.character_book) ? data.character_book : isBook(data) ? data : undefined
    if (!book) throw new CardImportError('not-a-card')
    const notes = newNotes()
    return { lorebook: readBook(book, notes), notes }
  })
}
