import { describe, expect, it } from 'vitest'
import type { Message, MessageFile, Session } from '../types/session'
import { fingerprintSessionContent } from './content-fingerprint'
import { keepDeviceOnlyFields } from './content-fingerprint-device'
import * as splits from './content-fingerprint-device-fields'
import * as excluded from './content-fingerprint-fields'

// Keys differ between the devices; the content behind them is the same.
const resolve = (key: string) => key.replace(/^(mine|theirs)-/, '')
const resolvers = { incoming: resolve, current: resolve }

const snapshot = (soul: string) =>
  ({ version: 1, soul, memories: [], workspaceInstructions: '', workspaceDirectories: [], capturedAt: 1 }) as never

const file = (side: string, extra: Partial<MessageFile> = {}): MessageFile => ({
  id: `${side}-doc`,
  name: 'notes.txt',
  fileType: 'text/plain',
  storageKey: `${side}-doc`,
  ...extra,
})

const deviceFile = (side: string): Partial<MessageFile> => ({
  localPath: `/invented/${side}/notes.txt`,
  chatboxAIFileUUID: `${side}-upload`,
  ragMode: 'session-retrieval',
  sessionAttachmentId: side === 'mine' ? 1 : 2,
  sessionAttachmentIndexStatus: 'ready',
})

const text = (id: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: 'user',
  contentParts: [{ type: 'text', text: id }],
  ...extra,
})

const link = (side: string) => ({
  id: 'l',
  url: 'https://example.test',
  title: 'Link',
  storageKey: `${side}-page`,
  chatboxAILinkUUID: `${side}-link`,
})

function chat(side: 'mine' | 'theirs', files: MessageFile[] = [file(side, deviceFile(side))]): Session {
  return {
    id: 'chat',
    name: 'Invented',
    folderId: `${side}-folder`,
    settings: {
      temperature: 1,
      agentFullAccess: true,
      commandApprovalMode: 'full_access',
      localWorkCapabilities: ['photos'],
      workingDirectories: [`/invented/${side}`],
      sessionPromptContextSnapshot: snapshot(`${side}-active`),
    },
    messages: [text('m', { files, compactedFiles: files, links: [link(side)] })],
    threads: [
      {
        id: 't',
        name: 'Old',
        createdAt: 1,
        messages: [text('o')],
        sessionPromptContextSnapshot: snapshot(`${side}-old`),
      },
    ],
    messageForksHash: {
      m: {
        position: 0,
        createdAt: 1,
        lists: [
          { id: 'a', messages: [] },
          { id: 'b', messages: [text('f', { files })] },
        ],
      },
    },
  }
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

function apply(incoming: Session, current: Session | null): Session {
  const result = keepDeviceOnlyFields(freeze(incoming), freeze(current), resolvers)
  const expected = fingerprintSessionContent(incoming, resolve)
  expect(expected.ok).toBe(true)
  expect(fingerprintSessionContent(result, resolve)).toEqual(expected)
  return result
}

const forkFile = (session: Session) => session.messageForksHash?.m.lists[1].messages[0].files?.[0]

describe('keepDeviceOnlyFields', () => {
  it('gives a new chat no permissions, paths or prompt snapshots from a hostile device', () => {
    const result = apply(chat('theirs'), null)
    expect(result.settings).toEqual({ temperature: 1 })
    expect(result.folderId).toBeUndefined()
    expect(result.threads?.[0].sessionPromptContextSnapshot).toBeUndefined()
    const written = JSON.stringify(result)
    for (const banned of ['full_access', 'agentFullAccess', '/invented/', 'theirs-upload', 'theirs-link']) {
      expect(written).not.toContain(banned)
    }
    expect(forkFile(result)).toEqual(file('theirs'))
  })

  it('keeps this device’s own values', () => {
    const current = chat('mine')
    current.settings = { ...current.settings, commandApprovalMode: 'always_ask', agentFullAccess: false }
    const result = apply(chat('theirs'), current)
    expect(result.settings).toEqual(current.settings)
    expect(result.folderId).toBe('mine-folder')
    expect(result.threads?.[0].sessionPromptContextSnapshot).toEqual(snapshot('mine-old'))
    const kept = file('theirs', deviceFile('mine'))
    expect(result.messages[0].files).toEqual([kept])
    expect(result.messages[0].compactedFiles).toEqual([kept])
    expect(result.messages[0].links).toEqual([{ ...link('theirs'), chatboxAILinkUUID: 'mine-link' }])
    expect(forkFile(result)).toEqual(kept)
  })

  it('adds no permission this device did not grant', () => {
    const current = chat('mine')
    current.settings = undefined
    expect(apply(chat('theirs'), current).settings).toEqual({ temperature: 1 })
  })

  it('keeps this device’s settings when the incoming chat has none', () => {
    const incoming = chat('theirs')
    incoming.settings = undefined
    expect(apply(incoming, chat('mine')).settings?.workingDirectories).toEqual(['/invented/mine'])
  })

  it('follows a snapshot to whichever thread is active', () => {
    const current = chat('mine')
    const incoming = chat('theirs')
    const [old] = incoming.threads ?? []
    incoming.threads = [{ ...old, messages: incoming.messages }]
    incoming.messages = old.messages
    incoming.messageForksHash = current.messageForksHash
    const result = apply(incoming, current)
    expect(result.settings?.sessionPromptContextSnapshot).toEqual(snapshot('mine-old'))
    expect(result.threads?.[0].sessionPromptContextSnapshot).toEqual(snapshot('mine-active'))
  })

  it.each<[string, MessageFile[], MessageFile[]]>([
    ['two local files hold the content', [file('theirs')], [file('mine'), file('mine')]],
    ['two incoming files hold the content', [file('theirs'), file('theirs')], [file('mine')]],
    ['the content differs', [file('theirs', { storageKey: 'theirs-other' })], [file('mine')]],
    ['the name differs', [file('theirs', { name: 'other.txt' })], [file('mine')]],
    ['there is no stored content', [file('theirs', { storageKey: undefined })], [file('mine', { storageKey: '' })]],
  ])('keeps nothing when %s', (_name, incoming, local) => {
    const current = chat(
      'mine',
      local.map((item) => ({ ...item, ...deviceFile('mine') }))
    )
    const result = apply(
      chat(
        'theirs',
        incoming.map((item) => ({ ...item, ...deviceFile('theirs') }))
      ),
      current
    )
    for (const item of result.messages[0].files ?? []) {
      expect(item.localPath).toBeUndefined()
      expect(item.sessionAttachmentId).toBeUndefined()
      expect(item.ragMode).toBeUndefined()
    }
  })

  it('matches by message, not by content alone', () => {
    const current = chat('mine')
    current.messages = [text('elsewhere', { files: current.messages[0].files })]
    current.messageForksHash = undefined
    expect(apply(chat('theirs'), current).messages[0].files?.[0].localPath).toBeUndefined()
  })

  it('ignores a different chat passed as the current one', () => {
    const current = { ...chat('mine'), id: 'another' }
    expect(apply(chat('theirs'), current).settings).toEqual({ temperature: 1 })
  })
})

describe('excluded fields', () => {
  const lists: Record<string, splits.ExcludedFieldSplit> = {
    EXCLUDED_SESSION_FIELDS: splits.SESSION_FIELD_SPLIT,
    EXCLUDED_THREAD_FIELDS: splits.THREAD_FIELD_SPLIT,
    EXCLUDED_SETTINGS_FIELDS: splits.SETTINGS_FIELD_SPLIT,
    EXCLUDED_COMPACTION_POINT_FIELDS: splits.COMPACTION_POINT_FIELD_SPLIT,
    EXCLUDED_FORK_FIELDS: splits.FORK_FIELD_SPLIT,
    EXCLUDED_FORK_LIST_FIELDS: splits.FORK_LIST_FIELD_SPLIT,
    EXCLUDED_MESSAGE_FIELDS: splits.MESSAGE_FIELD_SPLIT,
    EXCLUDED_FILE_FIELDS: splits.FILE_FIELD_SPLIT,
    EXCLUDED_LINK_FIELDS: splits.LINK_FIELD_SPLIT,
    EXCLUDED_PICTURE_FIELDS: splits.PICTURE_FIELD_SPLIT,
    EXCLUDED_PART_FIELDS: splits.PART_FIELD_SPLIT,
  }

  it('has a split for every exclude list', () => {
    expect(
      Object.keys(excluded)
        .filter((name) => name.startsWith('EXCLUDED_'))
        .sort()
    ).toEqual(Object.keys(lists).sort())
  })

  it.each(Object.entries(lists))('%s: each field is device-only or harmless to copy', (name, split) => {
    const list = excluded[name as keyof typeof excluded]
    const fields =
      list instanceof Set
        ? [...list]
        : Object.entries(list).flatMap(([type, set]) => [...(set as Set<string>)].map((field) => `${type}.${field}`))
    expect([...split.deviceOnly, ...split.harmlessToCopy].sort()).toEqual(fields.sort())
  })

  it('has no device-only field in a list the helper does not apply', () => {
    for (const [name, split] of Object.entries(lists)) {
      if (/SESSION_|THREAD|SETTINGS|FILE|LINK/.test(name)) continue
      expect(split.deviceOnly, name).toEqual([])
    }
  })
})
