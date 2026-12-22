import { sequenceMessages } from '@shared/utils/message'
import { describe, expect, it } from 'vitest'
import type { Message } from '../types/session'
import { applyStoryToMessages, createSessionStory } from './apply'
import type { LoreEntry, SessionStory } from './types'

const msg = (id: string, role: Message['role'], text: string): Message => ({
  id,
  role,
  contentParts: [{ type: 'text', text }],
})
const text = (message: Message) =>
  message.contentParts.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join('')
const entry = (id: string, extra: Partial<LoreEntry> = {}): LoreEntry => ({
  id,
  keys: [id],
  content: `about ${id}`,
  enabled: true,
  order: 0,
  ...extra,
})
const story: SessionStory = {
  characterName: 'Vell',
  userName: 'Sam',
  finalInstructions: 'Stay as {{char}}.',
  lorebook: {
    entries: [
      entry('gate', { content: '{{char}} guards the gate.' }),
      entry('sky', { constant: true, content: 'The sky is green.', order: 5 }),
      entry('secret'),
    ],
  },
}
const options = { countTokens: (value: string) => value.length, constantLore: 'system' as const }

describe('applyStoryToMessages', () => {
  const chat = [msg('s', 'system', 'Be Vell.'), msg('g', 'assistant', 'Evening.'), msg('u', 'user', 'Open the gate.')]

  it('adds lore before and instructions after the latest user text, without mutating', () => {
    const before = structuredClone(chat)
    const result = applyStoryToMessages(chat, story, options)
    expect(chat).toEqual(before)
    const sent = sequenceMessages(result)
    expect(sent.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(text(sent[0])).toMatch(/^Be Vell\.\n\n<story_background>[\s\S]*The sky is green\./)
    expect(text(sent[1])).toBe('[Start of the story]')
    expect(text(sent[2])).toBe('Evening.')
    expect(text(sent[3])).toMatch(
      /^<story_background>[\s\S]*Vell guards the gate\.\n<\/story_background>\n\nOpen the gate\.\n\n<story_instructions>[\s\S]*Stay as Vell\./
    )
  })

  it('puts constant entries with the triggered ones when inline', () => {
    const result = applyStoryToMessages(chat, story, { ...options, constantLore: 'inline' })
    expect(text(result[0])).toBe('Be Vell.')
    expect(text(result.at(-1) as Message)).toMatch(/guards the gate\.\n\nThe sky is green\./)
  })

  it('creates a system message when there is none', () => {
    const result = applyStoryToMessages([msg('u', 'user', 'Hi')], story, options)
    expect(result.map((m) => m.role)).toEqual(['system', 'user'])
  })

  it('appends a user message when there is none', () => {
    const result = applyStoryToMessages([msg('g', 'assistant', 'The gate creaks.')], story, options)
    const sent = sequenceMessages(result)
    expect(sent.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(text(sent[3])).toContain('guards the gate')
  })

  it('scans neither system, summaries, reasoning, tool calls nor reminders', () => {
    const messages: Message[] = [
      msg('s', 'system', 'secret'),
      { ...msg('m', 'user', 'secret'), isSummary: true },
      msg('u', 'user', 'Hello'),
      {
        id: 'a',
        role: 'assistant',
        contentParts: [
          { type: 'reasoning', text: 'secret' },
          { type: 'tool-call', state: 'result', toolCallId: 't', toolName: 'f', args: 'secret', result: 'secret' },
        ],
      },
      msg('time-gap-reminder-1', 'user', 'secret'),
    ]
    const result = applyStoryToMessages(messages, story, options)
    expect(JSON.stringify(result)).not.toContain('about secret')
    // The tool history comes after the latest user message, which still gets the blocks.
    expect(text(result[2])).toContain('Stay as Vell.')
    expect(text(result[4])).toBe('secret')
  })

  it('only fixes the greeting when there is no story content', () => {
    const plain = { characterName: 'Vell' }
    const users = [msg('u', 'user', 'Hi')]
    expect(applyStoryToMessages(users, plain, options)).toEqual(users)
    expect(applyStoryToMessages(chat, plain, options).map((m) => m.id)).toEqual(['s', 'story-start', 'g', 'u'])
    const withEmpty = [msg('e', 'user', ''), msg('g', 'assistant', 'Hello')]
    expect(sequenceMessages(applyStoryToMessages(withEmpty, plain, options))[1]).toMatchObject({ role: 'assistant' })
  })
})

describe('createSessionStory', () => {
  it('copies the character', () => {
    const character = { greetings: [], nickname: 'Vee', finalInstructions: 'x', lorebook: story.lorebook }
    const result = createSessionStory({ name: 'Vell', character }, 'Sam')
    expect(result).toEqual({ characterName: 'Vee', userName: 'Sam', finalInstructions: 'x', lorebook: story.lorebook })
    expect(result?.lorebook?.entries[0]).not.toBe(story.lorebook?.entries[0])
    expect(createSessionStory({ name: 'Vell' })).toBeUndefined()
  })
})

describe('story state and greetings', () => {
  const chat = [msg('s', 'system', 'Be Vell.'), msg('u', 'user', 'Open the gate.')]
  const state = { place: 'the north gate', present: ['Vell'], relationships: [], openThreads: ['the key'] }

  it('puts the state before the triggered lore, out of the system prompt', () => {
    const [system, user] = applyStoryToMessages(chat, story, { ...options, state })
    expect(text(system)).not.toContain('north gate')
    expect(text(user)).toMatch(/^<story_background>\n[\s\S]*Place: the north gate[\s\S]*guards the gate/)
  })

  it('adds the state to a story without a lorebook', () => {
    const result = applyStoryToMessages(chat, { characterName: 'Vell' }, { ...options, state })
    expect(text(result[1])).toContain('Open threads:\n- the key')
  })

  it('keeps the greetings of a new chat', () => {
    const character = { greetings: ['Hello, {{user}}.', 'Again.'] }
    expect(createSessionStory({ name: 'Vell', character })?.greetings).toEqual(character.greetings)
    expect(createSessionStory({ name: 'Vell', character: { greetings: [] } })).toEqual({ characterName: 'Vell' })
  })
})
