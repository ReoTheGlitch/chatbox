import type { Message } from '@shared/types'

interface Row {
  threadId: string
  messageId: string
  parentMessageId?: string | null
  message: Message
}

/** Which reply shows the story state: only the latest that has one, or the latest reply that could get one. */
export function getStoryStatus(
  rows: readonly Row[],
  { activeThreadId, atTail, tracking }: { activeThreadId: string; atTail: boolean; tracking: boolean }
): Map<string, 'show' | 'offer'> {
  const result = new Map<string, 'show' | 'offer'>()
  // With newer messages not loaded, the latest state is unknown.
  if (!atTail) return result
  const path = rows.filter((row) => row.threadId === activeThreadId)
  for (let index = path.length - 1; index >= 0; index--) {
    if (!path[index].message.storyState) continue
    result.set(path[index].messageId, 'show')
    break
  }
  const last = path.at(-1)?.message
  const isReply = last?.role === 'assistant' && !last.isSummary && !last.error && (last.model || last.modelId)
  if (tracking && isReply && !last.storyState) result.set(last.id, 'offer')
  return result
}

/** Replies that open their thread and were not written by a model: greetings. */
export function getOpeningMessageIds(rows: readonly Row[]): Set<string> {
  const byId = new Map(rows.map((row) => [row.messageId, row]))
  const ids = new Set<string>()
  for (const { messageId, parentMessageId, message } of rows) {
    if (message.role !== 'assistant' || message.model || message.modelId) continue
    if (message.isSummary || message.isForkMarker) continue
    if (!parentMessageId || byId.get(parentMessageId)?.message.role === 'system') ids.add(messageId)
  }
  return ids
}
