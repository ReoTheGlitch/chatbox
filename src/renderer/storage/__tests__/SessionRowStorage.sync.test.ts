import 'fake-indexeddb/auto'
import type { SessionRowStorePort, SessionRows, SessionSyncApply, SessionSyncStorePort } from '@chatbox/core/ports'
import { projectRowFixture, storageRowFixture } from '@chatbox/core/ports/testing/session-row-fixtures'
import {
  createSessionSyncStoreContract,
  type SessionSyncStoreHarness,
} from '@chatbox/core/ports/testing/session-sync-store-contract'
import type { MessageRow, SessionRecordV2, ThreadRow } from '@chatbox/core/session/session-tree'
import type { VersionRecord } from '@chatbox/core/sync/version-record'
import { IDBFactory, IDBIndex, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IndexedDBSessionRowStore, SESSION_ROW_DB_NAME } from '../SessionRowStorage'
import { REVISION_HEAD_THREAD_ID, SYNC_STORES, THREAD_HEAD_INDEX } from '../session-row-idb-records'
import { openSessionRowDatabase, SESSION_ROW_SCHEMA } from '../session-row-idb-schema'

const opened: IndexedDBSessionRowStore[] = []

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of opened.splice(0)) store.close()
})

function rowStore() {
  const store = new IndexedDBSessionRowStore()
  opened.push(store)
  return store
}

function openRaw(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SESSION_ROW_DB_NAME)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function raw<Value>(
  mode: IDBTransactionMode,
  stores: string[],
  work: (tx: IDBTransaction) => () => Value
): Promise<Value> {
  const db = await openRaw()
  try {
    return await new Promise<Value>((resolve, reject) => {
      const tx = db.transaction(stores, mode)
      const result = work(tx)
      tx.oncomplete = () => resolve(result())
      tx.onabort = tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Every record of every store, so that "nothing changed" means the bytes on disk. */
async function disk(): Promise<Record<string, unknown[]>> {
  const db = await openRaw()
  const names = Array.from(db.objectStoreNames)
  db.close()
  return raw('readonly', names, (tx) => {
    const requests = names.map((name) => [name, tx.objectStore(name).getAll()] as const)
    return () => Object.fromEntries(requests.map(([name, request]) => [name, request.result]))
  })
}

/**
 * Really aborts the next transaction that writes a version record, once it has issued no further write for
 * a few request rounds: everything was requested, nothing is committed.
 */
function abortNextPublish() {
  let writes = 0
  let armed = true
  const originals = { put: IDBObjectStore.prototype.put, add: IDBObjectStore.prototype.add }
  const remove = IDBObjectStore.prototype.delete
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
    writes++
    return originals.add.apply(this, args)
  })
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) {
    writes++
    return remove.apply(this, args)
  })
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
    writes++
    const request = originals.put.apply(this, args)
    if (armed && this.name === 'syncRecords') {
      armed = false
      const tx = this.transaction
      let seen = writes
      let quiet = 0
      const probe = () => {
        this.count().onsuccess = () => {
          quiet = seen === writes ? quiet + 1 : 0
          seen = writes
          if (quiet < 20) return probe()
          vi.restoreAllMocks()
          tx.abort()
        }
      }
      probe()
    }
    return request
  })
}

function harness(store: IndexedDBSessionRowStore = rowStore()): SessionSyncStoreHarness {
  return {
    sync: store.sync,
    rows: store,
    reopen: async () => {
      store.close()
      return harness()
    },
    failNextPublish: abortNextPublish,
    importChat: (session, rows) => importChat(store, session, rows),
    corruptRecord: async (sessionId, part) => {
      await store.initialize()
      await raw('readwrite', ['syncRecords', 'syncHistory'], (tx) => {
        const records = tx.objectStore('syncRecords')
        if (part === 'history') tx.objectStore('syncHistory').put({ sessionId, versionId: '' })
        else {
          const read = records.get([sessionId])
          read.onsuccess = () => records.put({ ...read.result, value: { format: 99 } })
        }
        return () => undefined
      })
    },
    loseRows: async (sessionId) => {
      const snapshot = (await store.readSnapshot(sessionId))!
      await raw('readwrite', ['threads', 'messages', 'messageTree'], (tx) => {
        // Like the other stores' harnesses, the loss moves the revision on: something wrote the chat.
        const threads = tx.objectStore('threads')
        const head = threads.get([sessionId, REVISION_HEAD_THREAD_ID])
        head.onsuccess = () => threads.put({ ...head.result, commitRevision: snapshot.revision + 1 })

        for (const { threadId } of snapshot.rows.threads) tx.objectStore('threads').delete([sessionId, threadId])
        for (const { messageId, threadId } of snapshot.rows.messages) {
          tx.objectStore('messages').delete([sessionId, messageId])
          tx.objectStore('messageTree').delete([sessionId, threadId, messageId])
        }
        return () => undefined
      })
    },
  }
}

async function importChat(store: SessionRowStorePort, session: SessionRecordV2, rows: SessionRows) {
  const writer = await store.stageImportRows!(session, 'job')
  try {
    for (const thread of rows.threads) await writer.appendThread(thread)
    for (const message of rows.messages) await writer.appendMessage(message)
    await writer.prepare()
    await writer.publish()
  } finally {
    await writer.dispose()
  }
}

describe('IndexedDBSessionSyncStore shared contract', () => {
  for (const contractCase of createSessionSyncStoreContract(() => harness())) {
    // The long-history case takes several seconds here and more on a loaded machine.
    it(contractCase.name, contractCase.run, 60_000)
  }
})

/** A linear chat of invented messages. */
function makeChat(id: string, texts: string[] = ['hello', 'world']) {
  const thread: ThreadRow = {
    sessionId: id,
    threadId: 't',
    threadOrder: -1,
    name: 'thread',
    createdAt: 1,
    rootMessageId: null,
    activeLeafMessageId: null,
    compactionPoints: [],
  }
  const messages = texts.map(
    (text, index): MessageRow => ({
      sessionId: id,
      threadId: 't',
      messageId: `m${index}`,
      parentMessageId: index ? `m${index - 1}` : null,
      activeChildId: index + 1 < texts.length ? `m${index + 1}` : null,
      siblingOrder: 0,
      kind: 'message',
      status: 'settled',
      createdAt: 1,
      updatedAt: 1,
      branchId: null,
      message: { id: `m${index}`, role: 'user', contentParts: [{ type: 'text', text }] },
    })
  )
  const snapshot = storageRowFixture(
    projectRowFixture({
      revision: 1,
      record: { id, type: 'chat', name: id, activeThreadId: 't', storageFormat: 'rows' },
      rows: { sessionId: id, threads: [thread], messages },
    })
  )
  return { session: snapshot.record, rows: snapshot.rows }
}

const version = (head: string, history: string[] = [], merged: string[] = []): VersionRecord => ({
  format: 1,
  heads: [head],
  history,
  hash: `hash-${head}`,
  merged,
})

async function write(
  sync: SessionSyncStorePort,
  sessionId: string,
  change: SessionSyncApply['change'],
  record: VersionRecord,
  saveRecovery = false
) {
  const read = await sync.readForSync(sessionId)
  return sync.apply({
    sessionId,
    expectedRevision: read.revision,
    expectedRecordToken: read.recordToken,
    change,
    record,
    contentHash: change.kind === 'delete' ? null : record.hash,
    saveRecovery: saveRecovery ? { reason: 'take', savedAt: 1 } : null,
  })
}

/** Aborts at the `at`th write request; reports how many there were. */
function abortAtWrite(at: number) {
  const seen = { writes: 0 }
  for (const method of ['put', 'add', 'delete'] as const) {
    const original = IDBObjectStore.prototype[method] as (...args: unknown[]) => IDBRequest
    vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      // Staged import and publish rows are invisible; failures there are the row store's own tests.
      if (this.name !== 'rowTransferStage' && ++seen.writes === at) {
        this.transaction.abort()
        throw new DOMException('injected write failure', 'AbortError')
      }
      return original.apply(this, args) as never
    })
  }
  return seen
}

describe('IndexedDBSessionSyncStore atomicity', () => {
  const replaced = () => ({ kind: 'replace' as const, ...makeChat('p~x', ['new', 'text', 'more']) })
  it.each([
    ['replace', (s: IndexedDBSessionRowStore) => write(s.sync, 'p~x', replaced(), version('v2', ['v1'], ['m']), true)],
    ['delete', (s: IndexedDBSessionRowStore) => write(s.sync, 'p~x', { kind: 'delete' }, version('v2', ['v1']), true)],
    ['keep', (s: IndexedDBSessionRowStore) => write(s.sync, 'p~x', { kind: 'keep' }, version('v2', ['v1']), true)],
    ['import', (s: IndexedDBSessionRowStore) => importChat(s, makeChat('p~x').session, makeChat('p~x').rows)],
  ])('%s is all or nothing at every single write', async (_name, operation) => {
    const store = rowStore()
    await write(store.sync, 'p', { kind: 'replace', ...makeChat('p') }, version('p1', ['v1', 'other']))
    await write(store.sync, 'p~x', { kind: 'replace', ...makeChat('p~x') }, version('v1', ['old'], ['gone']))
    const before = await disk()
    let failures = 0
    for (let at = 1; ; at++) {
      const seen = abortAtWrite(at)
      const failed = await operation(store).then(
        () => false,
        () => true
      )
      vi.restoreAllMocks()
      if (seen.writes < at) {
        expect(failed).toBe(false)
        break
      }
      expect(failed, `write ${at}`).toBe(true)
      const after = await disk()
      delete before.rowTransferStage
      delete after.rowTransferStage
      expect(after, `write ${at}`).toEqual(before)
      failures++
    }
    expect(failures).toBeGreaterThan(5)
  })

  it('publishes a replacement too large to hold in memory in the same single transaction', async () => {
    const store = rowStore()
    await write(store.sync, 'c', { kind: 'replace', ...makeChat('c') }, version('v1'))
    const large = makeChat('c', ['a'.repeat(9 * 1024 * 1024), 'end'])
    const before = await disk()
    abortNextPublish()
    await expect(write(store.sync, 'c', { kind: 'replace', ...large }, version('v2'), true)).rejects.toThrow()
    expect(await disk()).toEqual(before)
    await write(store.sync, 'c', { kind: 'replace', ...large }, version('v2'), true)
    expect((await store.readSnapshot('c'))?.rows.messages).toHaveLength(2)
    expect((await disk()).rowTransferStage).toEqual([])
  })
})

describe('IndexedDBSessionSyncStore and the row store', () => {
  it('invalidates the caches and projections a replacement must', async () => {
    const store = rowStore()
    await write(store.sync, 'c', { kind: 'replace', ...makeChat('c') }, version('v1'))
    await store.commitResourceLibrary({ sessionId: 'c', expectedRevision: 1, entries: [] })
    await raw('readwrite', ['tokenCache'], (tx) => {
      tx.objectStore('tokenCache').put({ sessionId: 'c', messageId: 'm0', cacheKey: 'k' })
      return () => undefined
    })
    expect((await store.readResourceLibrary('c'))?.verifiedRevision).toBe(1)

    const next = makeChat('c', ['one', 'two', 'three'])
    next.rows.messages[2].status = 'generating'
    await write(store.sync, 'c', { kind: 'replace', ...next }, version('v2'))

    const after = await disk()
    expect(after.tokenCache).toEqual([])
    expect(after.sessionResourceState).toEqual([])
    expect(after.messageTree).toMatchObject([
      { messageId: 'm0', activeChildId: 'm1', role: 'user' },
      { messageId: 'm1', activeChildId: 'm2', role: 'user' },
      { messageId: 'm2', activeChildId: null, role: 'user' },
    ])
    expect(await store.findMessagesByStatus('generating')).toEqual([{ sessionId: 'c', threadId: 't', messageId: 'm2' }])
    expect((await store.readThread({ sessionId: 'c', expectedRevision: 2 }))?.revision).toBe(2)
  })

  it.each([
    ['replace', { kind: 'replace' as const, ...makeChat('c', ['from sync']) }],
    ['delete', { kind: 'delete' as const }],
  ])('lets only one of a sync %s and an app save made at the same moment win', async (_kind, change) => {
    const store = rowStore()
    await write(store.sync, 'c', { kind: 'replace', ...makeChat('c') }, version('v1'))
    const read = await store.sync.readForSync('c')
    const saved = makeChat('c', ['typed by the user'])
    // The sync write is issued first, so the save lands after any check made outside its transaction.
    const results = await Promise.allSettled([
      store.sync.apply({
        sessionId: 'c',
        expectedRevision: 1,
        expectedRecordToken: read.recordToken,
        change,
        record: version('v2', ['v1']),
        contentHash: null,
        saveRecovery: null,
      }),
      store.writeRows({ record: saved.session, rows: saved.rows, revision: 2 }, 1),
    ])
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
  })

  it('imports over rows that can no longer be read, keeping what is stored', async () => {
    const store = rowStore()
    await write(store.sync, 'c', { kind: 'replace', ...makeChat('c') }, version('v1'))
    await raw('readwrite', ['messageTree'], (tx) => {
      tx.objectStore('messageTree').clear()
      return () => undefined
    })
    await expect(store.readSnapshot('c')).rejects.toThrow()
    await importChat(store, makeChat('c', ['restored']).session, makeChat('c', ['restored']).rows)
    expect((await store.readSnapshot('c'))?.rows.messages).toHaveLength(1)
    const [copy] = await store.sync.listRecovery()
    expect((await store.sync.readRecovery(copy.id))?.rows.messages).toHaveLength(2)
  })

  it('writes only the history differences', async () => {
    const store = rowStore()
    const history = Array.from({ length: 300 }, (_, index) => `h${index}`)
    await write(store.sync, 'c', { kind: 'keep' }, version('v1', history, ['m1', 'm2']))
    const writes: string[] = []
    for (const method of ['put', 'add', 'delete'] as const) {
      const original = IDBObjectStore.prototype[method] as (...args: unknown[]) => IDBRequest
      vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
        this: IDBObjectStore,
        ...args: unknown[]
      ) {
        writes.push(`${this.name}.${method}`)
        return original.apply(this, args) as never
      })
    }
    await write(store.sync, 'c', { kind: 'keep' }, version('v2', [...history.slice(1), 'v1'], ['m1']))
    expect(writes.sort()).toEqual(['syncHistory.add', 'syncHistory.delete', 'syncMerged.delete', 'syncRecords.put'])
  })

  it('lists chats with a fixed number of reads, none of bodies or histories', async () => {
    const store = rowStore()
    const reads: string[] = []
    const count = async (chats: number, from: number) => {
      for (let index = from; index < chats; index++) {
        const id = `c${index}`
        await write(store.sync, id, { kind: 'replace', ...makeChat(id) }, version(`v${index}`, ['a', 'b']))
        if (index % 2) await write(store.sync, id, { kind: 'delete' }, version(`d${index}`), true)
      }
      for (const prototype of [IDBObjectStore.prototype, IDBIndex.prototype])
        for (const name of ['get', 'getAll', 'getAllKeys', 'openCursor', 'openKeyCursor', 'count'] as const) {
          const methods = prototype as unknown as Record<typeof name, (...args: unknown[]) => unknown>
          const original = methods[name]
          vi.spyOn(methods, name).mockImplementation(function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
            const source = 'objectStore' in this ? `${this.objectStore.name}.${this.name}` : this.name
            reads.push(`${source}.${name}`)
            return original.apply(this, args)
          })
        }
      reads.length = 0
      expect(await store.sync.listChats()).toHaveLength(chats)
      vi.restoreAllMocks()
      return [...reads].sort()
    }
    const few = await count(3, 0)
    expect(few).toEqual([
      'messages.bySession.openKeyCursor',
      'syncRecords.getAll',
      `threads.${THREAD_HEAD_INDEX}.getAll`,
      'threads.getAllKeys',
    ])
    expect(await count(25, 3)).toEqual(few)
  })
})

describe('upgrading a database without sync stores', () => {
  const previousSchema = SESSION_ROW_SCHEMA.filter((store) => !SYNC_STORES.includes(store.name)).map((store) => ({
    ...store,
    indexes: store.indexes?.filter((index) => index.name !== THREAD_HEAD_INDEX),
  }))
  const openAsPrevious = () =>
    openSessionRowDatabase(
      SESSION_ROW_DB_NAME,
      () => true,
      (db) => db.close(),
      previousSchema
    )

  it('keeps the chats byte for byte and stays open to the earlier schema', async () => {
    // Real rows of a chat and a deleted chat, written by the row store into a database of the old shape.
    const donor = rowStore()
    const chat = makeChat('c')
    await donor.writeRows({ record: chat.session, rows: chat.rows, revision: 1 }, null)
    const gone = makeChat('gone')
    await donor.writeRows({ record: gone.session, rows: gone.rows, revision: 1 }, null)
    await donor.deleteRows('gone', 1)
    const content = await disk()
    donor.close()
    globalThis.indexedDB = new IDBFactory()

    const old = await openAsPrevious()
    expect(old.version).toBe(1)
    expect(Array.from(old.objectStoreNames)).not.toContain('syncRecords')
    await new Promise<void>((resolve, reject) => {
      const tx = old.transaction(Array.from(old.objectStoreNames), 'readwrite')
      for (const name of Array.from(old.objectStoreNames))
        for (const value of content[name]) tx.objectStore(name).put(value)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    old.close()
    const before = await disk()

    const store = rowStore()
    await store.initialize()
    const after = await disk()
    for (const name of Object.keys(before)) expect(after[name], name).toEqual(before[name])
    for (const name of SYNC_STORES) expect(after[name]).toEqual([])
    expect((await store.sync.listChats()).map((entry) => [entry.sessionId, entry.rowState, entry.revision])).toEqual([
      ['c', 'present', 1],
      ['gone', 'deleted', 2],
    ])
    await write(store.sync, 'c', { kind: 'replace', ...makeChat('c', ['synced']) }, version('v1'), true)
    store.close()

    const again = await openAsPrevious()
    expect(again.version).toBe(2)
    again.close()
    expect((await disk()).syncRecords).toHaveLength(1)
  })
})
