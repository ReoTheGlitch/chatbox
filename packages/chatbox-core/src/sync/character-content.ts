/** What counts as a change to a character. The fields: docs/technical/lan-sync-characters.md. */
import type { CopilotDetail, ImageSource } from '@shared/types'
import { isCopilotDetail } from '../application/copilots/CopilotService'
import { CharacterProfileSchema } from '../story/types'
import type { ContentHashResolver } from './content-fingerprint'
import { CanonicalHasher } from './content-fingerprint-encoding'

export const CHARACTER_FINGERPRINT_VERSION = 'c1'

export const CHARACTER_TEXT_FIELDS = ['picUrl', 'description', 'sourceId'] as const
export const CHARACTER_PICTURE_FIELDS = ['avatar', 'backgroundImage'] as const
/** Compared, sent and taken over. */
export const CHARACTER_COMPARED_FIELDS = [
  'name',
  'prompt',
  ...CHARACTER_TEXT_FIELDS,
  ...CHARACTER_PICTURE_FIELDS,
  'screenshots',
  'tags',
  'character',
] as const satisfies readonly (keyof CopilotDetail)[]

export type CharacterFingerprint =
  | { ok: true; fingerprint: string }
  | { ok: false; reason: 'damaged' }
  | { ok: false; reason: 'unresolved-attachments'; storageKeys: string[] }

/** The outline and the stored profile can both be read. */
export const isSoundCharacter = (value: unknown): value is CopilotDetail =>
  isCopilotDetail(value) && (value.character === undefined || CharacterProfileSchema.safeParse(value.character).success)

const pictures = (copilot: CopilotDetail): ImageSource[] =>
  [copilot.avatar, copilot.backgroundImage, ...(copilot.screenshots ?? [])].filter((image) => image !== undefined)

/** The keys of the stored pictures of a sound character. */
export function characterBlobKeys(copilot: CopilotDetail): string[] {
  const keys = pictures(copilot).flatMap((image) =>
    image.type === 'storage-key' && image.storageKey ? [image.storageKey] : []
  )
  return [...new Set(keys)]
}

/**
 * Covers the compared fields only: not the id, so that a conflict copy has its original's fingerprint. A stored
 * picture counts by its content. An empty text or list is the same as none, because an editor may add one.
 */
export function fingerprintCharacter(copilot: CopilotDetail, resolve: ContentHashResolver): CharacterFingerprint {
  try {
    if (!isSoundCharacter(copilot)) return { ok: false, reason: 'damaged' }
    const unresolved = new Set<string>()
    const picture = (image: ImageSource) => {
      if (image.type === 'url') return { url: image.url }
      if (!image.storageKey) return { hash: '' }
      const hash = resolve(image.storageKey)
      if (!hash) unresolved.add(image.storageKey)
      return { hash: hash ?? '' }
    }
    const content: Record<string, unknown> = {
      name: copilot.name,
      prompt: copilot.prompt,
      character: copilot.character,
    }
    for (const field of CHARACTER_TEXT_FIELDS) content[field] = copilot[field] || undefined
    for (const field of CHARACTER_PICTURE_FIELDS) {
      const image = copilot[field]
      content[field] = image && picture(image)
    }
    if (copilot.screenshots?.length) content.screenshots = copilot.screenshots.map(picture)
    if (copilot.tags?.length) content.tags = copilot.tags
    const hasher = new CanonicalHasher()
    hasher.value(content)
    const digest = hasher.digestHex()
    if (unresolved.size) return { ok: false, reason: 'unresolved-attachments', storageKeys: [...unresolved].sort() }
    return { ok: true, fingerprint: `${CHARACTER_FINGERPRINT_VERSION}:${digest}` }
  } catch {
    return { ok: false, reason: 'damaged' }
  }
}
