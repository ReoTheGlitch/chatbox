import type { ImportedCard } from '@chatbox/core/story'
import type { CopilotDetail } from '@shared/types'
import { v4 as uuidv4 } from 'uuid'
import { currentBlobStorage } from '@/adapters/CurrentBlobStorage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { addOrUpdateMyCopilot, reloadCopilotDefinitions } from '@/stores/copilotStore'

export const MAX_PICTURE_SIZE = 5 * 1024 * 1024

export function pictureDataUrl(picture: NonNullable<ImportedCard['picture']>): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(new Blob([new Uint8Array(picture.bytes)], { type: picture.mediaType }))
  })
}

/** Stores the picture and the copilot; on failure neither is left behind. */
export async function saveImportedCard(card: ImportedCard): Promise<CopilotDetail> {
  const id = uuidv4()
  const { picture } = card
  const key =
    picture?.mediaType.startsWith('image/') && picture.bytes.length <= MAX_PICTURE_SIZE
      ? StorageKeyGenerator.picture(`copilot-icon:${id}`)
      : undefined
  const copilot: CopilotDetail = {
    id,
    name: card.name,
    prompt: card.prompt,
    description: card.description,
    tags: card.tags.length ? card.tags : undefined,
    avatar: key ? { type: 'storage-key', storageKey: key } : undefined,
    character: card.character,
  }
  try {
    if (key && picture) await currentBlobStorage.set(key, await pictureDataUrl(picture))
    await addOrUpdateMyCopilot(copilot)
  } catch (error) {
    if (key) await currentBlobStorage.remove(key).catch(() => undefined)
    // The list in memory already holds the copilot; reading storage again drops it.
    await reloadCopilotDefinitions().catch(() => undefined)
    throw error
  }
  return copilot
}
