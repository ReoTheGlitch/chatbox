/** Reading a recovery copy, and turning it into a new chat of this device. */
import { convertLegacyTreeToRowFormat, legacyActiveThreadId } from '../../application/session/compatibility/row-format'
import type { SessionSyncRecovery } from '../../ports/session-sync-store'
import { encodeSessionTree } from '../../session/session-tree/encode'
import { remapSceneIds } from '../../story/memory'
import type { Message, Session } from '../../types/session'
import { decodeSnapshot, type SyncReplacement } from './content'

function decode(recovery: SessionSyncRecovery): Session {
  const session = decodeSnapshot({ record: recovery.session, rows: recovery.rows, revision: 1 })
  if (!session) throw new Error('The saved version cannot be read')
  return session
}

export interface RecoveryPreview {
  name: string
  /** Archived threads first, the current one last. */
  threads: { id: string; messages: Message[] }[]
}

export function previewRecovery(recovery: SessionSyncRecovery): RecoveryPreview {
  const session = decode(recovery)
  return {
    name: session.name,
    threads: [
      ...(session.threads ?? []).map(({ id, messages }) => ({ id, messages })),
      { id: session.id, messages: session.messages },
    ],
  }
}

/** The same chat under new chat, thread and message ids. */
function withNewIds(session: Session, newId: () => string): Session {
  const ids = new Map<string, string>()
  const fresh = (old: string) => {
    let id = ids.get(old)
    if (!id) {
      id = newId()
      ids.set(old, id)
    }
    return id
  }
  const messages = (list: Message[]): Message[] =>
    list.map((message) => {
      // Nothing is being written into a restored chat.
      const { generating: _generating, status: _status, ...rest } = message
      return { ...rest, id: fresh(message.id) }
    })
  const points = (list: Session['compactionPoints']) =>
    list?.map((point) => ({
      ...point,
      summaryMessageId: fresh(point.summaryMessageId),
      boundaryMessageId: fresh(point.boundaryMessageId),
    }))
  const story = session.settings?.story
  return {
    ...session,
    // An id without a message (deleted before) also gets a new one, so its scene stays, matching nothing.
    ...(story ? { settings: { ...session.settings, story: remapSceneIds(story, fresh) } } : {}),
    id: newId(),
    messages: messages(session.messages),
    ...(session.compactionPoints ? { compactionPoints: points(session.compactionPoints) } : {}),
    ...(session.threads
      ? {
          threads: session.threads.map((thread) => ({
            ...thread,
            id: newId(),
            messages: messages(thread.messages),
            ...(thread.compactionPoints ? { compactionPoints: points(thread.compactionPoints) } : {}),
          })),
        }
      : {}),
    ...(session.messageForksHash
      ? {
          messageForksHash: Object.fromEntries(
            Object.entries(session.messageForksHash).map(([messageId, fork]) => [
              fresh(messageId),
              { ...fork, lists: fork.lists.map((list) => ({ id: newId(), messages: messages(list.messages) })) },
            ])
          ),
        }
      : {}),
  }
}

/** The rows of a new chat holding a saved version. */
export function encodeRestoredChat(recovery: SessionSyncRecovery, newId: () => string, now: number): SyncReplacement {
  const session = withNewIds(decode(recovery), newId)
  const encoded = encodeSessionTree(session, { activeThreadId: legacyActiveThreadId(session), now })
  if (!encoded.ok) throw new Error('The saved version cannot be restored')
  const tree = convertLegacyTreeToRowFormat(encoded.tree, encoded.normalized.messageForksHash)
  return { session: tree.session, rows: { sessionId: session.id, threads: tree.threads, messages: tree.messages } }
}
