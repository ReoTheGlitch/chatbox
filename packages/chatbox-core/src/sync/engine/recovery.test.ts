import { describe, expect, it } from 'vitest'
import { convertLegacyTreeToRowFormat, legacyActiveThreadId } from '../../application/session/compatibility/row-format'
import type { SessionSyncRecovery } from '../../ports/session-sync-store'
import { encodeSessionTree } from '../../session/session-tree/encode'
import type { Message, Session } from '../../types/session'
import { decodeSnapshot } from './content'
import { encodeRestoredChat } from './recovery'

const message = (id: string): Message => ({
  id,
  role: 'user',
  contentParts: [{ type: 'text', text: `text of ${id}` }],
  timestamp: 1,
})

const scene = (id: string, firstMessageId: string, lastMessageId: string, tailMessageIds?: string[]) => ({
  id,
  title: id,
  keys: [],
  content: 'summary',
  scene: { firstMessageId, lastMessageId, ...(tailMessageIds ? { tailMessageIds } : {}) },
})

function saved(session: Session): SessionSyncRecovery {
  const encoded = encodeSessionTree(session, { activeThreadId: legacyActiveThreadId(session), now: 0 })
  if (!encoded.ok) throw new Error(encoded.reason)
  const tree = convertLegacyTreeToRowFormat(encoded.tree, encoded.normalized.messageForksHash)
  return {
    id: 'saved',
    sessionId: session.id,
    name: session.name,
    reason: 'take',
    savedAt: 1,
    session: tree.session,
    rows: { sessionId: session.id, threads: tree.threads, messages: tree.messages },
  }
}

describe('encodeRestoredChat', () => {
  it('keeps scene summaries pointing at the restored messages', () => {
    const session = {
      id: 'chat',
      name: 'Chat',
      messages: [message('a'), message('b')],
      threads: [{ id: 'old', name: 'Old', createdAt: 0, messages: [message('t')] }],
      messageForksHash: {
        a: {
          position: 0,
          createdAt: 0,
          lists: [
            { id: 'current', messages: [] },
            { id: 'other', messages: [message('f')] },
          ],
        },
      },
      settings: {
        story: {
          lorebook: {
            entries: [
              scene('current', 'a', 'b', ['a', 'gone']),
              scene('archived', 't', 't'),
              scene('branch', 'f', 'f'),
              scene('deleted', 'gone', 'gone'),
            ],
          },
        },
      },
    } as unknown as Session
    let next = 0
    const restored = encodeRestoredChat(saved(session), () => `new-${++next}`, 2)
    const chat = decodeSnapshot({ record: restored.session, rows: restored.rows, revision: 1 })
    if (!chat) throw new Error('unreadable')

    const [a, b] = chat.messages.map((item) => item.id)
    const t = chat.threads?.[0].messages[0].id
    const f = Object.values(chat.messageForksHash ?? {})[0].lists.flatMap((list) => list.messages)[0].id
    const restoredIds = restored.rows.messages.map((row) => row.messageId)
    const scenes = chat.settings?.story?.lorebook?.entries.map((entry) => entry.scene) ?? []
    expect(scenes).toHaveLength(4)
    expect(scenes[0]).toMatchObject({ firstMessageId: a, lastMessageId: b })
    expect(scenes[1]).toEqual({ firstMessageId: t, lastMessageId: t })
    expect(scenes[2]).toEqual({ firstMessageId: f, lastMessageId: f })
    // A message deleted before the save: one new id, the same everywhere, on no message.
    const gone = scenes[3]?.firstMessageId as string
    expect(gone).not.toBe('gone')
    expect(restoredIds).not.toContain(gone)
    expect(scenes[3]?.lastMessageId).toBe(gone)
    expect(scenes[0]?.tailMessageIds).toEqual([a, gone])
  })
})
