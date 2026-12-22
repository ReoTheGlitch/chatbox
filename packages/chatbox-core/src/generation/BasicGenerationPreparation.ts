import { buildContext, flattenToolCallPartsToText, selectMessagesBeforeTarget } from '@shared/context'
import type { AttachmentPolicy } from '@shared/context/attachments'
import { dropHistoryStartBeforeGreeting } from '@shared/context/model-projection'
import { getTokenizerType } from '@shared/token-estimation/tokenizer'
import type { Message, MessageContentParts } from '@shared/types'
import type { MemoryToolContext } from '@shared/types/agent-persona'
import { resolveRequestReasoningReplay } from '@shared/utils/reasoning-control'
import type { ToolSet } from 'ai'
import { applyStoryToMessages } from '../story/apply'
import type { SessionStory, StoryState } from '../story/types'
import type { GenerationPreparationPort, GenerationPreparationRequest } from './GenerationService'
import { textTokenCounter } from './mid-run-compaction'
import { prepareModelMessages } from './model-message-preparation'

export interface BasicGenerationToolPreparation {
  fallbackToolCallPart?: MessageContentParts[number]
  infoParts?: MessageContentParts
  instructions?: string
  tools: ToolSet
  memoryToolContext?: MemoryToolContext
}

export interface BasicGenerationPreparationOptions<TContext> {
  /** How the host's tools reach uploaded files. Omission means inline content only. */
  attachmentPolicy?: Pick<AttachmentPolicy, 'workspacePath'>
  /** Where a story chat's always-on lore goes; Work Mode keeps it with the triggered lore. */
  constantLore?: 'system' | 'inline'
  /** Story memory that needs the chat's stored path, which the request messages may hold only in part. */
  resolveStory?(
    sessionId: string,
    story: SessionStory,
    before: readonly Message[],
    replyId: string | undefined
  ): Promise<{ story: SessionStory; state?: StoryState }>
  prepareTools?(
    request: GenerationPreparationRequest<TContext>,
    promptMessages: Message[]
  ): Promise<BasicGenerationToolPreparation>
}

function injectInstructions(messages: Message[], instructions: string, createId: () => string): Message[] {
  const systemIndex = messages.findIndex((message) => message.role === 'system')
  if (systemIndex < 0) {
    return [
      {
        id: createId(),
        role: 'system',
        contentParts: [{ type: 'text', text: instructions }],
      },
      ...messages,
    ]
  }
  return messages.map((message, index) =>
    index === systemIndex
      ? {
          ...message,
          contentParts: [
            {
              type: 'text',
              text: `${message.contentParts
                .filter((part): part is Extract<MessageContentParts[number], { type: 'text' }> => part.type === 'text')
                .map((part) => part.text)
                .join('\n')}\n\n${instructions}`,
            },
          ],
        }
      : message
  )
}

/**
 * Portable preparation path for hosts that intentionally expose no desktop
 * Sandbox, MCP or Knowledge Base runtime. Context filtering, attachment
 * injection and AI SDK message conversion stay shared with the Renderer.
 */
export class BasicGenerationPreparation<TContext> implements GenerationPreparationPort<TContext> {
  constructor(private readonly options: BasicGenerationPreparationOptions<TContext> = {}) {}

  async prepare(request: GenerationPreparationRequest<TContext>) {
    const contextMessages = selectMessagesBeforeTarget(
      request.messages,
      request.targetMessageIndex,
      request.preserveLastPromptMessageToolCalls
    )
    const attachmentPolicy: AttachmentPolicy = {
      ...this.options.attachmentPolicy,
      modelSupportToolUseForFile: false,
      sandboxMode: false,
    }
    let promptMessages = await buildContext(contextMessages, {
      attachmentResolver: request.attachments,
      compactionPoints: request.compactionPoints,
      maxContextMessageCount: request.settings.maxContextMessageCount,
      ...attachmentPolicy,
      language: request.globalSettings.language,
    })
    const tools = (await this.options.prepareTools?.(request, promptMessages)) ?? { tools: {} }
    if (Object.keys(tools.tools).length === 0) {
      promptMessages = flattenToolCallPartsToText(promptMessages)
    }
    if (tools.instructions?.trim()) {
      promptMessages = injectInstructions(
        promptMessages,
        tools.instructions.trim(),
        () => `generation-instructions-${request.session.id}`
      )
    }
    const replay = resolveRequestReasoningReplay({
      provider: request.settings.provider,
      model: request.model,
      lastPromptMessage: promptMessages.at(-1),
      providerOptions: request.providerOptions,
    })
    const { story, provider } = request.settings
    let requestMessages = promptMessages
    if (story) {
      const replyIndex = request.preserveLastPromptMessageToolCalls
        ? request.targetMessageIndex - 1
        : request.targetMessageIndex
      const resolved = (await this.options.resolveStory?.(
        request.session.id,
        story,
        request.messages.slice(0, replyIndex),
        request.messages[replyIndex]?.id
      )) ?? { story }
      requestMessages = applyStoryToMessages(dropHistoryStartBeforeGreeting(promptMessages), resolved.story, {
        countTokens: textTokenCounter(getTokenizerType({ provider: provider ?? '', modelId: request.model.modelId })),
        constantLore: this.options.constantLore ?? 'system',
        state: resolved.state,
      })
    }
    const preparedMessages = await prepareModelMessages({
      messages: requestMessages,
      model: request.model,
      resolveImage: (storageKey) => request.attachments.read(storageKey),
      conversion: {
        ensureGoogleFunctionCallSignatures: request.model.apiStyle === 'google',
        ...replay.conversion,
      },
    })
    // Without a story the model's view replaces the prompt messages; with one they stay free of lore.
    if (!story) promptMessages = preparedMessages.promptMessages

    return {
      promptMessages,
      coreMessages: preparedMessages.coreMessages,
      tools: tools.tools,
      memoryToolContext: tools.memoryToolContext,
      chatOptions: {
        sessionId: request.session.id,
        agentMode: false,
        signal: request.signal,
        providerOptions: replay.providerOptions,
      },
      infoParts: tools.infoParts ?? [],
      fallbackToolCallPart: tools.fallbackToolCallPart,
      attachmentPolicy,
    }
  }
}
