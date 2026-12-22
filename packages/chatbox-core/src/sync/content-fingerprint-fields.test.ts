import { describe, expect, it } from 'vitest'
import { SessionSettingsSchema } from '../domain/settings/settings-schema'
import {
  CompactionPointSchema,
  MessageContentPartSchema,
  MessageFileSchema,
  MessageForkListSchema,
  MessageForkSchema,
  MessageLinkSchema,
  MessagePictureSchema,
  MessageSchema,
  type Session,
  SessionSchema,
  SessionThreadSchema,
} from '../types/session'
import { fingerprintSessionContent } from './content-fingerprint'

/**
 * Every schema field with two different values. `in` means the fingerprint must
 * differ between them, `out` that it must not. A new schema field fails here
 * until it is classified and added to docs/technical/lan-sync-fingerprint.md.
 */
type Rule = ['in' | 'out', unknown, unknown]
type Table = Record<string, Rule>
type Fields = Record<string, unknown>

const included = (a: unknown = 'a', b: unknown = 'b'): Rule => ['in', a, b]
const excluded = (a: unknown = 'a', b: unknown = 'b'): Rule => ['out', a, b]

const text = (id: string, extra: Fields = {}) => ({
  id,
  role: 'user',
  contentParts: [{ type: 'text', text: id }],
  ...extra,
})
const session = (extra: Fields = {}) =>
  ({ id: 'chat', name: 'Invented', messages: [text('m')], ...extra }) as unknown as Session
const withMessage = (extra: Fields) => session({ messages: [text('m', extra)] })
const summary = text('sum', { isSummary: true })
const forked = (fork: Fields = {}, list: Fields = {}) =>
  session({
    messageForksHash: {
      m: {
        position: 0,
        createdAt: 1,
        lists: [
          { id: 'x', messages: [] },
          { id: 'y', messages: [text('other')], ...list },
          { id: 'z', messages: [text('third')] },
        ],
        ...fork,
      },
    },
  })

function fingerprint(value: Session): string {
  const result = fingerprintSessionContent(value, (key) => `hash-${key}`)
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.fingerprint
}

function check(table: Table, place: (field: string, value: unknown) => Session): void {
  it.each(Object.entries(table))('%s', (field, [rule, a, b]) => {
    const left = fingerprint(place(field, a))
    const right = fingerprint(place(field, b))
    if (rule === 'in') expect(left).not.toBe(right)
    else expect(left).toBe(right)
  })
}

function classifies(name: string, shape: object, table: Table): void {
  it(`classifies every ${name} field`, () => {
    expect(Object.keys(table).sort()).toEqual(Object.keys(shape).sort())
  })
}

describe('session fields', () => {
  const table: Table = {
    id: excluded(),
    type: included('chat', 'picture'),
    name: included(),
    folderId: excluded(),
    picUrl: included(),
    starred: included(true, false),
    hidden: included(true, false),
    archivedAt: excluded(1, 2),
    copilotId: included(),
    assistantAvatarKey: included(),
    assistantName: included(),
    backgroundImage: included({ type: 'url', url: 'a' }, { type: 'url', url: 'b' }),
    settings: included({ temperature: 0 }, { temperature: 1 }),
    threadName: included(),
    messages: included([text('a')], [text('b')]),
    threads: included([], [{ id: 't', name: 'n', createdAt: 1, messages: [] }]),
    messageForksHash: included({}, forked().messageForksHash),
    compactionPoints: included([], [{ summaryMessageId: 'sum', boundaryMessageId: 'm', createdAt: 1 }]),
  }
  classifies('session', SessionSchema.shape, table)
  check(table, (field, value) => session({ messages: [text('m'), summary], [field]: value }))
  check({ aFieldFromTheFuture: included() }, (field, value) => session({ [field]: value }))
})

describe('thread fields', () => {
  const table: Table = {
    id: excluded(),
    name: included(),
    messages: included([text('a')], [text('b')]),
    createdAt: excluded(1, 2),
    compactionPoints: included([], [{ summaryMessageId: 'sum', boundaryMessageId: 'sum', createdAt: 1 }]),
    sessionPromptContextSnapshot: excluded({ soul: 'a' }, { soul: 'b' }),
  }
  classifies('thread', SessionThreadSchema.shape, table)
  const place = (field: string, value: unknown) =>
    session({ threads: [{ id: 't', name: 'n', createdAt: 1, messages: [summary], [field]: value }] })
  check(table, place)
  check({ aFieldFromTheFuture: included() }, place)
})

describe('message fields', () => {
  const file = (name: string) => [{ id: 'f', name, fileType: 't' }]
  const link = (title: string) => [{ id: 'l', url: 'u', title }]
  const table: Table = {
    id: included(),
    role: included('user', 'assistant'),
    name: included(),
    generating: excluded(true, false),
    aiProvider: included(),
    aiProviderName: included(),
    model: included(),
    modelId: included(),
    style: included(),
    files: included(file('a'), file('b')),
    links: included(link('a'), link('b')),
    reasoningContent: included(),
    contentParts: included([{ type: 'text', text: 'a' }], [{ type: 'text', text: 'b' }]),
    isStreamingMode: included(true, false),
    errorCode: included(1, 2),
    error: included(),
    errorExtra: included({ a: 1 }, { a: 2 }),
    status: excluded([{ type: 'sending_file' }], []),
    backgroundTask: included({ id: 'a' }, { id: 'b' }),
    steered: included(true, false),
    wordCount: excluded(1, 2),
    tokenCount: excluded(1, 2),
    tokensUsed: excluded(1, 2),
    usage: excluded({ totalTokens: 1 }, { totalTokens: 2 }),
    timestamp: excluded(1, 2),
    firstTokenLatency: excluded(1, 2),
    generationDuration: excluded(1, 2),
    finishReason: included(),
    tokenCountMap: excluded({ default: 1 }, { default: 2 }),
    tokenCalculatedAt: excluded({ default: 1 }, { default: 2 }),
    tokenCountApproximate: excluded({ default: true }, { default: false }),
    updatedAt: excluded(1, 2),
    isSummary: included(true, false),
    compactedFiles: included(file('a'), file('b')),
    compactedLinks: included(link('a'), link('b')),
    isForkMarker: included(true, false),
    forkedFromSessionId: included(),
    feedback: included('like', 'dislike'),
    storyState: included(
      { place: 'mill', present: [], relationships: [], openThreads: [] },
      { place: 'pier', present: [], relationships: [], openThreads: [] }
    ),
  }
  classifies('message', MessageSchema.shape, table)
  const place = (field: string, value: unknown) => withMessage({ [field]: value })
  check(table, place)
  check({ aFieldFromTheFuture: included() }, place)
})

describe('content part fields', () => {
  const tables: Record<string, Table> = {
    text: {
      type: included('text', 'info'),
      text: included(),
      providerMetadata: included({ p: { k: 'a' } }, { p: { k: 'b' } }),
      stepIndex: included(1, 2),
      protocolOnly: included(true, undefined),
    },
    image: {
      type: included('image', 'info'),
      storageKey: included(),
      url: included(),
      stepIndex: included(1, 2),
      ocrResult: excluded(),
    },
    info: { type: included('info', 'text'), text: included(), values: included({ a: 1 }, { a: 2 }) },
    'agent-mode-suggestion': { type: included('agent-mode-suggestion', 'info'), reason: included() },
    reasoning: {
      type: included('reasoning', 'text'),
      text: included(),
      stepIndex: included(1, 2),
      providerMetadata: included({ p: { k: 'a' } }, { p: { k: 'b' } }),
      protocolOnly: included(true, undefined),
      startTime: excluded(1, 2),
      duration: excluded(1, 2),
    },
    'tool-call': {
      type: included('tool-call', 'info'),
      state: included('result', 'error'),
      toolCallId: included(),
      toolName: included(),
      args: included({ a: 1 }, { a: 2 }),
      memoryToolContext: included({ enabled: true }, { enabled: false }),
      providerMetadata: included({ p: { k: 'a' } }, { p: { k: 'b' } }),
      resultProviderMetadata: included({ p: { k: 'a' } }, { p: { k: 'b' } }),
      providerExecuted: included(true, false),
      stepIndex: included(1, 2),
      result: included('a', 'b'),
      startTime: excluded(1, 2),
      duration: excluded(1, 2),
      pauseReason: included({ type: 'tool_call_limit', maxToolCalls: 1 }, undefined),
      resultStorageKey: included(),
      resultImageStorageKey: included(),
      resultImageMediaType: included(),
    },
  }
  it('knows every part type', () => {
    expect(MessageContentPartSchema.options.map((option) => option.shape.type.value).sort()).toEqual(
      Object.keys(tables).sort()
    )
  })
  for (const option of MessageContentPartSchema.options) {
    const type = option.shape.type.value
    const place = (field: string, value: unknown) => withMessage({ contentParts: [{ type, [field]: value }] })
    describe(type, () => {
      classifies(type, option.shape, tables[type])
      check(tables[type], place)
      check({ aFieldFromTheFuture: included() }, place)
    })
  }
})

describe('file and link fields', () => {
  const fileTable: Table = {
    id: excluded(),
    name: included(),
    fileType: included(),
    parserType: included(),
    url: included(),
    storageKey: included(),
    localPath: excluded(),
    rawStorageKey: included(),
    chatboxAIFileUUID: excluded(),
    ragMode: excluded('inline', 'session-retrieval'),
    sessionAttachmentId: excluded(1, 2),
    sessionAttachmentAvailability: excluded('allowed', 'blocked'),
    sessionAttachmentIndexStatus: excluded('pending', 'ready'),
    sessionAttachmentBlockedReason: excluded(),
    sessionAttachmentWarningReason: excluded(),
    sessionAttachmentStatus: excluded('pending', 'ready'),
    sessionAttachmentChunkCount: excluded(1, 2),
    sessionAttachmentIndexingStage: excluded('queued', 'ready'),
    sessionAttachmentTotalChunks: excluded(1, 2),
    sessionAttachmentEmbeddedChunks: excluded(1, 2),
    tokenCountMap: excluded({ default: 1 }, { default: 2 }),
    tokenCalculatedAt: excluded({ default: 1 }, { default: 2 }),
    lineCount: excluded(1, 2),
    byteLength: excluded(1, 2),
  }
  const linkTable: Table = {
    id: excluded(),
    url: included(),
    title: included(),
    storageKey: included(),
    chatboxAILinkUUID: excluded(),
    tokenCountMap: excluded({ default: 1 }, { default: 2 }),
    tokenCalculatedAt: excluded({ default: 1 }, { default: 2 }),
    lineCount: excluded(1, 2),
    byteLength: excluded(1, 2),
  }
  classifies('file', MessageFileSchema.shape, fileTable)
  classifies('link', MessageLinkSchema.shape, linkTable)
  for (const [list, table] of [
    ['files', fileTable],
    ['compactedFiles', fileTable],
    ['links', linkTable],
    ['compactedLinks', linkTable],
  ] as const) {
    describe(list, () => {
      const place = (field: string, value: unknown) => withMessage({ [list]: [{ [field]: value }] })
      check(table, place)
      check({ aFieldFromTheFuture: included() }, place)
    })
  }
  describe('legacy pictures', () => {
    const table: Table = { url: included(), storageKey: included(), loading: excluded(true, false) }
    classifies('picture', MessagePictureSchema.shape, table)
    check(table, (field, value) => withMessage({ pictures: [{ [field]: value }] }))
  })
})

describe('settings fields', () => {
  const table: Table = {
    maxContextMessageCount: included(1, 2),
    temperature: included(0, 1),
    topP: included(0, 1),
    maxTokens: included(1, 2),
    stream: included(true, false),
    webBrowsing: included(true, false),
    provider: included(),
    modelId: included(),
    claudePromptCacheTTL: included('5m', '1h'),
    dalleStyle: included('vivid', 'natural'),
    imageGenerateNum: included(1, 2),
    providerOptions: excluded({ claude: {} }, { openai: {} }),
    providerOptionsByModel: included({ a: {} }, { b: {} }),
    autoCompaction: included(true, false),
    pauseOnToolCallLimit: included(true, false),
    workingDirectories: excluded(['a'], ['b']),
    agentFullAccess: excluded(true, false),
    commandApprovalMode: excluded(),
    agentMode: included({ value: 'on' }, { value: 'off' }),
    localWorkCapabilities: excluded(['a'], ['b']),
    sessionPromptContextSnapshot: excluded({ soul: 'a' }, { soul: 'b' }),
    story: included({ characterName: 'a' }, { characterName: 'b' }),
  }
  classifies('settings', SessionSettingsSchema.shape, table)
  const place = (field: string, value: unknown) => session({ settings: { [field]: value } })
  check(table, place)
  check({ aFieldFromTheFuture: included() }, place)
})

describe('a chat’s story', () => {
  const entry = { id: 'e', keys: [], content: 'c', enabled: true, order: 1 }
  const scene = (last: string) => ({ entries: [{ ...entry, scene: { firstMessageId: 'm1', lastMessageId: last } }] })
  const place = (field: string, value: unknown) =>
    session({ settings: { story: { characterName: 'Vessa', [field]: value } } })
  check(
    {
      greetings: included(['hello'], ['hello', 'hi']),
      trackState: included(true, false),
      lorebook: included(scene('m2'), scene('m3')),
    },
    place
  )
})

describe('fork and compaction fields', () => {
  const forkTable: Table = {
    // Alone, `position` names which list is selected; switching is covered in content-fingerprint.test.ts.
    position: excluded(0, 0),
    lists: included([{ id: 'x', messages: [] }], forked().messageForksHash?.m.lists),
    createdAt: excluded(1, 2),
  }
  const listTable: Table = { id: excluded(), messages: included([text('a')], [text('b')]) }
  const pointTable: Table = {
    summaryMessageId: included('sum', 'sum2'),
    boundaryMessageId: included('m', 'sum2'),
    createdAt: excluded(1, 2),
  }
  classifies('fork', MessageForkSchema.shape, forkTable)
  classifies('fork list', MessageForkListSchema.shape, listTable)
  classifies('compaction point', CompactionPointSchema.shape, pointTable)
  describe('fork', () => {
    check(forkTable, (field, value) => forked({ [field]: value }))
    check({ aFieldFromTheFuture: included() }, (field, value) => forked({ [field]: value }))
  })
  describe('fork list', () => {
    check(listTable, (field, value) => forked({}, { [field]: value }))
    check({ aFieldFromTheFuture: included() }, (field, value) => forked({}, { [field]: value }))
  })
  describe('compaction point', () => {
    check(pointTable, (field, value) =>
      session({
        messages: [text('m'), summary, text('sum2', { isSummary: true })],
        compactionPoints: [{ summaryMessageId: 'sum', boundaryMessageId: 'm', createdAt: 1, [field]: value }],
      })
    )
  })
})
