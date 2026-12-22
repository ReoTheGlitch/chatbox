import { OpenEditorRegistry, SyncChatApplier } from '@chatbox/core/application/sync'
import type { SessionSyncStorePort } from '@chatbox/core/ports'
import { InMemorySessionRepository, InMemorySessionSyncStore } from '@chatbox/core/testing'
import { createChatApplication } from '@chatbox/react'
import type { Message } from '@shared/types'
import { QueryObserver } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'

const message = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: 'user',
  contentParts: [{ type: 'text', text }],
  timestamp: 1000,
  ...extra,
})

const record = { format: 1 as const, heads: ['h1'], history: ['h0'], hash: 'v1:synced', merged: [] }

const disposals: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
})

function setup() {
  let ids = 0
  const repository = new InMemorySessionRepository()
  const application = createChatApplication({
    sessionRepository: repository,
    settingsStorage: {} as never,
    settings: { isDesktopLike: () => true },
    queryLifecycle: {} as never,
    session: { createId: () => `id-${++ids}` },
  })
  disposals.push(() => application.dispose())
  const store = new InMemorySessionSyncStore(repository.rowStore)
  const flags = { generating: false, submitting: false, queued: false }
  const editors = new OpenEditorRegistry()
  const options = {
    sessions: application.sessions,
    store,
    readRows: (id: string) => repository.rowStore.readSnapshot(id),
    readRevision: (id: string) => repository.rowStore.getRevision(id),
    discardSessionRecord: (id: string) => repository.recordStore.removeRecord(id),
    isGenerating: () => flags.generating,
    isSubmitting: () => flags.submitting,
    hasQueuedWork: () => flags.queued,
    editors,
  }
  const applier = new SyncChatApplier(options)
  return { ...application, application, repository, store, flags, editors, applier, options }
}

type Harness = ReturnType<typeof setup>

const createChat = (h: Harness, text = 'old text', extra: Partial<Message> = {}) =>
  h.sessions.createSession({ name: 'Chat', type: 'chat', messages: [message('m1', text, extra)] })

/** What the engine does with a plan: replaces every message, under the token it read. */
async function replaceText(store: SessionSyncStorePort, id: string, text: string, header: object = {}) {
  const read = await store.readForSync(id)
  if (read.state !== 'present') throw new Error(read.state)
  const rows = {
    ...read.snapshot.rows,
    messages: read.snapshot.rows.messages.map((row) => ({
      ...row,
      message: { ...row.message, contentParts: [{ type: 'text' as const, text }] },
    })),
  }
  return store.apply({
    sessionId: id,
    expectedRevision: read.revision,
    expectedRecordToken: read.recordToken,
    change: { kind: 'replace', session: { ...read.snapshot.record, ...header }, rows },
    record,
    contentHash: 'v1:synced',
    saveRecovery: { reason: 'take' as never, savedAt: 1 },
  })
}

async function deleteChat(store: SessionSyncStorePort, id: string) {
  const read = await store.readForSync(id)
  return store.apply({
    sessionId: id,
    expectedRevision: read.revision,
    expectedRecordToken: read.recordToken,
    change: { kind: 'delete' },
    record: { ...record, hash: null },
    contentHash: null,
    saveRecovery: { reason: 'take' as never, savedAt: 1 },
  })
}

/** A copy of a chat under another id, as sync creates one that this device never had. */
async function createFromSync(h: Harness, fromId: string, newId: string, header: object = {}) {
  const source = await h.repository.rowStore.readSnapshot(fromId)
  return h.applier.run(newId, (store) =>
    store.apply({
      sessionId: newId,
      expectedRevision: null,
      expectedRecordToken: null,
      change: {
        kind: 'replace',
        session: { ...source!.record, id: newId, ...header },
        rows: {
          sessionId: newId,
          threads: source!.rows.threads.map((row) => ({ ...row, sessionId: newId })),
          messages: source!.rows.messages.map((row) => ({ ...row, sessionId: newId })),
        },
      },
      record,
      contentHash: 'v1:synced',
      saveRecovery: null,
    })
  )
}

const texts = async (h: Harness, id: string) =>
  (await h.repository.rowStore.readSnapshot(id))?.rows.messages.map((row) =>
    row.message.contentParts.map((part) => (part.type === 'text' ? part.text : '')).join('')
  )

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('sync writes in the running app', () => {
  it('a normal save waits behind a sync run', async () => {
    const h = setup()
    const chat = await createChat(h)
    const gate = deferred()
    const running = h.applier.run(chat.id, async (store) => {
      await gate.promise
      await replaceText(store, chat.id, 'synced')
    })
    await settle()
    let saved = false
    const save = h.sessions.insertMessage(chat.id, message('m2', 'typed')).then(() => {
      saved = true
    })
    await settle()
    expect(saved).toBe(false)
    gate.resolve()
    await expect(running).resolves.toMatchObject({ status: 'done' })
    await save
    expect(await texts(h, chat.id)).toEqual(['synced', 'typed'])
  })

  it('a sync run waits behind a normal save', async () => {
    const h = setup()
    const chat = await createChat(h)
    const gate = deferred()
    const applyDiff = h.repository.rowStore.applyDiff.bind(h.repository.rowStore)
    vi.spyOn(h.repository.rowStore, 'applyDiff').mockImplementationOnce(async (...args) => {
      await gate.promise
      return applyDiff(...args)
    })
    const save = h.sessions.insertMessage(chat.id, message('m2', 'typed'))
    await settle()
    const work = vi.fn(async (store: SessionSyncStorePort) => (await store.readForSync(chat.id)).revision)
    const running = h.applier.run(chat.id, work)
    await settle()
    expect(work).not.toHaveBeenCalled()
    gate.resolve()
    await save
    await expect(running).resolves.toEqual({ status: 'done', value: 2 })
  })

  it.each([
    ['generating', (h: Harness) => (h.flags.generating = true)],
    ['generating', (h: Harness) => (h.flags.submitting = true)],
    ['queued', (h: Harness) => (h.flags.queued = true)],
    ['editing', (h: Harness, id: string) => h.editors.register(id)],
  ])('reports a %s chat as busy without running the work', async (reason, make) => {
    const h = setup()
    const chat = await createChat(h)
    make(h, chat.id)
    const work = vi.fn(async () => 1)
    await expect(h.applier.run(chat.id, work)).resolves.toEqual({ status: 'busy', reason })
    expect(work).not.toHaveBeenCalled()
  })

  it('reports a tool call waiting for approval', async () => {
    const h = setup()
    const chat = await createChat(h, '', {
      role: 'assistant',
      contentParts: [
        {
          type: 'tool-call',
          state: 'paused',
          toolCallId: 't',
          toolName: 'x',
          args: {},
          pauseReason: { type: 'tool_call_limit' },
        } as never,
      ],
    })
    h.flags.generating = true
    await expect(h.applier.run(chat.id, async () => 1)).resolves.toEqual({
      status: 'busy',
      reason: 'awaiting-approval',
    })
  })

  it('recovers a reply a crash left generating, then runs', async () => {
    const h = setup()
    const chat = await createChat(h, 'partial', { role: 'assistant', generating: true })
    await expect(h.applier.run(chat.id, async () => 1)).resolves.toMatchObject({ status: 'done' })
  })

  it('reports an unmigratable chat and a locked storage', async () => {
    const h = setup()
    await h.repository.recordStore.setRecord({ id: 'bad', name: 'x', messages: 1 } as never)
    await expect(h.applier.run('bad', async () => 1)).resolves.toEqual({ status: 'busy', reason: 'unmigrated' })
    const chat = await createChat(h)
    const gate = deferred()
    const exclusive = h.sessionWrites.withExclusiveAccess(() => gate.promise)
    await expect(h.applier.run(chat.id, async () => 1)).resolves.toEqual({ status: 'busy', reason: 'locked' })
    gate.resolve()
    await exclusive
  })

  it('an editor opened before a sync keeps the chat as it was', async () => {
    const h = setup()
    const chat = await createChat(h)
    const close = h.editors.register(chat.id)
    const result = await h.applier.run(chat.id, (store) => replaceText(store, chat.id, 'synced'))
    expect(result).toEqual({ status: 'busy', reason: 'editing' })
    await h.sessions.updateMessage(chat.id, 'm1', { ...message('m1', 'edited') })
    close()
    await h.applier.run(chat.id, async (store) => expect((await store.readForSync(chat.id)).revision).toBe(2))
    expect(await texts(h, chat.id)).toEqual(['edited'])
  })

  it.each([
    ['stays open', false],
    ['closes again', true],
  ])('refuses the write when an editor opens during the run and %s', async (_name, closes) => {
    const h = setup()
    const chat = await createChat(h)
    const result = await h.applier.run(chat.id, async (store) => {
      const close = h.editors.register(chat.id)
      if (closes) close()
      await replaceText(store, chat.id, 'synced')
    })
    expect(result).toEqual({ status: 'busy', reason: 'editing' })
    expect(await texts(h, chat.id)).toEqual(['old text'])
    expect(await h.store.listJournal()).toEqual([])
  })

  it('still lists an earlier write when an editor opens before a later one', async () => {
    const h = setup()
    const chat = await createChat(h)
    const result = await h.applier.run(chat.id, async (store) => {
      await replaceText(store, chat.id, 'first', { name: 'Renamed' })
      h.editors.register(chat.id)
      await replaceText(store, chat.id, 'second')
    })
    expect(result).toEqual({ status: 'busy', reason: 'editing' })
    expect(await texts(h, chat.id)).toEqual(['first'])
    expect(h.repository.records.get(chat.id)?.name).toBe('Renamed')
  })

  it('refuses an editor that was open when the run was asked for, even if it closes before the lock', async () => {
    const h = setup()
    const chat = await createChat(h)
    const gate = deferred()
    const holding = h.applier.run(chat.id, () => gate.promise)
    await settle()
    const close = h.editors.register(chat.id)
    const work = vi.fn(async () => 1)
    const running = h.applier.run(chat.id, work)
    close()
    gate.resolve()
    await holding
    await expect(running).resolves.toEqual({ status: 'busy', reason: 'editing' })
    expect(work).not.toHaveBeenCalled()
  })

  it('marks a snapshot taken while sync writes as out of date, also after the run', async () => {
    const h = setup()
    const chat = await createChat(h)
    const before = h.editors.syncVersion(chat.id)
    let during = -1
    let changedDuring = false
    await h.applier.run(chat.id, async (store) => {
      await replaceText(store, chat.id, 'synced')
      during = h.editors.syncVersion(chat.id)
      changedDuring = h.editors.changedBySync(chat.id, during)
    })
    expect(changedDuring).toBe(true)
    expect(h.editors.changedBySync(chat.id, before)).toBe(true)
    expect(h.editors.changedBySync(chat.id, during)).toBe(true)
    expect(h.editors.changedBySync(chat.id, h.editors.syncVersion(chat.id))).toBe(false)
  })

  it('has bumped the sync version before the store write', async () => {
    const h = setup()
    const chat = await createChat(h)
    const before = h.editors.syncVersion(chat.id)
    let atWrite = before
    h.store.beforeCommit = () => {
      atWrite = h.editors.syncVersion(chat.id)
    }
    await h.applier.run(chat.id, (store) => deleteChat(store, chat.id))
    expect(atWrite).not.toBe(before)
  })

  it.each([
    ['run', false],
    ['run', true],
    ['repairJournal', false],
    ['repairJournal', true],
  ])('keeps the list and journal entry of a chat that lost its rows: %s, corrupt record %s', async (path, corrupt) => {
    const h = setup()
    const chat = await createChat(h)
    await replaceText(h.store, chat.id, 'synced')
    // Damage: the rows are gone and there is no deletion marker.
    ;(h.repository.rowStore as unknown as { sessions: Map<string, unknown> }).sessions.delete(chat.id)
    if (corrupt) h.store.data.records.get(chat.id)!.value = { format: 99 }
    const events = vi.fn()
    h.sessionEvents.subscribe(events)
    if (path === 'run') await h.applier.run(chat.id, async () => 1)
    else await h.applier.repairJournal()
    expect(h.repository.records.has(chat.id)).toBe(true)
    expect(await h.store.listJournal()).toHaveLength(1)
    expect(events).not.toHaveBeenCalled()
  })

  it('projects a deletion whose version record is corrupt', async () => {
    const h = setup()
    const chat = await createChat(h)
    await deleteChat(h.store, chat.id)
    h.store.data.records.get(chat.id)!.value = { format: 99 }
    await h.applier.repairJournal()
    expect(h.repository.records.has(chat.id)).toBe(false)
    expect(await h.store.listJournal()).toEqual([])
  })

  it('writes only the chat it holds', async () => {
    const h = setup()
    const one = await createChat(h)
    const two = await createChat(h)
    await expect(h.applier.run(one.id, (store) => replaceText(store, two.id, 'x'))).rejects.toThrow()
    expect(await texts(h, two.id)).toEqual(['old text'])
  })

  it('updates the list, keeps the position and clears the journal', async () => {
    const h = setup()
    const chat = await createChat(h)
    const before = h.repository.records.get(chat.id)!.sortOrder
    await h.sessions.listSessionsMetaPage(0)
    await h.applier.run(chat.id, (store) => replaceText(store, chat.id, 'synced', { name: 'Renamed', starred: true }))
    expect(h.repository.records.get(chat.id)).toMatchObject({ name: 'Renamed', starred: true, sortOrder: before })
    expect(h.sessionQueryBridge.getCachedSessionsMeta()[0]).toMatchObject({ name: 'Renamed' })
    expect(await h.store.listJournal()).toEqual([])
  })

  it('lists a new chat by its last activity, archived or pinned, and a conflict copy below its original', async () => {
    const h = setup()
    const chat = await createChat(h)
    const other = await createChat(h)
    await createFromSync(h, chat.id, 'pinned', { starred: true })
    await createFromSync(h, chat.id, 'archived', { hidden: true, archivedAt: 5 })
    const { records } = h.repository
    expect(records.get('pinned')).toMatchObject({ sortOrder: 1000, createdAt: 1000, starred: true })
    expect(records.get('archived')).toMatchObject({ hidden: true, archivedAt: 5 })
    const original = records.get(chat.id)!.sortOrder
    expect(records.get(other.id)!.sortOrder).toBeGreaterThanOrEqual(original)
    const copyId = `${chat.id}~copy`
    await createFromSync(h, chat.id, copyId)
    expect(records.get(copyId)!.sortOrder).toBeLessThan(original)
    const between = [...records.values()].filter(
      (item) => item.sortOrder > records.get(copyId)!.sortOrder && item.sortOrder < original
    )
    expect(between).toEqual([])
  })

  it('replaces an open chat without leaving old text on mounted queries', async () => {
    const h = setup()
    const chat = await createChat(h)
    const header = observe(h, h.sessionQueryBridge.definitions.header(chat.id))
    const body = observe(h, h.sessionQueryBridge.definitions.message(chat.id, 'm1'))
    await settle()
    expect(JSON.stringify(body.getCurrentResult().data)).toContain('old text')
    await h.applier.run(chat.id, (store) => replaceText(store, chat.id, 'synced', { name: 'Renamed' }))
    await settle()
    expect(JSON.stringify(body.getCurrentResult().data)).toContain('synced')
    expect(header.getCurrentResult().data).toMatchObject({ header: { name: 'Renamed' }, revision: 2 })
  })

  it('deletes an open chat: screens, list, record and cleanup events', async () => {
    const h = setup()
    const chat = await createChat(h)
    await h.repository.recordStore.setRecord({ id: chat.id, name: 'Chat', messages: [] })
    await h.sessions.listSessionsMetaPage(0)
    const header = observe(h, h.sessionQueryBridge.definitions.header(chat.id))
    const body = observe(h, h.sessionQueryBridge.definitions.message(chat.id, 'm1'))
    await settle()
    const events: unknown[] = []
    h.sessionEvents.subscribe((event) => void events.push(event))
    await h.applier.run(chat.id, (store) => deleteChat(store, chat.id))
    await settle()
    expect(header.getCurrentResult().data).toBeNull()
    expect(JSON.stringify(body.getCurrentResult().data ?? null)).not.toContain('old text')
    expect(h.sessionQueryBridge.getCachedSessionsMeta()).toEqual([])
    expect(h.repository.records.has(chat.id)).toBe(false)
    expect(await h.repository.recordStore.getRecord(chat.id)).toBeNull()
    expect(await h.repository.getSessionHeader(chat.id)).toBeNull()
    expect(events).toContainEqual({ type: 'session-will-delete', ids: [chat.id], operation: 'sync deletion' })
    expect(events).toContainEqual({ type: 'session-deleted', ids: [chat.id], bySync: true })
    expect(await h.store.listRecovery()).toHaveLength(1)
    expect(await h.store.listJournal()).toEqual([])
  })

  it('can write a chat again that was deleted here', async () => {
    const h = setup()
    const chat = await createChat(h)
    const source = await createChat(h)
    await h.sessions.deleteSession(chat.id)
    const snapshot = await h.repository.rowStore.readSnapshot(source.id)
    await h.applier.run(chat.id, async (store) => {
      const read = await store.readForSync(chat.id)
      await store.apply({
        sessionId: chat.id,
        expectedRevision: read.revision,
        expectedRecordToken: read.recordToken,
        change: {
          kind: 'replace',
          session: { ...snapshot!.record, id: chat.id },
          rows: {
            sessionId: chat.id,
            threads: snapshot!.rows.threads.map((row) => ({ ...row, sessionId: chat.id })),
            messages: snapshot!.rows.messages.map((row) => ({ ...row, sessionId: chat.id })),
          },
        },
        record,
        contentHash: 'v1:synced',
        saveRecovery: null,
      })
    })
    await h.sessions.insertMessage(chat.id, message('m2', 'typed'))
    expect(await texts(h, chat.id)).toEqual(['old text', 'typed'])
  })

  it('a failure after the store write is not reported as nothing written, and repair finishes it', async () => {
    const h = setup()
    const chat = await createChat(h)
    const update = vi.spyOn(h.repository.meta, 'update').mockRejectedValue(new Error('disk full'))
    await expect(
      h.applier.run(chat.id, (store) => replaceText(store, chat.id, 'synced', { name: 'Renamed' }))
    ).resolves.toMatchObject({ status: 'done' })
    expect(await h.store.listJournal()).toHaveLength(1)
    update.mockRestore()
    await h.applier.repairJournal()
    expect(h.repository.records.get(chat.id)?.name).toBe('Renamed')
    expect(await h.store.listJournal()).toEqual([])
  })

  it('finishes the write when the work fails after it', async () => {
    const h = setup()
    const chat = await createChat(h)
    await expect(
      h.applier.run(chat.id, async (store) => {
        await replaceText(store, chat.id, 'synced', { name: 'Renamed' })
        throw new Error('after')
      })
    ).rejects.toThrow('after')
    expect(h.repository.records.get(chat.id)?.name).toBe('Renamed')
    expect(await h.store.listJournal()).toEqual([])
  })

  it('repairs a crash between the store write and the list, for new, replaced and deleted chats', async () => {
    const h = setup()
    const replaced = await createChat(h)
    const deleted = await createChat(h)
    // Written directly to the store: the process died before the application could project.
    await replaceText(h.store, replaced.id, 'synced', { name: 'Renamed' })
    await deleteChat(h.store, deleted.id)
    const snapshot = await h.repository.rowStore.readSnapshot(replaced.id)
    await h.store.apply({
      sessionId: 'new',
      expectedRevision: null,
      expectedRecordToken: null,
      change: {
        kind: 'replace',
        session: { ...snapshot!.record, id: 'new' },
        rows: {
          sessionId: 'new',
          threads: snapshot!.rows.threads.map((row) => ({ ...row, sessionId: 'new' })),
          messages: snapshot!.rows.messages.map((row) => ({ ...row, sessionId: 'new' })),
        },
      },
      record,
      contentHash: 'v1:synced',
      saveRecovery: null,
    })
    const restarted = new SyncChatApplier(h.options)
    await restarted.repairJournal()
    await restarted.repairJournal()
    expect(h.repository.records.get(replaced.id)?.name).toBe('Renamed')
    expect(h.repository.records.has(deleted.id)).toBe(false)
    expect(h.repository.records.has('new')).toBe(true)
    expect(await h.store.listJournal()).toEqual([])
  })

  it('does nothing with an empty journal', async () => {
    const h = setup()
    await createChat(h)
    const initialize = vi.spyOn(h.sessions, 'initialize')
    const events = vi.fn()
    h.sessionEvents.subscribe(events)
    await h.applier.repairJournal()
    expect(initialize).not.toHaveBeenCalled()
    expect(events).not.toHaveBeenCalled()
  })
})

function observe(h: Harness, options: object) {
  const observer = new QueryObserver(h.queryClient, options as never)
  disposals.push(observer.subscribe(() => {}))
  return observer
}
