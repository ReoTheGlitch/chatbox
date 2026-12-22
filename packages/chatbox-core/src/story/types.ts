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

/** A chat's own copy, in its settings, so that it travels with the chat when it syncs. */
export const SessionStorySchema = z.object({
  characterName: z.string(),
  userName: z.string().optional(),
  finalInstructions: z.string().optional(),
  lorebook: LorebookSchema.optional(),
})
export type SessionStory = z.infer<typeof SessionStorySchema>
