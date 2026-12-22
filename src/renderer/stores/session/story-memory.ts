/** Scene summaries and story state of a chat. See docs/technical/story-memory.md. */
import { createSummaryModel } from '@chatbox/core/application/context'
import { textTokenCounter } from '@chatbox/core/generation'
import { resolveSessionMode } from '@chatbox/core/session/mode-policy'
import {
  chooseSceneRange,
  fitFromEnd,
  isStoryMessage,
  LORE_LIMITS,
  type LoreEntry,
  normalizeStoryState,
  parseSceneAnswer,
  parseStoryState,
  type SceneRange,
  type SessionStory,
  type StoryState,
  sceneEndIds,
  sceneEntries,
  scenePrompt,
  statePrompt,
  storyText,
  transcriptBlocks,
  withoutScenes,
} from '@chatbox/core/story'
import { getTokenizerType } from '@shared/token-estimation/tokenizer'
import type { Message, SessionSettings } from '@shared/types'
import { v4 as uuidv4 } from 'uuid'
import { create } from 'zustand'
import { createModel } from '@/adapters'
import { rendererApplication } from '@/app/renderer-application'
import { getLogger } from '@/lib/utils'
import { getEffectiveContextWindow } from '@/packages/context-management/context-pressure'
import { pickSummaryModelSettings } from '@/packages/context-management/summary-generator'
import { convertToModelMessages } from '@/packages/model-calls/message-utils'
import { settingsStore } from '../settingsStore'
import { getSessionHeader, getSessionSettings } from './session-settings'
import { findOffPathIds, walkPathBack } from './story-request'

export type { SceneRange }

export interface SceneDraft {
  range: SceneRange
  name: string
  content: string
  /** Messages at the start of the range that did not fit the model and were not read. */
  omittedMessages?: number
  /** Saved with the entry; see `scene` in the lorebook types. */
  tailMessageIds?: string[]
}

/** A newer reply's request can take the place of one that is still waiting. */
export type StoryStateResult = 'stored' | 'failed' | 'replaced'

export class StoryMemoryError extends Error {
  constructor(
    readonly code: 'nothing-to-summarize' | 'model' | 'empty' | 'changed' | 'full',
    options?: { cause?: unknown }
  ) {
    super(code, options)
    this.name = 'StoryMemoryError'
  }
}

export const useStoryStateActivity = create<{ pending: Record<string, true> }>()(() => ({ pending: {} }))

const log = getLogger('story-memory')
/** Room kept for the answer and the fixed words of the prompt. */
const OUTPUT_TOKENS = 4_000
const PROMPT_TOKENS = 600
/** For a model whose context window is not known. */
const UNKNOWN_WINDOW = 128_000
const SCENE_MESSAGES = 5_000
const STATE_MESSAGES = 60
const SCENE_TAIL_IDS = 20
const STATE_TIMEOUT_MS = 180_000

interface Prompt {
  system: string
  user: string
}

async function askModel(
  sessionId: string,
  sessionSettings: SessionSettings,
  blocks: string[],
  buildPrompt: (transcript: string[]) => Prompt,
  options: { signal: AbortSignal; onText?: (text: string) => void }
): Promise<{ text: string; omitted: number }> {
  const count = textTokenCounter('default')
  const fixed = buildPrompt([])
  const overhead = count(`${fixed.system}\n${fixed.user}`) + PROMPT_TOKENS + OUTPUT_TOKENS
  const total = blocks.reduce((sum, block) => sum + count(block), 0)
  const globalSettings = settingsStore.getState().getSettings()
  const windowOf = (provider: string | undefined, modelId: string | undefined) =>
    getEffectiveContextWindow(globalSettings, provider, modelId)
  const settings = pickSummaryModelSettings(globalSettings, sessionSettings, (window) => {
    return !window || overhead + total <= window
  })
  const contextWindow = windowOf(settings.provider, settings.modelId)
  const countForModel = textTokenCounter(
    getTokenizerType({ provider: settings.provider ?? '', modelId: settings.modelId ?? '' })
  )
  const window = contextWindow ?? UNKNOWN_WINDOW
  // A small window leaves less for the answer rather than nothing for the story.
  const budget = Math.max(window - overhead, Math.floor(window / 3))
  const { kept, omitted } = fitFromEnd(blocks, budget, countForModel)
  const prompt = buildPrompt(kept)

  const { model, providerOptions } = await createSummaryModel(settings, createModel, OUTPUT_TOKENS)
  const message = (role: Message['role'], text: string): Message => ({
    id: `story-${role}`,
    role,
    contentParts: [{ type: 'text', text }],
  })
  const messages = model.isSupportSystemMessage()
    ? [message('system', prompt.system), message('user', prompt.user)]
    : [message('user', `${prompt.system}\n\n${prompt.user}`)]
  const answerText = (parts: Message['contentParts'] | undefined) =>
    storyText({ id: 'story-answer', role: 'assistant', contentParts: parts ?? [] })
  const result = await model.chat(await convertToModelMessages(messages, { modelSupportVision: false }), {
    sessionId,
    signal: options.signal,
    providerOptions,
    onResultChange: (data) => {
      if (data.contentParts) options.onText?.(answerText(data.contentParts))
    },
  })
  options.signal.throwIfAborted()
  return { text: answerText(result.contentParts), omitted }
}

export async function draftScene(
  sessionId: string,
  options: { signal: AbortSignal; onText?: (text: string) => void }
): Promise<SceneDraft> {
  const settings = await getSessionSettings(sessionId)
  const story = settings.story
  const scenes = sceneEntries(story?.lorebook)
  const offPath = await findOffPathIds(
    sessionId,
    scenes.flatMap((entry) => entry.scene?.lastMessageId ?? [])
  )
  const applicable = story?.lorebook && withoutScenes(story.lorebook, offPath)
  const ends = sceneEndIds(applicable)
  const path: Message[] = []
  for await (const message of walkPathBack(sessionId)) {
    if (ends.has(message.id) || path.length >= SCENE_MESSAGES) break
    path.push(message)
  }
  path.reverse()
  const range = chooseSceneRange(path, undefined)
  if (!range) throw new StoryMemoryError('nothing-to-summarize')

  let answer: { text: string; omitted: number }
  try {
    const earlier = sceneEntries(applicable)
      .filter((entry) => entry.enabled)
      .sort((a, b) => a.order - b.order)
      .map((entry) => `${entry.name ?? ''}\n${entry.content}`.trim())
    const count = textTokenCounter('default')
    // Background only: the newest few are enough and leave room for the part being summed up.
    const earlierScenes = fitFromEnd(earlier, 2_000, count).kept
    answer = await askModel(
      sessionId,
      settings,
      transcriptBlocks(path, { char: story?.characterName, user: story?.userName }),
      (transcript) => scenePrompt({ transcript, earlierScenes }),
      options
    )
  } catch (error) {
    throw new StoryMemoryError('model', { cause: error })
  }
  const parsed = parseSceneAnswer(answer.text)
  if (!parsed) throw new StoryMemoryError('empty')
  const current = await rendererApplication.sessions.readSessionConversationState({
    sessionId,
    messageIds: [range.firstMessageId, range.lastMessageId],
  })
  const onPath = new Set(current?.matchedMessageIds)
  if (!onPath.has(range.firstMessageId) || !onPath.has(range.lastMessageId)) throw new StoryMemoryError('changed')
  const tailMessageIds = path
    .filter(isStoryMessage)
    .slice(-SCENE_TAIL_IDS - 1, -1)
    .map((message) => message.id)
  return {
    range,
    ...parsed,
    ...(answer.omitted && { omittedMessages: answer.omitted }),
    ...(tailMessageIds.length && { tailMessageIds }),
  }
}

export async function saveScene(sessionId: string, draft: SceneDraft, keys?: string[]): Promise<void> {
  const { firstMessageId, lastMessageId } = draft.range
  const end = await rendererApplication.sessions.readSessionMessages({ sessionId, messageIds: [lastMessageId] })
  if (!end?.messages.length) throw new StoryMemoryError('changed')
  const content = draft.content.trim()
  if (!content) throw new StoryMemoryError('empty')
  const usedKeys = keys?.map((key) => key.trim()).filter(Boolean) ?? []

  await rendererApplication.sessions.updateSessionHeader(sessionId, (current) => {
    if (!current) throw new StoryMemoryError('changed')
    const story: SessionStory = current.settings?.story ?? { characterName: '' }
    const entries = story.lorebook?.entries ?? []
    // Saving the same range again replaces its summary.
    const previous = entries.find(
      (entry) => entry.scene?.firstMessageId === firstMessageId && entry.scene.lastMessageId === lastMessageId
    )
    const highest = (values: number[]) => values.reduce((max, value) => Math.max(max, value), 0)
    const entry: LoreEntry = {
      id: previous?.id ?? uuidv4(),
      name: draft.name.trim(),
      keys: usedKeys,
      content,
      enabled: true,
      constant: !usedKeys.length,
      order: previous?.order ?? highest(entries.map((item) => item.order)) + 1,
      priority: previous?.priority ?? highest(sceneEntries(story.lorebook).map((item) => item.priority ?? 0)) + 1,
      scene: {
        firstMessageId,
        lastMessageId,
        ...(draft.tailMessageIds?.length && { tailMessageIds: draft.tailMessageIds }),
      },
    }
    const next = previous ? entries.map((item) => (item === previous ? entry : item)) : [...entries, entry]
    const chars = next.reduce((sum, item) => sum + item.content.length + item.keys.join('').length, 0)
    if (next.length > LORE_LIMITS.entries || chars > LORE_LIMITS.chars) throw new StoryMemoryError('full')
    return {
      ...current,
      settings: { ...current.settings, story: { ...story, lorebook: { ...story.lorebook, entries: next } } },
    }
  })
}

async function readMessage(sessionId: string, messageId: string): Promise<Message | undefined> {
  return (await rendererApplication.sessions.readSessionMessages({ sessionId, messageIds: [messageId] }))?.messages[0]
}

/** What must be unchanged for a finished state to still belong to the reply. */
const fingerprint = (message: Message) =>
  JSON.stringify([storyText(message), !!message.generating, message.storyState ?? null])

async function makeState(sessionId: string, messageId: string): Promise<boolean> {
  try {
    const reply = await readMessage(sessionId, messageId)
    if (!reply || reply.role !== 'assistant' || reply.generating || reply.error || !storyText(reply)) return false
    const before = fingerprint(reply)
    const settings = await getSessionSettings(sessionId)

    const since: Message[] = [reply]
    let previous: StoryState | undefined
    for await (const message of walkPathBack(sessionId, messageId)) {
      previous = message.storyState
      if (previous || since.length >= STATE_MESSAGES) break
      since.unshift(message)
    }
    const { text } = await askModel(
      sessionId,
      settings,
      transcriptBlocks(since, { char: settings.story?.characterName, user: settings.story?.userName }),
      (transcript) => statePrompt({ previous, transcript }),
      { signal: AbortSignal.timeout(STATE_TIMEOUT_MS) }
    )
    const state = parseStoryState(text)
    if (!state) return false

    const current = await readMessage(sessionId, messageId)
    if (!current || fingerprint(current) !== before) return false
    if ((await findOffPathIds(sessionId, [messageId])).has(messageId)) return false
    let stored = false
    await rendererApplication.sessions.updateMessage(sessionId, messageId, (latest) => {
      if (!latest) throw new StoryMemoryError('changed')
      if (fingerprint(latest) !== before) return latest
      stored = true
      return { ...latest, storyState: state }
    })
    return stored
  } catch (error) {
    log.warn('The story state could not be updated:', error)
    return false
  }
}

interface Job {
  messageId: string
  promise: Promise<StoryStateResult>
  resolve: (result: StoryStateResult) => void
}

const queues = new Map<string, { running: Job; waiting?: Job }>()

function createJob(messageId: string): Job {
  let resolve: Job['resolve'] = () => {}
  const promise = new Promise<StoryStateResult>((done) => {
    resolve = done
  })
  return { messageId, promise, resolve }
}

function setPending(messageId: string, pending: boolean) {
  useStoryStateActivity.setState((state) => {
    const next = { ...state.pending }
    if (pending) next[messageId] = true
    else delete next[messageId]
    return { pending: next }
  })
}

async function run(sessionId: string, job: Job) {
  const stored = await makeState(sessionId, job.messageId)
  setPending(job.messageId, false)
  job.resolve(stored ? 'stored' : 'failed')
  const next = queues.get(sessionId)?.waiting
  if (next) {
    queues.set(sessionId, { running: next })
    void run(sessionId, next)
  } else {
    queues.delete(sessionId)
  }
}

/** One update per chat at a time; a newer request replaces one that is still waiting. */
export function updateStoryState(sessionId: string, messageId: string): Promise<StoryStateResult> {
  const queue = queues.get(sessionId)
  if (queue?.waiting?.messageId === messageId) return queue.waiting.promise
  if (queue?.running.messageId === messageId) return queue.running.promise
  const job = createJob(messageId)
  setPending(messageId, true)
  if (!queue) {
    queues.set(sessionId, { running: job })
    void run(sessionId, job)
  } else {
    if (queue.waiting) {
      setPending(queue.waiting.messageId, false)
      queue.waiting.resolve('replaced')
    }
    queue.waiting = job
  }
  return job.promise
}

/** For the generation host, after a reply is saved. Returns at once. */
export function updateStoryStateAfterReply(sessionId: string, reply: Message): void {
  if (reply.error) return
  void (async () => {
    try {
      const header = await getSessionHeader(sessionId)
      if (!header?.settings?.story?.trackState) return
      if (resolveSessionMode(header.settings.agentMode?.value) !== 'chat') return
      await updateStoryState(sessionId, reply.id)
    } catch (error) {
      log.warn('The story state could not be updated:', error)
    }
  })()
}

export async function setStoryState(
  sessionId: string,
  messageId: string,
  state: StoryState | undefined
): Promise<void> {
  const storyState = normalizeStoryState(state)
  await rendererApplication.sessions.updateMessage(sessionId, messageId, (current) => {
    if (!current) throw new StoryMemoryError('changed')
    return { ...current, storyState }
  })
}
