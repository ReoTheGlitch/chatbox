/** Shared shapes for character cards and lorebooks. See docs/technical/character-cards-and-lore.md. */
import { z } from 'zod'

export const LORE_LIMITS = {
  entries: 5_000,
  /** Characters of all keys and texts in one lorebook. */
  chars: 1_000_000,
  scanDepth: 100,
  tokenBudget: 100_000,
} as const

export const DEFAULT_SCAN_DEPTH = 4
export const DEFAULT_LORE_TOKEN_BUDGET = 2_000

export const LoreEntrySchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  /** The entry is used when one of these appears in the recent messages. */
  keys: z.array(z.string()),
  /** When not empty, one of these must appear as well. */
  secondaryKeys: z.array(z.string()).optional(),
  content: z.string(),
  enabled: z.boolean(),
  /** Always used; keys are ignored. */
  constant: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  wholeWords: z.boolean().optional(),
  /** Keys are regular expressions. Those that are more than plain text are kept but never match. */
  regex: z.boolean().optional(),
  /** Lower numbers come first in the prompt. */
  order: z.number(),
  /** Higher numbers are kept first when the budget is short. */
  priority: z.number().optional(),
  /** Set on a scene summary: the messages it covers. See docs/technical/story-memory.md. */
  scene: z
    .object({
      firstMessageId: z.string(),
      lastMessageId: z.string(),
      /** The covered messages just before the last one, so that deleting it does not lose the place. */
      tailMessageIds: z.array(z.string()).optional(),
    })
    .optional(),
})
export type LoreEntry = z.infer<typeof LoreEntrySchema>

export const LorebookSchema = z.object({
  name: z.string().optional(),
  /** How many of the latest messages are searched for keys. */
  scanDepth: z.number().int().min(1).max(LORE_LIMITS.scanDepth).optional(),
  tokenBudget: z.number().int().min(0).max(LORE_LIMITS.tokenBudget).optional(),
  /** The text of a used entry is searched for keys too. */
  recursive: z.boolean().optional(),
  entries: z.array(LoreEntrySchema).max(LORE_LIMITS.entries),
})
export type Lorebook = z.infer<typeof LorebookSchema>

/** What a copilot made from a character card has besides its prompt, name and picture. */
export const CharacterProfileSchema = z.object({
  /** Replaces the copilot's name for `{{char}}`. */
  nickname: z.string().optional(),
  greetings: z.array(z.string()),
  /** Sent after the latest message, where models follow it best. */
  finalInstructions: z.string().optional(),
  lorebook: LorebookSchema.optional(),
  creator: z.string().optional(),
  creatorNotes: z.string().optional(),
  version: z.string().optional(),
})
export type CharacterProfile = z.infer<typeof CharacterProfileSchema>

export const STORY_STATE_LIMITS = { items: 20, chars: 300 } as const
const stateText = z.string().max(STORY_STATE_LIMITS.chars)
const stateList = z.array(stateText).max(STORY_STATE_LIMITS.items)

/** Where the story stands after a reply. Stored on that reply, so every branch has its own. */
export const StoryStateSchema = z.object({
  time: stateText.optional(),
  place: stateText.optional(),
  present: stateList,
  relationships: stateList,
  openThreads: stateList,
})
export type StoryState = z.infer<typeof StoryStateSchema>

/** A chat's own copy, in its settings, so that it travels with the chat when it syncs. */
export const SessionStorySchema = z.object({
  characterName: z.string(),
  userName: z.string().optional(),
  finalInstructions: z.string().optional(),
  lorebook: LorebookSchema.optional(),
  /** All greetings of the character, placeholders kept, so that another one can be chosen later. */
  greetings: z.array(z.string()).optional(),
  /** Update the story state after each reply. Costs one more model call per reply. */
  trackState: z.boolean().optional(),
})
export type SessionStory = z.infer<typeof SessionStorySchema>
