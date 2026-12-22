/** What a story chat's request needs from the chat's real path, which the request may hold only in part. */
import { SessionRowConflictError, type SessionTranscriptRequest } from '@chatbox/core/ports'
import { type SessionStory, type StoryState, sceneEntries, withoutScenes } from '@chatbox/core/story'
import type { Message } from '@shared/types'
import { rendererApplication } from '@/app/renderer-application'
import { getLogger } from '@/lib/utils'

const log = getLogger('story-memory')
const PAGE = 50
/** An older state no longer says where the story stands. */
const STATE_SEARCH_MESSAGES = 100

/** The messages of one thread's chosen path before `anchorId`, newest first; without it, from the end. */
export async function* walkPathBack(sessionId: string, anchorId?: string): AsyncGenerator<Message> {
  let anchor = anchorId
  for (let attempt = 1; ; attempt++) {
    try {
      for await (const message of readPathBack(sessionId, anchor)) {
        anchor = message.id
        yield message
      }
      return
    } catch (error) {
      // A reply streaming meanwhile moves the revision between pages: go on from the last one read.
      if (!(error instanceof SessionRowConflictError) || attempt >= 5) throw error
    }
  }
}

async function* readPathBack(sessionId: string, anchorId: string | undefined): AsyncGenerator<Message> {
  const { sessions } = rendererApplication
  let threadId: string
  let cursor: SessionTranscriptRequest['cursor']
  if (anchorId) {
    const at = await sessions.readSessionTranscriptWindow({ sessionId, origin: { messageId: anchorId }, limit: 1 })
    const row = at?.messages[0]
    if (!at?.older || !row) return
    threadId = row.threadId
    cursor = { ...at.older, limit: PAGE }
  } else {
    const current = await sessions.readSessionConversationState({ sessionId })
    if (!current) return
    threadId = current.activeThreadId
  }
  do {
    const page = await sessions.readSessionTranscriptWindow(
      cursor ? { sessionId, cursor, limit: PAGE } : { sessionId, origin: 'tail', limit: PAGE }
    )
    if (!page) return
    for (const row of page.messages.toReversed()) {
      if (row.threadId !== threadId) return
      yield row.message
    }
    cursor = page.older ?? undefined
  } while (cursor)
}

/** Which of these messages exist in the chat but not on the chosen path of their thread. */
export async function findOffPathIds(
  sessionId: string,
  messageIds: readonly string[],
  knownOnPath: ReadonlySet<string> = new Set()
): Promise<Set<string>> {
  const { sessions } = rendererApplication
  const offPath = new Set<string>()
  const unknown = [...new Set(messageIds)].filter((id) => !knownOnPath.has(id))
  for (let i = 0; i < unknown.length; i += 100) {
    const batch = unknown.slice(i, i + 100)
    const selected = new Set(
      (await sessions.readSessionSearchCandidates({ sessionId, messageIds: batch }))?.selectedMessageIds
    )
    const rest = batch.filter((id) => !selected.has(id))
    if (!rest.length) continue
    // Deleted messages are not returned: their scenes are kept.
    const existing = await sessions.readSessionMessages({ sessionId, messageIds: rest })
    for (const message of existing?.messages ?? []) offPath.add(message.id)
  }
  return offPath
}

async function findState(sessionId: string, before: readonly Message[], anchorId: string | undefined) {
  for (let i = before.length - 1; i >= 0; i--) {
    if (!before[i].isSummary && before[i].storyState) return before[i].storyState
  }
  if (!anchorId) return undefined
  let seen = 0
  for await (const message of walkPathBack(sessionId, anchorId)) {
    if (message.storyState) return message.storyState
    if (++seen >= STATE_SEARCH_MESSAGES) break
  }
  return undefined
}

/**
 * The story as this request should see it. `before` are the request's own messages before the reply
 * being written, `anchorId` that reply. Never throws: a reply matters more than its memory.
 */
export async function resolveStoryForRequest(
  sessionId: string,
  story: SessionStory,
  before: readonly Message[],
  anchorId: string | undefined
): Promise<{ story: SessionStory; state?: StoryState }> {
  let resolved = story
  let state: StoryState | undefined
  try {
    const scenes = sceneEntries(story.lorebook).flatMap((entry) => (entry.enabled ? (entry.scene ?? []) : []))
    if (story.lorebook && scenes.length) {
      const offPath = await findOffPathIds(
        sessionId,
        scenes.map((scene) => scene.lastMessageId),
        new Set(before.map((message) => message.id))
      )
      if (offPath.size) resolved = { ...story, lorebook: withoutScenes(story.lorebook, offPath) }
    }
    if (story.trackState) state = await findState(sessionId, before, anchorId)
  } catch (error) {
    log.warn('Story memory could not be read for this request:', error)
  }
  return { story: resolved, ...(state && { state }) }
}
