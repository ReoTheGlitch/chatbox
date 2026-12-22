import { applyMacros } from '@chatbox/core/story'
import type { Message } from '@shared/types'
import { modifyMessage } from './messages'

/** A greeting as the chat shows it. */
export const greetingText = (greeting: string, names: { char: string; user?: string }) =>
  applyMacros(greeting, names).trim()

export async function setGreeting(sessionId: string, message: Message, text: string): Promise<void> {
  await modifyMessage(sessionId, { ...message, contentParts: [{ type: 'text', text }] }, true)
}
