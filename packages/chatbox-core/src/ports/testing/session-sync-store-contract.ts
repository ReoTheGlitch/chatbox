/**
 * Behaviour every `SessionSyncStorePort` must have. Comparisons use the logical content only: a storage
 * may add its own projections to rows, and may return the ids of a record in any order.
 */
import type { MessageRow, SessionRecordV2, ThreadRow } from '../../session/session-tree/types'
import { COPY_SEPARATOR } from '../../sync/clash-plan'
import { VERSION_RECORD_FORMAT, type VersionRecord } from '../../sync/version-record'
import { SessionRowConflictError, type SessionRowStorePort, type SessionRows } from '../session-row-store'
import {
  type SessionSyncApply,
  SessionSyncConflictError,
  SessionSyncCorruptRecordError,
  type SessionSyncRead,
  SessionSyncStoreError,
  type SessionSyncStorePort,
  type StoredVersionRecord,
} from '../session-sync-store'
import { projectRowFixture, storageRowFixture } from './session-row-fixtures'

export interface SessionSyncStoreHarness {
  sync: SessionSyncStorePort
  /** The row store over the same data: the app's normal saves and deletes. */
  rows: SessionRowStorePort
  /** New store instances over the same data, as after an app restart. */
  reopen(): Promise<SessionSyncStoreHarness>
  /**
   * The next `apply` or `importChat` fails midway: inside the publish, after its writes were issued and
   * before they become visible. A storage that publishes in several steps must fail in the last one.
   */
  failNextPublish(): void
  /** Runs the storage's real backup import for one chat (`stageImportRows`, prepare, publish). */
  importChat(session: SessionRecordV2, rows: SessionRows): Promise<void>
  /** Damages the stored record: `record` breaks its format or heads, `history` only its history entries. */
  corruptRecord(sessionId: string, part: 'record' | 'history'): Promise<void>
  /** Removes a chat's rows without setting the deletion marker, as damage would. The record stays. */
  loseRows(sessionId: string): Promise<void>
}

/** Returns a harness over new, empty data. */
export type SessionSyncStoreContractFactory = () => SessionSyncStoreHarness | Promise<SessionSyncStoreHarness>

export interface SessionSyncStoreContractCase {
  name: string
  run: () => Promise<void>
}

interface Chat {
  session: SessionRecordV2
  rows: SessionRows
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'undefined'
  return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
    .join(',')}}`
}

function same(actual: unknown, expected: unknown, message: string): void {
  const a = stable(actual)
  const b = stable(expected)
  if (a !== b) {
    // Values here can be megabytes; show only where they part.
    let at = 0
    while (a[at] === b[at]) at++
    const cut = (text: string) => text.slice(Math.max(0, at - 80), at + 160)
    throw new Error(`${message}\nExpected: …${cut(b)}\nReceived: …${cut(a)}`)
  }
}

function ok(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function rejects<E>(
  operation: Promise<unknown>,
  type: abstract new (...args: never[]) => E,
  message: string
): Promise<E> {
  try {
    await operation
  } catch (error) {
    ok(error instanceof type, `${message}: threw ${String(error)}`)
    return error
  }
  throw new Error(`${message}: did not throw`)
}

const byKey = <T>(values: readonly T[], key: (value: T) => string): T[] =>
  [...values].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))

const record = (
  heads: string[],
  history: string[] = [],
  hash: string | null = `hash-${heads.join()}`,
  merged: string[] = []
): VersionRecord => ({ format: VERSION_RECORD_FORMAT, heads, history, hash, merged })

const RESET: StoredVersionRecord = { format: VERSION_RECORD_FORMAT, reset: true }

const comparableRecord = (value: StoredVersionRecord | null) =>
  value && !('reset' in value)
    ? { ...value, heads: [...value.heads].sort(), history: [...value.history].sort(), merged: [...value.merged].sort() }
    : value

/** A chat with settings, a fork in the active thread and an archived thread. */
function makeChat(id: string, text = 'first', extraMessages: string[] = []): Chat {
  const message = (
    messageId: string,
    threadId: string,
    role: 'user' | 'assistant',
    body: string,
    links: Partial<MessageRow>
  ): MessageRow => ({
    sessionId: id,
    threadId,
    messageId,
    parentMessageId: null,
    activeChildId: null,
    siblingOrder: 0,
    kind: 'message',
    status: 'settled',
    createdAt: 1_000,
    updatedAt: 1_000,
    branchId: null,
    message: { id: messageId, role, contentParts: [{ type: 'text', text: body }] },
    ...links,
  })
  const thread = (threadId: string, threadOrder: number): ThreadRow => ({
    sessionId: id,
    threadId,
    threadOrder,
    name: threadId,
    createdAt: 1_000,
    rootMessageId: null,
    activeLeafMessageId: null,
    compactionPoints: [],
  })
  const messages = [
    message('u1', 't-active', 'user', text, { activeChildId: 'a2', forkPivotId: 'u1', forkCreatedAt: 5 }),
    message('a1', 't-active', 'assistant', 'kept branch', { parentMessageId: 'u1', branchId: 'list-1' }),
    message('a2', 't-active', 'assistant', 'chosen branch', {
      parentMessageId: 'u1',
      branchId: 'list-2',
      siblingOrder: 1,
    }),
    message('o1', 't-old', 'user', 'archived', {}),
  ]
  extraMessages.forEach((body, index) => {
    const previous = index === 0 ? messages[2] : messages[messages.length - 1]
    previous.activeChildId = `x${index}`
    messages.push(message(`x${index}`, 't-active', 'user', body, { parentMessageId: previous.messageId }))
  })
  const snapshot = storageRowFixture(
    projectRowFixture({
      revision: 1,
      record: {
        id,
        type: 'chat',
        name: `name of ${id}`,
        settings: { temperature: 0.5 },
        activeThreadId: 't-active',
        storageFormat: 'rows',
      },
      rows: { sessionId: id, threads: [thread('t-active', -1), thread('t-old', 0)], messages },
    })
  )
  return { session: snapshot.record, rows: snapshot.rows }
}

/** What the user would miss, in a canonical order. */
function view(chat: Chat | null) {
  if (!chat) return null
  const { id, type, name, settings, activeThreadId } = chat.session
  return {
    session: { id, type, name, settings, activeThreadId },
    threads: byKey(chat.rows.threads, (row) => row.threadId).map((row) => ({
      threadId: row.threadId,
      threadOrder: row.threadOrder,
      name: row.name,
      rootMessageId: row.rootMessageId,
      activeLeafMessageId: row.activeLeafMessageId,
      compactionPoints: row.compactionPoints,
    })),
    messages: byKey(chat.rows.messages, (row) => row.messageId).map((row) => ({
      messageId: row.messageId,
      threadId: row.threadId,
      parentMessageId: row.parentMessageId,
      activeChildId: row.activeChildId,
      siblingOrder: row.siblingOrder,
      branchId: row.branchId,
      forkPivotId: row.forkPivotId,
      forkCreatedAt: row.forkCreatedAt,
      message: row.message,
    })),
  }
}

const viewOfRead = (read: SessionSyncRead) =>
  view(read.snapshot ? { session: read.snapshot.record, rows: read.snapshot.rows } : null)

async function listing(sync: SessionSyncStorePort) {
  return byKey(await sync.listChats(), (entry) => entry.sessionId).map((entry) =>
    entry.recordState === 'versioned' ? { ...entry, heads: [...entry.heads].sort() } : entry
  )
}

/** `[revision, checkedRevision, rowState, recordState]` of one listed chat. */
async function listed(sync: SessionSyncStorePort, sessionId: string) {
  const entry = (await sync.listChats()).find((chat) => chat.sessionId === sessionId)
  return entry && [entry.revision, entry.checkedRevision, entry.rowState, entry.recordState]
}

/** Everything the store holds about these chats, for "nothing changed" checks. */
async function dump({ sync }: SessionSyncStoreHarness, ids: string[]) {
  const reads = []
  for (const id of ids) {
    try {
      const read = await sync.readForSync(id)
      reads.push({
        state: read.state,
        revision: read.revision,
        token: read.recordToken,
        record: comparableRecord(read.record),
        chat: viewOfRead(read),
      })
    } catch (error) {
      ok(error instanceof SessionSyncCorruptRecordError, `unexpected read failure: ${String(error)}`)
      reads.push({ corrupt: error.recordToken })
    }
  }
  const recovery = []
  for (const summary of byKey(await sync.listRecovery(), (entry) => entry.id)) {
    const entry = await sync.readRecovery(summary.id)
    ok(entry, 'a listed recovery copy must be readable')
    recovery.push({ ...summary, chat: view(entry) })
  }
  return {
    reads,
    recovery,
    chats: await listing(sync),
    journal: byKey(await sync.listJournal(), (entry) => entry.sessionId),
  }
}

type Change = Pick<SessionSyncApply, 'change' | 'record'> &
  Partial<Pick<SessionSyncApply, 'saveRecovery' | 'contentHash'>>

/** The content hash of an ordinary write: the content the record describes. */
const hashOf = (value: StoredVersionRecord) => ('reset' in value ? null : value.hash)

/** Reads, then applies against exactly what was read. */
async function write({ sync }: SessionSyncStoreHarness, sessionId: string, request: Change) {
  const read = await sync.readForSync(sessionId)
  return sync.apply({
    saveRecovery: null,
    contentHash: hashOf(request.record),
    ...request,
    sessionId,
    expectedRevision: read.revision,
    expectedRecordToken: read.recordToken,
  })
}

const replace = (chat: Chat): SessionSyncApply['change'] => ({ kind: 'replace', ...chat })
const keep: SessionSyncApply['change'] = { kind: 'keep' }
const remove: SessionSyncApply['change'] = { kind: 'delete' }
const take = (savedAt = 100) => ({ reason: 'take' as const, savedAt })

const create = (harness: SessionSyncStoreHarness, id: string, chat = makeChat(id)) =>
  write(harness, id, { change: replace(chat), record: record([`v-${id}`]) })

/** The app saving the chat: one message text changes and the revision advances. */
async function appSaves({ rows }: SessionSyncStoreHarness, sessionId: string) {
  const snapshot = await rows.readSnapshot(sessionId)
  ok(snapshot, 'the chat to save must exist')
  snapshot.rows.messages[0].message = {
    ...snapshot.rows.messages[0].message,
    contentParts: [{ type: 'text', text: 'typed by the user' }],
  }
  await rows.writeRows({ ...snapshot, revision: snapshot.revision + 1 }, snapshot.revision)
}

export function createSessionSyncStoreContract(
  factory: SessionSyncStoreContractFactory
): SessionSyncStoreContractCase[] {
  const cases: SessionSyncStoreContractCase[] = []
  const test = (name: string, run: (harness: SessionSyncStoreHarness) => Promise<void>) =>
    cases.push({ name, run: async () => run(await factory()) })

  test('reads an unknown chat as missing, not deleted', async ({ sync }) => {
    const read = await sync.readForSync('nobody')
    same(
      read,
      { sessionId: 'nobody', state: 'missing', snapshot: null, revision: null, record: null, recordToken: null },
      'unknown chat'
    )
    same(await sync.listChats(), [], 'no chats')
    same(await sync.listRecovery(), [], 'no recovery')
    same(await sync.listJournal(), [], 'no journal')
  })

  test('reads rows saved by the app before any record exists', async (harness) => {
    const chat = makeChat('c')
    await harness.rows.writeRows({ record: chat.session, rows: chat.rows, revision: 1 }, null)
    const read = await harness.sync.readForSync('c')
    same([read.state, read.revision, read.record, read.recordToken], ['present', 1, null, null], 'no record yet')
    same(read.snapshot?.revision, 1, 'snapshot revision')
    same(viewOfRead(read), view(chat), 'rows')
    same(await harness.sync.listJournal(), [], 'a normal save writes no journal')
  })

  test('creates a chat with its record and journal entry', async (harness) => {
    const chat = makeChat('c')
    const applied = await create(harness, 'c', chat)
    same([applied.revision, applied.recoveryId], [1, null], 'result')
    const read = await (await harness.reopen()).sync.readForSync('c')
    same([read.state, read.revision, read.recordToken], ['present', 1, applied.recordToken], 'state')
    same(read.record, record(['v-c']), 'record')
    same(viewOfRead(read), view(chat), 'rows, settings, threads and forks')
    same(await harness.sync.listJournal(), [{ sessionId: 'c', revision: 1 }], 'journal')
    same(await harness.rows.getRevision('c'), 1, 'the row store sees the same revision')
  })

  test('replaces a chat and keeps the old version as recovery', async (harness) => {
    const before = makeChat('c')
    const after = makeChat('c', 'second', ['more'])
    await create(harness, 'c', before)
    const applied = await write(harness, 'c', {
      change: replace(after),
      record: record(['v2'], ['v-c']),
      saveRecovery: take(123),
    })
    same(applied.revision, 2, 'revision')
    const { sync } = await harness.reopen()
    const read = await sync.readForSync('c')
    same(viewOfRead(read), view(after), 'new rows')
    same(read.record, record(['v2'], ['v-c']), 'new record')
    same(
      await sync.listRecovery(),
      [{ id: applied.recoveryId, sessionId: 'c', name: before.session.name, reason: 'take', savedAt: 123 }],
      'summary'
    )
    const copy = await sync.readRecovery(applied.recoveryId!)
    same(view(copy), view(before), 'the copy is the whole old chat')
    same(await sync.listJournal(), [{ sessionId: 'c', revision: 2 }], 'one journal entry per chat')
  })

  test('writes only the record for keep', async (harness) => {
    const chat = makeChat('c')
    const first = await create(harness, 'c', chat)
    await harness.sync.clearJournal('c', 1)
    const applied = await write(harness, 'c', { change: keep, record: record(['w'], ['v-c']) })
    same([applied.revision, applied.recoveryId], [1, null], 'revision unchanged')
    ok(applied.recordToken !== first.recordToken, 'token must change')
    const read = await harness.sync.readForSync('c')
    same([read.revision, read.recordToken], [1, applied.recordToken], 'read')
    same(read.record, record(['w'], ['v-c']), 'record')
    same(viewOfRead(read), view(chat), 'rows untouched')
    same(await harness.sync.listJournal(), [], 'no journal for a record-only write')
    await write(harness, 'c', { change: replace(chat), record: record(['x']) })
    await write(harness, 'c', { change: keep, record: record(['y']) })
    same(await harness.sync.listJournal(), [{ sessionId: 'c', revision: 2 }], 'keep leaves the entry alone')
  })

  test('never reuses a record token', async (harness) => {
    const tokens = [(await write(harness, 'c', { change: keep, record: record(['a']) })).recordToken]
    for (const next of [record(['b']), record(['a']), record(['a']), RESET, record(['a']), RESET]) {
      tokens.push((await write(harness, 'c', { change: keep, record: next })).recordToken)
    }
    same(new Set(tokens).size, tokens.length, 'distinct tokens')
    const read = await harness.sync.readForSync('c')
    same([read.state, read.revision, read.record], ['missing', null, RESET], 'a record needs no rows')
    same(
      await harness.sync.listChats(),
      [
        {
          sessionId: 'c',
          revision: null,
          rowState: 'missing',
          checkedRevision: null,
          recordState: 'reset',
          recordToken: tokens.at(-1),
        },
      ],
      'reset listing'
    )
  })

  test('deletes a chat with a marker and keeps record and recovery', async (harness) => {
    const chat = makeChat('c')
    await create(harness, 'c', chat)
    const applied = await write(harness, 'c', {
      change: remove,
      record: record(['gone'], ['v-c'], null),
      saveRecovery: take(),
    })
    same(applied.revision, 2, 'tombstone revision')
    const reopened = await harness.reopen()
    const read = await reopened.sync.readForSync('c')
    same([read.state, read.revision, read.snapshot], ['deleted', 2, null], 'deleted')
    same(read.record, record(['gone'], ['v-c'], null), 'record stays')
    same(await reopened.rows.hasRows('c'), false, 'rows are gone')
    same(await reopened.sync.listJournal(), [{ sessionId: 'c', revision: 2 }], 'journal')
    same(view(await reopened.sync.readRecovery(applied.recoveryId!)), view(chat), 'recovery')
  })

  test('re-creates a deleted chat at the next revision, and restores it from recovery', async (harness) => {
    const chat = makeChat('c')
    await create(harness, 'c', chat)
    const { recoveryId } = await write(harness, 'c', {
      change: remove,
      record: record(['gone'], ['v-c'], null),
      saveRecovery: take(),
    })
    const copy = await harness.sync.readRecovery(recoveryId!)
    ok(copy, 'recovery copy')
    const applied = await write(harness, 'c', {
      change: { kind: 'replace', session: copy.session, rows: copy.rows },
      record: record(['back'], ['gone', 'v-c']),
    })
    same(applied.revision, 3, 'continues from the tombstone')
    const read = await (await harness.reopen()).sync.readForSync('c')
    same([read.state, read.revision], ['present', 3], 'present again')
    same(viewOfRead(read), view(chat), 'restored in full')
    same((await harness.sync.listRecovery()).length, 1, 'restoring does not use up the copy')
  })

  test('reports the app deleting a chat, and keeps everything sync stored', async (harness) => {
    await create(harness, 'c')
    await write(harness, 'c', {
      change: replace(makeChat('c', 'second')),
      record: record(['v2']),
      saveRecovery: take(),
    })
    const before = await dump(harness, ['c'])
    await harness.rows.deleteRows('c', 2)
    const after = await dump(await harness.reopen(), ['c'])
    same([after.reads[0].state, after.reads[0].revision], ['deleted', 3], 'deleted by marker')
    same(after.reads[0].record, before.reads[0].record, 'record')
    same(after.reads[0].token, before.reads[0].token, 'token')
    same([after.recovery, after.journal], [before.recovery, before.journal], 'kept')
    same(after.chats, [{ ...before.chats[0], revision: 3, rowState: 'deleted' }], 'checkedRevision stays behind')
  })

  test('never reports rows lost without a marker as deleted', async (harness) => {
    await create(harness, 'c')
    await harness.loseRows('c')
    for (const current of [harness, await harness.reopen()]) {
      const read = await current.sync.readForSync('c')
      same(read.state, 'missing', 'lost rows')
      same(read.record, record(['v-c']), 'record still tells that there was content')
    }
    await harness.rows.deleteRows('never', null)
    same((await harness.sync.readForSync('never')).state, 'missing', 'deleting nothing leaves no marker')
  })

  test('rejects a plan made before a normal save or delete', async (harness) => {
    await create(harness, 'c')
    const read = await harness.sync.readForSync('c')
    const request: SessionSyncApply = {
      sessionId: 'c',
      expectedRevision: read.revision,
      expectedRecordToken: read.recordToken,
      change: replace(makeChat('c', 'from the other device')),
      record: record(['v2']),
      contentHash: 'hash-v2',
      saveRecovery: take(),
    }
    await appSaves(harness, 'c')
    const saved = await dump(harness, ['c'])
    for (const change of [request.change, keep, remove]) {
      const error = await rejects(harness.sync.apply({ ...request, change }), SessionSyncConflictError, change.kind)
      same([error.sessionId, error.mismatch], ['c', 'revision'], 'conflict')
    }
    same(await dump(harness, ['c']), saved, 'nothing changed')
    await harness.rows.deleteRows('c')
    const deleted = await dump(harness, ['c'])
    await rejects(harness.sync.apply({ ...request, expectedRevision: 2 }), SessionSyncConflictError, 'after delete')
    same(await dump(harness, ['c']), deleted, 'the deleted chat is not revived')
  })

  test('requires both the revision and the record to match', async (harness) => {
    const stale = await create(harness, 'c')
    await write(harness, 'c', { change: keep, record: record(['v2']) })
    const before = await dump(harness, ['c', 'd'])
    const wrong: Array<[string, number | null, string | null, 'revision' | 'record']> = [
      ['c', null, before.reads[0].token!, 'revision'],
      ['c', 2, before.reads[0].token!, 'revision'],
      ['c', 1, stale.recordToken, 'record'],
      ['c', 1, null, 'record'],
      ['d', 1, null, 'revision'],
      ['d', null, stale.recordToken, 'record'],
    ]
    for (const [id, expectedRevision, expectedRecordToken, mismatch] of wrong) {
      for (const change of [keep, replace(makeChat(id, 'other')), remove]) {
        const error = await rejects(
          harness.sync.apply({
            sessionId: id,
            expectedRevision,
            expectedRecordToken,
            change,
            record: record(['z']),
            contentHash: 'hash-z',
            saveRecovery: take(),
          }),
          SessionSyncConflictError,
          `${change.kind} of ${id} expecting ${expectedRevision}`
        )
        same(error.mismatch, mismatch, 'mismatch')
      }
    }
    same(await dump(harness, ['c', 'd']), before, 'nothing changed')
  })

  test('lets only one of two writes from the same read succeed', async (harness) => {
    await create(harness, 'c')
    const read = await harness.sync.readForSync('c')
    const results = await Promise.allSettled(
      ['one', 'two'].map((text) =>
        harness.sync.apply({
          sessionId: 'c',
          expectedRevision: read.revision,
          expectedRecordToken: read.recordToken,
          change: replace(makeChat('c', text)),
          record: record([text]),
          contentHash: `hash-${text}`,
          saveRecovery: take(),
        })
      )
    )
    same(results.map((result) => result.status).sort(), ['fulfilled', 'rejected'], 'one wins')
    same((await harness.sync.listRecovery()).length, 1, 'one recovery copy')
  })

  test('changes nothing when a publish fails midway', async (harness) => {
    await create(harness, 'c')
    await write(harness, 'c', {
      change: replace(makeChat('c', 'second')),
      record: record(['v2']),
      saveRecovery: take(),
    })
    await create(harness, 'gone')
    await write(harness, 'gone', { change: remove, record: record(['x'], [], null) })
    const ids = ['c', 'gone', 'new']
    const requests: Array<[string, Change]> = [
      ['new', { change: replace(makeChat('new')), record: record(['n']) }],
      ['gone', { change: replace(makeChat('gone')), record: record(['n']) }],
      [
        'c',
        { change: replace(makeChat('c', 'third', ['more'])), record: record(['v3'], ['v2']), saveRecovery: take() },
      ],
      ['c', { change: remove, record: record(['v3'], ['v2'], null), saveRecovery: take() }],
      ['c', { change: keep, record: record(['v3'], ['v2']), saveRecovery: take() }],
    ]
    let current = harness
    for (const [id, request] of requests) {
      const before = await dump(current, ids)
      current.failNextPublish()
      let failed = false
      await write(current, id, request).catch((error: unknown) => {
        ok(!(error instanceof SessionSyncConflictError), `an injected failure is no conflict: ${String(error)}`)
        failed = true
      })
      ok(failed, `the injected failure must reach the ${request.change.kind} of ${id}`)
      same(await dump(current, ids), before, `${request.change.kind} of ${id} is all or nothing`)
      current = await current.reopen()
      same(await dump(current, ids), before, 'also after a restart')
    }
    for (const [id, request] of [requests[0], requests[2]]) await write(current, id, request)
    same((await current.sync.readForSync('c')).revision, 3, 'the same write works afterwards')
  })

  test('rejects an invalid request without changing anything', async (harness) => {
    await create(harness, 'c')
    const chat = makeChat('c', 'second')
    const twoActive = makeChat('c', 'second')
    twoActive.rows.threads[1].threadOrder = -1
    const duplicate = makeChat('c', 'second')
    duplicate.rows.messages.push({ ...duplicate.rows.messages[3] })
    const next = record(['v2'])
    const invalid: Array<[string, string, Change]> = [
      ['another chat’s rows', 'c', { change: replace(makeChat('other')), record: next }],
      ['two active threads', 'c', { change: replace(twoActive), record: next, saveRecovery: take() }],
      ['duplicate message rows', 'c', { change: replace(duplicate), record: next, saveRecovery: take() }],
      ['no heads', 'c', { change: replace(chat), record: record([]) }],
      ['overlapping history', 'c', { change: keep, record: record(['a'], ['a']) }],
      ['delete of nothing', 'd', { change: remove, record: record(['a'], [], null) }],
      ['recovery of nothing', 'd', { change: keep, record: next, saveRecovery: take() }],
    ]
    const before = await dump(harness, ['c', 'd'])
    for (const [name, id, request] of invalid) {
      await rejects(write(harness, id, request), SessionSyncStoreError, name)
      same(await dump(harness, ['c', 'd']), before, `${name} changes nothing`)
    }
  })

  test('clears a journal entry only at its revision', async (harness) => {
    await create(harness, 'c')
    await create(harness, 'd')
    same(await harness.sync.clearJournal('c', 2), false, 'wrong revision')
    await write(harness, 'c', { change: replace(makeChat('c', 'second')), record: record(['v2']) })
    same(await harness.sync.clearJournal('c', 1), false, 'superseded revision')
    await appSaves(harness, 'c')
    const reopened = await harness.reopen()
    same(
      byKey(await reopened.sync.listJournal(), (entry) => entry.sessionId),
      [
        { sessionId: 'c', revision: 2 },
        { sessionId: 'd', revision: 1 },
      ],
      'survives a restart and normal saves'
    )
    same(await reopened.sync.clearJournal('c', 2), true, 'cleared')
    same(await reopened.sync.clearJournal('c', 2), false, 'already cleared')
    same(await reopened.sync.listJournal(), [{ sessionId: 'd', revision: 1 }], 'others stay')
  })

  test('lists recovery copies newest first and prunes only on request', async (harness) => {
    await create(harness, 'c')
    const ids: string[] = []
    for (const savedAt of [200, 100, 300]) {
      const applied = await write(harness, 'c', {
        change: replace(makeChat('c', `at ${savedAt}`)),
        record: record([`v${savedAt}`]),
        saveRecovery: { reason: 'clash-settled', savedAt },
      })
      ids.push(applied.recoveryId!)
    }
    same(
      (await harness.sync.listRecovery()).map((entry) => entry.savedAt),
      [300, 200, 100],
      'order'
    )
    await harness.sync.deleteRecovery(ids[1])
    await harness.sync.deleteRecovery('unknown')
    const { sync } = await harness.reopen()
    same(await sync.readRecovery(ids[1]), null, 'pruned')
    same(
      (await sync.listRecovery()).map((entry) => entry.id),
      [ids[2], ids[0]],
      'the others stay'
    )
  })

  test('handles a chat larger than 1 MiB', async (harness) => {
    // One message alone exceeds what Android accepts in a single bridge call.
    const large = () => ['a'.repeat(700 * 1024), 'é'.repeat(300 * 1024), 'b'.repeat(300 * 1024)]
    const chat = makeChat('c', 'large', large())
    await create(harness, 'c', chat)
    same(viewOfRead(await harness.sync.readForSync('c')), view(chat), 'created')
    const { recoveryId } = await write(harness, 'c', {
      change: replace(makeChat('c', 'small')),
      record: record(['v2']),
      saveRecovery: take(),
    })
    const reopened = await harness.reopen()
    same(view(await reopened.sync.readRecovery(recoveryId!)), view(chat), 'large recovery copy')
    await write(reopened, 'c', { change: replace(chat), record: record(['v3']) })
    same(viewOfRead(await reopened.sync.readForSync('c')), view(chat), 'large replacement')
  })

  test('stores a long history and lists heads without it', async (harness) => {
    const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`)
    const long = record(['head'], ids('h', 25_000), 'long', ids('m', 25_000))
    await write(harness, 'c', { change: keep, record: long })
    same(comparableRecord((await harness.sync.readForSync('c')).record), comparableRecord(long), 'round trip')
    // Drop some entries, add others: a store that writes differences must get both right.
    const changed = record(
      ['head2'],
      [...long.history.slice(100), 'head', ...ids('n', 200)],
      'long2',
      long.merged.slice(0, -1)
    )
    const applied = await write(harness, 'c', { change: keep, record: changed })
    const { sync } = await harness.reopen()
    same(comparableRecord((await sync.readForSync('c')).record), comparableRecord(changed), 'changed')
    same(
      await sync.listChats(),
      [
        {
          sessionId: 'c',
          revision: null,
          rowState: 'missing',
          checkedRevision: null,
          recordState: 'versioned',
          recordToken: applied.recordToken,
          heads: ['head2'],
          hash: 'long2',
        },
      ],
      'summary has no history'
    )
  })

  test('keeps unicode and lone surrogates exactly', async (harness) => {
    const odd = 'é é 漢字 👩‍👩‍👧 lone \ud800 and \udc00 nul \u0000 end'
    const chat = makeChat('chat-ü-漢', odd, [odd])
    chat.session.name = odd
    const id = chat.session.id
    const value = record([`head-${odd}`], ['\ud800', '\udc00', '\ud800\udc00'], `hash-${odd}`, [odd])
    await write(harness, id, { change: replace(chat), record: value })
    const { recoveryId } = await write(harness, id, { change: replace(chat), record: value, saveRecovery: take() })
    const { sync } = await harness.reopen()
    const read = await sync.readForSync(id)
    same(comparableRecord(read.record), comparableRecord(value), 'record')
    same(viewOfRead(read), view(chat), 'rows')
    same(view(await sync.readRecovery(recoveryId!)), view(chat), 'recovery')
    same((await sync.listRecovery())[0].name, odd, 'recovery name')
    const [summary] = await sync.listChats()
    same(summary.recordState === 'versioned' && [summary.heads, summary.hash], [value.heads, value.hash], 'summary')
  })

  test('keeps chats with shared id prefixes apart', async (harness) => {
    const ids = ['chat', `chat${COPY_SEPARATOR}copy`, `chat${COPY_SEPARATOR}copy.1`, 'chat2', 'cha']
    for (const id of ids) {
      await create(harness, id)
      await write(harness, id, {
        change: replace(makeChat(id, `text of ${id}`)),
        record: record([`w-${id}`], [`v-${id}`]),
        saveRecovery: take(),
      })
    }
    const before = await dump(harness, ids)
    await write(harness, 'chat', { change: remove, record: record(['gone'], [], null), saveRecovery: take(1) })
    await harness.sync.clearJournal('chat', 3)
    const after = await dump(harness, ids)
    same(after.reads.slice(1), before.reads.slice(1), 'other chats')
    same(
      after.recovery.filter((entry) => entry.sessionId !== 'chat'),
      before.recovery.filter((entry) => entry.sessionId !== 'chat'),
      'other recovery copies'
    )
    same(
      after.journal,
      before.journal.filter((entry) => entry.sessionId !== 'chat'),
      'other journal entries'
    )
  })

  test('reports a corrupt record for its chat only', async (harness) => {
    for (const id of ['bad', 'history', 'good']) await create(harness, id)
    await write(harness, 'history', { change: keep, record: record(['b'], ['a']) })
    await harness.corruptRecord('bad', 'record')
    await harness.corruptRecord('history', 'history')
    const { sync } = await harness.reopen()
    for (const id of ['bad', 'history']) {
      const error = await rejects(sync.readForSync(id), SessionSyncCorruptRecordError, id)
      same(error.sessionId, id, 'which chat')
    }
    same((await sync.readForSync('good')).state, 'present', 'others still read')
    const chats = byKey(await sync.listChats(), (entry) => entry.sessionId)
    same(
      chats.map((entry) => entry.sessionId),
      ['bad', 'good', 'history'],
      'listing is not broken'
    )
    same([chats[0].recordState, chats[1].recordState], ['corrupt', 'versioned'], 'states')
    same([chats[0].checkedRevision, chats[1].checkedRevision], [null, 1], 'a corrupt record vouches for nothing')
    const token = chats[0].recordToken!
    await rejects(
      sync.markChecked({ sessionId: 'bad', expectedRevision: 1, expectedRecordToken: token }),
      SessionSyncStoreError,
      'a corrupt record cannot be marked'
    )
    await sync.apply({
      sessionId: 'bad',
      expectedRevision: 1,
      expectedRecordToken: token,
      contentHash: null,
      change: keep,
      record: RESET,
      saveRecovery: null,
    })
    same((await sync.readForSync('bad')).record, RESET, 'the listed token allows a repair')
  })

  test('import resets the record, keeps the old rows and writes no journal', async (harness) => {
    const old = makeChat('c')
    await create(harness, 'c', old)
    await harness.sync.clearJournal('c', 1)
    const read = await harness.sync.readForSync('c')
    const imported = makeChat('c', 'from a backup')
    await harness.importChat(imported.session, imported.rows)
    const { sync } = await harness.reopen()
    const after = await sync.readForSync('c')
    same([after.state, after.revision, after.record], ['present', 2, RESET], 'reset at the next revision')
    ok(after.recordToken !== read.recordToken, 'token changes')
    same(viewOfRead(after), view(imported), 'imported rows')
    const [summary, ...rest] = await sync.listRecovery()
    same([rest.length, summary.sessionId, summary.reason], [0, 'c', 'import-reset'], 'recovery')
    ok(Number.isFinite(summary.savedAt), 'the import records a time')
    same(view(await sync.readRecovery(summary.id)), view(old), 'the replaced chat')
    same(await sync.listJournal(), [], 'no journal')
    same(await listed(sync, 'c'), [2, null, 'present', 'reset'], 'an imported chat must be read')
    await rejects(
      sync.markChecked({ sessionId: 'c', expectedRevision: 2, expectedRecordToken: after.recordToken! }),
      SessionSyncStoreError,
      'a reset record has no hash to vouch for'
    )
  })

  test('import of a new or deleted chat resets the record without recovery', async (harness) => {
    const chat = makeChat('new')
    await harness.importChat(chat.session, chat.rows)
    const read = await harness.sync.readForSync('new')
    same([read.state, read.revision, read.record], ['present', 1, RESET], 'new chat')
    await create(harness, 'c')
    await write(harness, 'c', { change: remove, record: record(['gone'], [], null) })
    await harness.sync.clearJournal('c', 2)
    const again = makeChat('c')
    await harness.importChat(again.session, again.rows)
    const after = await harness.sync.readForSync('c')
    same([after.state, after.revision, after.record], ['present', 3, RESET], 'deleted chat')
    same(await harness.sync.listRecovery(), [], 'nothing to keep')
    same(await harness.sync.listJournal(), [], 'no journal')
  })

  test('import of a conflict copy makes the parent stop claiming that version', async (harness) => {
    const copyId = `p${COPY_SEPARATOR}x`
    await create(harness, 'p')
    await write(harness, 'p', {
      change: keep,
      record: record(['p2'], ['v-p', 'copy-head', 'copy-old'], 'p-hash', ['m']),
    })
    await write(harness, copyId, { change: replace(makeChat(copyId)), record: record(['copy-head'], ['copy-old']) })
    const before = await dump(harness, ['p'])
    const imported = makeChat(copyId, 'old backup')
    await harness.importChat(imported.session, imported.rows)
    const { sync } = await harness.reopen()
    const parent = await sync.readForSync('p')
    same(
      comparableRecord(parent.record),
      comparableRecord(record(['p2'], ['v-p', 'copy-old'], 'p-hash', ['m'])),
      'only the copy’s heads leave the history'
    )
    ok(parent.recordToken !== before.reads[0].token, 'parent token changes')
    same([parent.revision, viewOfRead(parent)], [before.reads[0].revision, before.reads[0].chat], 'parent rows')
    same(await listed(sync, 'p'), [1, 1, 'present', 'versioned'], 'the parent stays checked')
    same(await listed(sync, copyId), [2, null, 'present', 'reset'], 'the copy does not')
    same((await sync.readForSync(copyId)).record, RESET, 'copy record')
    same(
      (await sync.listRecovery()).map((entry) => entry.sessionId),
      [copyId],
      'no recovery for the parent'
    )
    same(
      (await sync.listJournal()).map((entry) => `${entry.sessionId}@${entry.revision}`).sort(),
      ['p@1', `${copyId}@1`],
      'the import adds nothing to the journal'
    )
  })

  test('import over corrupt records still succeeds', async (harness) => {
    const childId = `p${COPY_SEPARATOR}x`
    await create(harness, 'p')
    await create(harness, childId)
    await harness.corruptRecord('p', 'record')
    const child = makeChat(childId, 'backup')
    await harness.importChat(child.session, child.rows)
    same((await harness.sync.readForSync(childId)).record, RESET, 'corrupt parent')
    await rejects(harness.sync.readForSync('p'), SessionSyncCorruptRecordError, 'the parent is left as it was')
    const parent = makeChat('p', 'backup')
    await harness.importChat(parent.session, parent.rows)
    same((await harness.sync.readForSync('p')).record, RESET, 'corrupt record is replaced')
  })

  test('a failed import changes nothing', async (harness) => {
    const copyId = `p${COPY_SEPARATOR}x`
    await create(harness, 'p')
    await write(harness, 'p', { change: keep, record: record(['p2'], ['copy-head']) })
    await write(harness, copyId, { change: replace(makeChat(copyId)), record: record(['copy-head']) })
    const before = await dump(harness, ['p', copyId])
    const imported = makeChat(copyId, 'backup')
    harness.failNextPublish()
    let failed = false
    await harness.importChat(imported.session, imported.rows).catch(() => {
      failed = true
    })
    ok(failed, 'the injected failure must reach the import')
    same(await dump(await harness.reopen(), ['p', copyId]), before, 'parent, record, rows and recovery')
  })

  test('lists every chat with its rows, record and checked revision', async (harness) => {
    for (const id of ['app', 'app-deleted']) {
      const chat = makeChat(id)
      await harness.rows.writeRows({ record: chat.session, rows: chat.rows, revision: 1 }, null)
    }
    await harness.rows.deleteRows('app-deleted', 1)
    const synced = await create(harness, 'synced')
    await create(harness, 'lost')
    await harness.loseRows('lost')
    const noRows = await write(harness, 'record-only', { change: keep, record: record(['r']) })
    const { sync } = await harness.reopen()
    const chats = await listing(sync)
    same(
      chats.map((chat) => chat.sessionId),
      ['app', 'app-deleted', 'lost', 'record-only', 'synced'],
      'all chats, once each'
    )
    const none = { checkedRevision: null, recordState: 'none', recordToken: null }
    same(chats[0], { sessionId: 'app', revision: 1, rowState: 'present', ...none }, 'rows without record')
    same(chats[1], { sessionId: 'app-deleted', revision: 2, rowState: 'deleted', ...none }, 'deleted without record')
    same(await listed(sync, 'lost'), [2, 1, 'missing', 'versioned'], 'lost rows')
    same(
      chats[3],
      {
        sessionId: 'record-only',
        revision: null,
        rowState: 'missing',
        checkedRevision: null,
        recordState: 'versioned',
        recordToken: noRows.recordToken,
        heads: ['r'],
        hash: 'hash-r',
      },
      'record without rows'
    )
    same(
      chats[4],
      {
        sessionId: 'synced',
        revision: 1,
        rowState: 'present',
        checkedRevision: 1,
        recordState: 'versioned',
        recordToken: synced.recordToken,
        heads: ['v-synced'],
        hash: 'hash-v-synced',
      },
      'synced chat'
    )
  })

  test('apply marks the resulting revision as checked', async (harness) => {
    await create(harness, 'c')
    same(await listed(harness.sync, 'c'), [1, 1, 'present', 'versioned'], 'replace')
    await appSaves(harness, 'c')
    same(await listed(harness.sync, 'c'), [2, 1, 'present', 'versioned'], 'a save leaves it behind')
    await write(harness, 'c', { change: keep, record: record(['v2']) })
    same(await listed(harness.sync, 'c'), [2, 2, 'present', 'versioned'], 'keep')
    await write(harness, 'c', { change: remove, record: record(['gone'], [], null) })
    same(await listed(harness.sync, 'c'), [3, 3, 'deleted', 'versioned'], 'delete')
    await write(harness, 'c', { change: replace(makeChat('c')), record: record(['back']) })
    same(await listed(harness.sync, 'c'), [4, 4, 'present', 'versioned'], 'after a delete')
    await write(harness, 'c', { change: keep, record: RESET })
    same(await listed(harness.sync, 'c'), [4, null, 'present', 'reset'], 'a reset record')
    // A record rewritten while the content is ahead of it, as `copy-merged` can be.
    await write(harness, 'c', { change: keep, record: record(['m'], [], 'old'), contentHash: 'newer' })
    same(await listed(harness.sync, 'c'), [4, null, 'present', 'versioned'], 'uncommitted content')
  })

  test('marks a later revision as checked without touching anything else', async (harness) => {
    await create(harness, 'c')
    await write(harness, 'c', {
      change: replace(makeChat('c', 'second')),
      record: record(['v2']),
      saveRecovery: take(),
    })
    await appSaves(harness, 'c')
    // A crash between the save and the mark: after the restart the chat still asks to be read.
    const restarted = await harness.reopen()
    same(await listed(restarted.sync, 'c'), [3, 2, 'present', 'versioned'], 'needs a check')
    const before = await dump(restarted, ['c'])
    const token = before.reads[0].token!
    await restarted.sync.markChecked({ sessionId: 'c', expectedRevision: 3, expectedRecordToken: token })
    const marked = await restarted.reopen()
    same(await dump(marked, ['c']), { ...before, chats: [{ ...before.chats[0], checkedRevision: 3 }] }, 'only that')
    await appSaves(marked, 'c')
    same(await listed(marked.sync, 'c'), [4, 3, 'present', 'versioned'], 'saved again')
  })

  test('refuses a mark made from a stale read', async (harness) => {
    const first = await create(harness, 'c')
    await write(harness, 'c', { change: keep, record: record(['v2']) })
    const { recordToken } = await harness.sync.readForSync('c')
    await appSaves(harness, 'c')
    const before = await dump(harness, ['c', 'd'])
    const wrong: Array<[string, number | null, string, 'revision' | 'record']> = [
      ['c', 1, recordToken!, 'revision'],
      ['c', null, recordToken!, 'revision'],
      ['c', 2, first.recordToken, 'record'],
      ['d', null, recordToken!, 'record'],
    ]
    for (const [sessionId, expectedRevision, expectedRecordToken, mismatch] of wrong) {
      const error = await rejects(
        harness.sync.markChecked({ sessionId, expectedRevision, expectedRecordToken }),
        SessionSyncConflictError,
        `mark of ${sessionId} at ${expectedRevision}`
      )
      same(error.mismatch, mismatch, 'mismatch')
    }
    same(await dump(harness, ['c', 'd']), before, 'nothing changed')
  })

  test('a plan made before an import conflicts', async (harness) => {
    await create(harness, 'c')
    const read = await harness.sync.readForSync('c')
    const imported = makeChat('c', 'backup')
    await harness.importChat(imported.session, imported.rows)
    await rejects(
      harness.sync.apply({
        sessionId: 'c',
        expectedRevision: read.revision,
        expectedRecordToken: read.recordToken,
        change: replace(makeChat('c', 'synced')),
        record: record(['v2']),
        contentHash: 'hash-v2',
        saveRecovery: take(),
      }),
      SessionSyncConflictError,
      'stale plan'
    )
    same((await harness.sync.readForSync('c')).record, RESET, 'import wins')
    await rejects(
      harness.rows.writeRows({ record: imported.session, rows: imported.rows, revision: 2 }, 1),
      SessionRowConflictError,
      'rows too'
    )
  })

  return cases
}
