import { isEmptyMessage, isProtocolOnlyPart } from '@shared/utils/message'
import { cloneDeep } from 'lodash'
import type { Message } from '../types/session'
import { selectLore } from './lore'
import { applyMacros } from './macros'
import { renderStoryState } from './memory'
import {
  type CharacterProfile,
  LORE_LIMITS,
  type Lorebook,
  type LoreEntry,
  type SessionStory,
  type StoryState,
} from './types'

const START_TEXT = '[Start of the story]'

function visibleText(message: Message): string {
  return message.contentParts
    .flatMap((part) => (part.type === 'text' && !isProtocolOnlyPart(part) ? [part.text] : []))
    .join('\n')
}

// Time reminders are user-role messages the app adds itself (see system-reminder.ts).
const isReminder = (message: Message) => message.id.startsWith('time-gap-reminder-')

function expandLorebook(lorebook: Lorebook, names: { char: string; user?: string }): Lorebook {
  const expand = (text: string) => applyMacros(text, names)
  return {
    ...lorebook,
    entries: lorebook.entries.map((entry) => ({
      ...entry,
      keys: entry.keys.map(expand),
      secondaryKeys: entry.secondaryKeys?.map(expand),
      content: expand(entry.content).trim(),
    })),
  }
}

function joinContent(entries: LoreEntry[]): string {
  return entries
    .map((entry) => entry.content)
    .filter(Boolean)
    .join('\n\n')
}

function textMessage(id: string, role: Message['role'], text: string): Message {
  return { id, role, contentParts: [{ type: 'text', text }] }
}

const background = (content: string, note: string) =>
  `<story_background>\nBackground information for this story.${note}\n\n${content}\n</story_background>`

export function applyStoryToMessages(
  messages: Message[],
  story: SessionStory,
  options: {
    countTokens: (text: string) => number
    constantLore: 'system' | 'inline'
    /** The latest story state before the reply being written. */
    state?: StoryState
  }
): Message[] {
  const names = { char: story.characterName, user: story.userName }
  let systemLore = ''
  let inlineLore = ''
  if (story.lorebook) {
    const recent = messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.isSummary && !isReminder(m))
      .map(visibleText)
      .filter(Boolean)
    const { constant, triggered } = selectLore(expandLorebook(story.lorebook, names), recent, options.countTokens)
    if (options.constantLore === 'system') {
      systemLore = joinContent(constant)
      inlineLore = joinContent(triggered)
    } else {
      inlineLore = joinContent([...constant, ...triggered].sort((a, b) => a.order - b.order))
    }
  }
  // It changes every turn, so like the triggered lore it stays out of the system prompt.
  if (options.state) inlineLore = [renderStoryState(options.state), inlineLore].filter(Boolean).join('\n\n')
  const instructions = applyMacros(story.finalInstructions ?? '', names).trim()

  const before = inlineLore
    ? `${background(inlineLore, " It is not part of the user's message; use it without mentioning it.")}\n\n`
    : ''
  const after = instructions
    ? `\n\n<story_instructions>\nInstructions for your next reply, not part of the user's message:\n${instructions}\n</story_instructions>`
    : ''

  const result = [...messages]
  if (before || after) {
    let target = result.length - 1
    while (target >= 0 && (result[target].role !== 'user' || result[target].isSummary || isReminder(result[target]))) {
      target--
    }
    const added = (text: string) => (text ? [{ type: 'text' as const, text }] : [])
    if (target >= 0) {
      const message = result[target]
      result[target] = { ...message, contentParts: [...added(before), ...message.contentParts, ...added(after)] }
    } else {
      result.push(textMessage('story-context', 'user', `${before}${after}`.trim()))
    }
  }

  // Without a user turn before it, sequenceMessages quotes the greeting as if the user wrote it.
  const first = result.findIndex(
    (m) => m.role !== 'system' && (!isEmptyMessage(m) || m.contentParts.some((part) => part.type === 'tool-call'))
  )
  if (result[first]?.role === 'assistant') {
    result.splice(first, 0, textMessage('story-start', 'user', START_TEXT))
  }

  if (systemLore) {
    const text = background(systemLore, '')
    const index = result.findIndex((m) => m.role === 'system')
    if (index < 0) {
      result.unshift(textMessage('story-system', 'system', text))
    } else {
      const system = result[index]
      result[index] = { ...system, contentParts: [...system.contentParts, { type: 'text', text: `\n\n${text}` }] }
    }
  }
  return result
}

export function createSessionStory(
  copilot: { name: string; character?: CharacterProfile },
  userName?: string
): SessionStory | undefined {
  const { character } = copilot
  if (!character) return undefined
  return {
    characterName: character.nickname || copilot.name,
    ...(userName?.trim() && { userName: userName.trim() }),
    ...(character.finalInstructions && { finalInstructions: character.finalInstructions }),
    ...(character.lorebook && { lorebook: cloneDeep(character.lorebook) }),
    // Kept so that another greeting can be chosen in the running chat.
    ...(character.greetings.length > 0 &&
      character.greetings.join('').length <= LORE_LIMITS.chars && { greetings: [...character.greetings] }),
  }
}
