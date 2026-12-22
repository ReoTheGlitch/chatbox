import { describe, expect, it } from 'vitest'
import type { Session } from '../../types/session'
import { fingerprintSessionContent } from '../content-fingerprint'
import { chat, Device, message, noBlobs, syncOnce, wire } from './engine.test-support'
import { envelope } from './protocol'

const texts = async (device: Device, chatId: string) =>
  (await device.get(chatId))?.messages.map((m) => (m.contentParts[0] as { text: string }).text)

const allText = async (device: Device) => JSON.stringify(await device.all())

async function pair(...ids: string[]) {
  const pc = new Device('pc')
  const phone = new Device('phone')
  for (const id of ids) await pc.save(chat(id, [message(`${id}-1`, `start ${id}`)]))
  await syncOnce(phone, pc)
  return { pc, phone }
}

const append = (device: Device, chatId: string, text: string) =>
  device.edit(chatId, (session) => session.messages.push(message(`m-${text}`, text)))

const fingerprintOf = (session: Session) => {
  const result = fingerprintSessionContent(session, noBlobs)
  if (!result.ok) throw new Error(result.reason)
  return result.fingerprint
}

describe('sync engine', () => {
  it('sends chats both ways and then reads no content', async () => {
    const pc = new Device('pc')
    const phone = new Device('phone')
    await pc.save(chat('a', [message('a1', 'from the pc')]))
    await phone.save(chat('b', [message('b1', 'from the phone')]))

    const first = await syncOnce(phone, pc)
    expect(first).toMatchObject({ status: 'complete', received: ['a'], sent: ['b'], skipped: [] })
    expect(await phone.view()).toEqual(await pc.view())

    pc.contentReads = 0
    phone.contentReads = 0
    const log: string[] = []
    const second = await syncOnce(phone, pc, log)
    expect(second).toMatchObject({ status: 'complete', received: [], sent: [], skipped: [] })
    expect([pc.contentReads, phone.contentReads]).toEqual([0, 0])
    expect(log).toHaveLength(2)
  })

  it('syncs the story of a chat both ways and keeps both lorebooks of a clash', async () => {
    const story = (lore: string): Session['settings'] => ({
      story: {
        characterName: 'Vessa',
        lorebook: { entries: [{ id: 'e', keys: ['lantern'], content: lore, enabled: true, order: 0 }] },
      },
    })
    const lore = async (device: Device, chatId: string) =>
      (await device.get(chatId))?.settings?.story?.lorebook?.entries[0].content
    const setLore = (device: Device, chatId: string, text: string) =>
      device.edit(chatId, (session) => {
        session.settings = story(text)
      })
    const pc = new Device('pc')
    const phone = new Device('phone')
    await pc.save(chat('a', [message('a1', 'hello')], { settings: story('blue') }))
    await phone.save(chat('b', [message('b1', 'hi')], { settings: story('red') }))
    await syncOnce(phone, pc)
    expect([await lore(phone, 'a'), await lore(pc, 'b')]).toEqual(['blue', 'red'])

    await setLore(phone, 'a', 'green')
    expect(await syncOnce(phone, pc)).toMatchObject({ sent: ['a'], copies: [] })
    expect(await lore(pc, 'a')).toBe('green')

    await setLore(pc, 'a', 'gold')
    await setLore(phone, 'a', 'grey')
    const { copies } = await syncOnce(phone, pc)
    expect(copies).toHaveLength(1)
    for (const device of [pc, phone]) {
      expect([await lore(device, 'a'), await lore(device, copies[0])].sort()).toEqual(['gold', 'grey'])
    }
  })

  it('keeps both versions of a clash, with every kind of content', async () => {
    const { pc, phone } = await pair('a')
    await phone.edit('a', (session) => {
      session.threads = [{ id: 't1', name: 'older', createdAt: 1, messages: [message('o1', 'archived words')] }]
      session.messages.push(message('p2', 'phone question'), message('p3', 'phone answer', 'assistant'))
      session.messageForksHash = {
        p2: {
          position: 1,
          createdAt: 1,
          lists: [
            { id: 'l1', messages: [message('p4', 'other branch', 'assistant')] },
            { id: 'l2', messages: [] },
          ],
        },
      }
    })
    await append(pc, 'a', 'pc words')

    const result = await syncOnce(phone, pc)
    expect(result.status).toBe('complete')
    expect(result.copies).toHaveLength(1)
    expect(result.skipped).toEqual([])
    const copy = result.copies[0]
    expect(await texts(pc, 'a')).toEqual(['start a', 'pc words'])
    expect(await phone.view()).toEqual(await pc.view())
    const kept = JSON.stringify(await phone.get(copy))
    for (const words of ['phone question', 'phone answer', 'other branch', 'archived words']) {
      expect(kept).toContain(words)
    }
    // The phone's own version went to its recovery list before it was replaced.
    expect((await phone.sync.listRecovery()).map((entry) => entry.sessionId)).toContain('a')
  })

  it('deletes an untouched chat on both and keeps an edited one', async () => {
    const { pc, phone } = await pair('a', 'b')
    await phone.remove('a')
    await phone.remove('b')
    await append(pc, 'b', 'still writing')
    const result = await syncOnce(phone, pc)
    expect(result).toMatchObject({ deletedThere: ['a'], received: ['b'], copies: [], skipped: [] })
    expect(Object.keys(await pc.view())).toEqual(['b'])
    expect(await phone.view()).toEqual(await pc.view())
  })

  it('never carries permissions, local paths or prompt snapshots', async () => {
    const pc = new Device('pc')
    const phone = new Device('phone')
    const secret = (side: string): Session['settings'] => ({
      temperature: 1,
      agentFullAccess: true,
      commandApprovalMode: 'full_access',
      workingDirectories: [`/perm-${side}/dir`],
    })
    await pc.save(chat('a', [message('a1', 'hello')], { settings: secret('pc'), folderId: 'perm-folder' }))
    const log: string[] = []
    await syncOnce(phone, pc, log)
    expect((await phone.get('a'))?.settings).toEqual({ temperature: 1 })

    await phone.edit('a', (session) => {
      session.settings = secret('phone')
      session.messages.push(message('a2', 'more'))
    })
    await syncOnce(phone, pc, log)
    expect(await texts(pc, 'a')).toEqual(['hello', 'more'])
    // Each side still has its own, and neither was sent.
    expect((await pc.get('a'))?.settings?.workingDirectories).toEqual(['/perm-pc/dir'])
    expect((await pc.get('a'))?.folderId).toBe('perm-folder')
    expect((await phone.get('a'))?.settings?.workingDirectories).toEqual(['/perm-phone/dir'])
    expect(log.join()).not.toMatch(/perm-|agentFullAccess|commandApprovalMode|workingDirectories/)
  })

  it('does not treat untouched starter chats as a clash', async () => {
    const starters = [chat('starter', [message('s1', 'welcome')])]
    const make = async (name: string) => {
      const device = new Device(name, { starters })
      await device.save(structuredClone(starters[0]))
      return device
    }
    // Both untouched: nothing moves, and the second sync reads nothing.
    let pc = await make('pc')
    let phone = await make('phone')
    let result = await syncOnce(phone, pc)
    expect(result).toMatchObject({ received: [], sent: [], copies: [], skipped: [] })
    pc.contentReads = phone.contentReads = 0
    await syncOnce(phone, pc)
    expect([pc.contentReads, phone.contentReads]).toEqual([0, 0])

    // One side touched: it replaces the other's, without a copy.
    for (const touched of ['pc', 'phone'] as const) {
      pc = await make('pc')
      phone = await make('phone')
      // Before the first sync, so the two have no version in common. The other one was only opened.
      await append(touched === 'pc' ? pc : phone, 'starter', `typed on ${touched}`)
      await (touched === 'pc' ? phone : pc).edit('starter', (session) => {
        session.settings = { ...session.settings, provider: 'invented', modelId: 'invented' }
      })
      result = await syncOnce(phone, pc)
      expect(result).toMatchObject({ copies: [], skipped: [] })
      expect(await phone.view()).toEqual(await pc.view())
      expect(await texts(pc, 'starter')).toEqual(['welcome', `typed on ${touched}`])
    }

    // Both touched: an ordinary clash.
    pc = await make('pc')
    phone = await make('phone')
    await append(pc, 'starter', 'one')
    await append(phone, 'starter', 'two')
    result = await syncOnce(phone, pc)
    expect(result.copies).toHaveLength(1)
    expect(await phone.view()).toEqual(await pc.view())
  })

  it('skips only the chat that is busy, missing, corrupt or has attachments', async () => {
    const { pc, phone } = await pair('busy', 'lost', 'bad', 'file', 'fine')
    for (const id of ['busy', 'lost', 'bad', 'fine']) await append(phone, id, `new ${id}`)
    await pc.edit('file', (session) => {
      session.messages.push({ ...message('f2', 'see file'), files: [{ id: 'k', name: 'n', fileType: 't' }] })
      Object.assign(session.messages[1].files?.[0] ?? {}, { storageKey: 'file:invented' })
    })
    pc.busy.set('busy', 'generating')
    await pc.loseRows('lost')
    Object.assign(pc.sync.data.records.get('bad') ?? {}, { value: { format: 99 } })

    const result = await syncOnce(phone, pc)
    expect(result.status).toBe('complete')
    expect(result.sent).toEqual(['fine'])
    expect(Object.fromEntries(result.skipped.map((skip) => [skip.chatId, skip.reason]))).toEqual({
      busy: 'busy:generating',
      lost: 'missing',
      bad: 'corrupt',
      file: 'unresolved-attachments',
    })
    expect(Object.keys(result).sort()).not.toContain('content')
    expect(JSON.stringify(result)).not.toContain('new busy')
    expect(await texts(phone, 'lost')).toContain('new lost')
  })

  it('holds back a chat with attachments it could send', async () => {
    const pc = new Device('pc', { blobs: undefined })
    const phone = new Device('phone')
    const file = { id: 'k', name: 'n', fileType: 't' }
    await pc.save(chat('a', [{ ...message('a1', 'x'), files: [{ ...file, storageKey: 'file:invented' }] }]))
    await pc.save(chat('b', [{ ...message('b1', 'x'), files: [{ ...file, storageKey: 'local:/invented' }] }]))
    const result = await syncOnce(phone, pc)
    expect(await phone.view()).toEqual({})
    expect(Object.fromEntries(result.skipped.map((skip) => [skip.chatId, skip.reason]))).toEqual({
      a: 'unresolved-attachments',
      b: 'local-path',
    })
  })

  it('applies no deletions when there are too many, until they are confirmed', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f']
    const { pc, phone } = await pair(...ids)
    for (const id of ids.slice(0, 4)) await pc.remove(id)
    await append(phone, 'f', 'unrelated')

    const held = await syncOnce(phone, pc)
    expect(held.needsConfirmation).toEqual({ here: ['a', 'b', 'c', 'd'], there: [] })
    expect(held.deletedHere).toEqual([])
    expect(held.sent).toEqual(['f'])
    expect(Object.keys(await phone.view())).toHaveLength(6)

    const confirmed = await phone.engine().client.sync(wire(pc), { confirmedDeletions: ids.slice(0, 4) })
    expect(confirmed.deletedHere.sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(confirmed.needsConfirmation).toBeNull()
    expect(await phone.view()).toEqual(await pc.view())

    // The other direction.
    for (const id of ['e', 'f']) await phone.remove(id)
    const strict = new Device('strict', { deletionLimits: { max: 1 } })
    await strict.restore(await phone.image())
    expect((await syncOnce(strict, pc)).needsConfirmation).toEqual({ here: [], there: ['e', 'f'] })
    expect(Object.keys(await pc.view())).toEqual(['e', 'f'])
  })

  it('does not count a deletion that an edit beats', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e']
    const { pc, phone } = await pair(...ids)
    for (const id of ids) {
      await pc.remove(id)
      await append(phone, id, `kept ${id}`)
    }
    const result = await syncOnce(phone, pc)
    expect(result.needsConfirmation).toBeNull()
    expect(result.sent.sort()).toEqual(ids)
  })

  it('does not let an imported old backup replace newer writing', async () => {
    const { pc, phone } = await pair('a')
    const old = (await phone.get('a')) as Session
    await append(pc, 'a', 'newer')
    await syncOnce(phone, pc)
    await phone.importBackup(old)
    await syncOnce(phone, pc)
    await syncOnce(phone, pc)
    expect(await allText(pc)).toContain('newer')
    expect(await phone.view()).toEqual(await pc.view())
  })

  // A clash writes several times on both sides: die at each write in turn.
  it.each(['pc', 'phone'] as const)('loses nothing when the %s dies between any two writes', async (victim) => {
    for (let at = 1, died = true; died; at++) {
      const { pc, phone } = await pair('a', 'b')
      await append(phone, 'a', 'phone line')
      await append(pc, 'a', 'pc line')
      await phone.remove('b')
      const target = victim === 'pc' ? pc : phone
      target.fuse = at
      await syncOnce(phone, pc)
      died = target.dead
      target.revive()
      await syncOnce(phone, pc)
      await syncOnce(phone, pc)
      expect(await phone.view(), `write ${at}`).toEqual(await pc.view())
      expect(Object.keys(await pc.view()), `write ${at}`).toHaveLength(2)
      expect(await allText(pc), `write ${at}`).toContain('phone line')
      expect(await allText(pc), `write ${at}`).toContain('pc line')
      expect(at).toBeLessThan(20)
    }
  })

  it('replans when a chat is saved between planning and writing', async () => {
    const { pc, phone } = await pair('a')
    await append(phone, 'a', 'phone line')
    let runs = 0
    pc.beforeRun = async (id) => {
      // The third lock of the PC on this chat is its first write of the merge.
      if (id === 'a' && ++runs === 3) await append(pc, 'a', 'typed meanwhile')
    }
    const result = await syncOnce(phone, pc)
    pc.beforeRun = null
    expect(result.skipped).toEqual([])
    expect(await allText(pc)).toContain('typed meanwhile')
    expect(await allText(pc)).toContain('phone line')
    await syncOnce(phone, pc)
    expect(await phone.view()).toEqual(await pc.view())
  })

  // Damage after the commit step listed the chat: only reading it can tell that its rows are gone.
  it.each(['phone', 'pc'] as const)('never deletes a chat whose rows the %s loses during a sync', async (victim) => {
    const { pc, phone } = await pair('a')
    const target = victim === 'pc' ? pc : phone
    // The damaged side is the one that changed, so it is read once to commit and again for the exchange.
    await append(target, 'a', 'newer')
    let runs = 0
    target.beforeRun = async () => {
      if (++runs === 2) await target.loseRows('a')
    }
    const result = await syncOnce(phone, pc)
    target.beforeRun = null
    expect(result.skipped).toEqual([{ chatId: 'a', side: victim, reason: 'missing' }])
    expect(result).toMatchObject({ deletedHere: [], deletedThere: [] })

    const next = await syncOnce(phone, pc)
    expect(next).toMatchObject({ deletedHere: [], deletedThere: [] })
    const intact = victim === 'pc' ? phone : pc
    expect(Object.keys(await intact.view())).toEqual(['a'])
    for (const device of [pc, phone]) {
      expect(device.sync.data.records.get('a')?.value).not.toMatchObject({ hash: null })
    }
  })

  it.each(['busy', 'a failing store'] as const)(
    'keeps the phone version while its conflict copy cannot be applied: %s',
    async (cause) => {
      const { pc, phone } = await pair('a')
      await append(phone, 'a', 'phone line')
      await append(pc, 'a', 'pc line')
      phone.beforeRun = (id) => {
        if (cause === 'busy') {
          if (id.includes('~')) phone.busy.set(id, 'editing')
          return
        }
        // Only writes of the copy fail.
        phone.revive()
        if (id.includes('~')) phone.fuse = 1
      }
      const reason = cause === 'busy' ? 'busy:editing' : 'failed'

      // First the copy comes with the answer for its chat, then it is pulled on its own.
      for (const attempt of [1, 2]) {
        const result = await syncOnce(phone, pc)
        expect(result.skipped, `sync ${attempt}`).toContainEqual({ chatId: 'a', side: 'phone', reason: 'copy-first' })
        expect(result.skipped.map((skip) => skip.reason)).toContain(reason)
        expect(await texts(phone, 'a'), `sync ${attempt}`).toEqual(['start a', 'phone line'])
      }

      phone.beforeRun = null
      phone.busy.clear()
      phone.revive()
      expect((await syncOnce(phone, pc)).skipped).toEqual([])
      expect(await texts(phone, 'a')).toEqual(['start a', 'pc line'])
      expect(await phone.view()).toEqual(await pc.view())
      expect(await allText(phone)).toContain('phone line')
    }
  )

  // Once the copy is edited on the PC, the answer for its chat no longer brings it: only the pull does.
  it('holds the chat while a copy edited on the PC cannot be pulled', async () => {
    const { pc, phone } = await pair('a')
    await append(phone, 'a', 'phone line')
    await append(pc, 'a', 'pc line')
    const send = wire(pc)
    await phone.engine().client.sync(async (request) => {
      const response = await send(request)
      if ((request as { type: string }).type === 'chat') throw new Error('response lost')
      return response
    })
    const copy = Object.keys(await pc.view()).find((id) => id !== 'a') as string
    await append(pc, copy, 'edited on the pc')

    phone.busy.set(copy, 'editing')
    const held = await syncOnce(phone, pc)
    expect(held.skipped).toContainEqual({ chatId: 'a', side: 'phone', reason: 'copy-first' })
    expect(await texts(phone, 'a')).toEqual(['start a', 'phone line'])

    phone.busy.clear()
    await syncOnce(phone, pc)
    expect(await phone.view()).toEqual(await pc.view())
  })

  // Ignoring a busy copy would make a second one for the same line.
  it('waits for a busy copy that the phone has continued', async () => {
    const { pc, phone } = await pair('a')
    await append(phone, 'a', 'phone line')
    await append(pc, 'a', 'pc line')
    const send = wire(pc)
    await phone.engine().client.sync(async (request) => {
      const response = await send(request)
      if ((request as { type: string }).type === 'chat') throw new Error('response lost')
      return response
    })
    const copy = Object.keys(await pc.view()).find((id) => id !== 'a') as string
    await append(phone, 'a', 'phone again')

    pc.busy.set(copy, 'generating')
    const held = await syncOnce(phone, pc)
    expect(held.skipped).toContainEqual({ chatId: 'a', side: 'pc', reason: 'busy:generating' })
    expect(held.copies).toEqual([])
    expect(Object.keys(await pc.view())).toEqual(['a', copy])

    pc.busy.clear()
    await syncOnce(phone, pc)
    expect(Object.keys(await pc.view())).toEqual(['a', copy])
    expect(await texts(pc, copy)).toEqual(['start a', 'phone line', 'phone again'])
    expect(await phone.view()).toEqual(await pc.view())
  })

  it('deletes nothing on the PC for a request that does not allow it', async () => {
    const { pc, phone } = await pair('a')
    await phone.remove('a')
    const send = wire(pc)
    const result = await phone
      .engine()
      .client.sync((request) =>
        send((request as { type: string }).type === 'chat' ? { ...(request as object), allowDelete: false } : request)
      )
    expect(result.deletedThere).toEqual([])
    expect(result.skipped).toEqual([{ chatId: 'a', side: 'pc', reason: 'delete-unconfirmed' }])
    expect(await texts(pc, 'a')).toEqual(['start a'])
  })

  it.each(['pc', 'phone'] as const)('says when there are more chats than the %s handles', async (limited) => {
    const options = { limits: { chats: 2 } }
    const pc = new Device('pc', limited === 'pc' ? options : {})
    const phone = new Device('phone', limited === 'phone' ? options : {})
    for (const id of ['a', 'b', 'c']) await pc.save(chat(id, [message(`${id}-1`, id)]))
    expect(await syncOnce(phone, pc)).toMatchObject({ status: 'interrupted', error: 'too-many-chats' })
    expect(await phone.view()).toEqual({})
  })

  it('answers a repeated request without making a second copy', async () => {
    const { pc, phone } = await pair('a')
    await append(phone, 'a', 'phone line')
    await append(pc, 'a', 'pc line')
    const send = wire(pc)
    await phone.engine().client.sync(async (request) => {
      await send(request)
      await send(request)
      return send(request)
    })
    expect(Object.keys(await pc.view())).toHaveLength(2)
    expect(await phone.view()).toEqual(await pc.view())
  })
})

describe('hostile messages', () => {
  const record = (hash: string | null) => ({ format: 1, heads: ['evil'], history: [], hash, merged: [] })

  function send(pc: Device, session: unknown, hash: string, chatId = 'x') {
    const request = envelope({
      type: 'chat',
      kind: 'chat',
      chatId,
      allowDelete: true,
      mine: { chatId, record: record(hash), content: session },
    })
    return pc.engine().host.handle(request)
  }

  it('refuses requests of the wrong shape or version', async () => {
    const pc = new Device('pc')
    const handle = (request: unknown) => pc.engine().host.handle(request)
    for (const request of [
      null,
      7,
      'x',
      [],
      {},
      envelope({ type: 'nope' }),
      envelope({ type: 'record', kind: 'chat' }),
    ]) {
      expect(await handle(request)).toMatchObject({ type: 'error', code: 'invalid-request' })
    }
    expect(await handle(envelope({ type: 'record', kind: 'chat', chatId: 'x'.repeat(10_000) }))).toMatchObject({
      type: 'error',
    })
    expect(await handle(envelope({ type: 'record', kind: 'chat', chatId: '__proto__' }))).toMatchObject({
      type: 'error',
    })
    expect(await handle({ ...envelope({ type: 'heads', kind: 'chat' }), protocol: 3 })).toMatchObject({
      code: 'incompatible',
    })
    expect(await handle({ ...envelope({ type: 'heads', kind: 'chat' }), fingerprint: 'v0' })).toMatchObject({
      code: 'incompatible',
    })
  })

  it('refuses a bad chat and writes nothing', async () => {
    const pc = new Device('pc')
    const good = chat('x', [message('x1', 'hello')])
    const hash = fingerprintOf(good)
    const withKey = chat('x', [
      { ...message('x1', 'hello'), files: [{ id: 'f', name: 'n', fileType: 't', storageKey: 'local:/etc/invented' }] },
    ])
    let deep: unknown = 'bottom'
    for (let i = 0; i < 5_000; i++) deep = [deep]
    const cases: [unknown, string, string][] = [
      [good, `v1:${'0'.repeat(64)}`, 'hash-mismatch'],
      [{ ...good, id: 'y' }, hash, 'id-mismatch'],
      [withKey, hash, 'local-path'],
      [{ ...good, assistantAvatarKey: 'local:/invented' }, hash, 'local-path'],
      [{ ...good, messages: 'none' }, hash, 'invalid-content'],
      [{ ...good, messages: [{ id: 5 }] }, hash, 'invalid-content'],
      [{ ...good, extra: deep }, hash, 'invalid-content'],
      [JSON.parse(`{"id":"x","name":"n","messages":[],"__proto__":{}}`), hash, 'invalid-content'],
    ]
    for (const [session, claimed, reason] of cases) {
      expect(await send(pc, session, claimed), reason).toMatchObject({ chats: [], skipped: [{ reason }] })
    }
    const small = new Device('small', { limits: { chars: 100 } })
    const big = chat('x', [message('x1', 'y'.repeat(200))])
    expect(await send(small, big, fingerprintOf(big))).toMatchObject({ skipped: [{ reason: 'invalid-content' }] })
    expect(await pc.view()).toEqual({})
    expect(await pc.sync.listChats()).toEqual([])
  })

  it('applies nothing from a bad answer', async () => {
    const good = chat('x', [message('x1', 'hello')])
    const head = { chatId: 'x', heads: ['evil'], hash: fingerprintOf(good) }
    const heads = envelope({ type: 'heads', kind: 'chat', chats: [head], skipped: [] })
    const answer = (chats: unknown[]) =>
      envelope({ type: 'chat', kind: 'chat', chatId: 'x', chats, changed: [], deleted: [], copies: [], skipped: [] })
    const run = async (first: unknown, second?: unknown) => {
      const phone = new Device('phone')
      let calls = 0
      const result = await phone.engine().client.sync(async () => (calls++ === 0 ? first : second))
      expect(await phone.view()).toEqual({})
      return result
    }
    for (const bad of [
      undefined,
      { type: 'heads', kind: 'chat' },
      envelope({ type: 'heads', kind: 'chat', chats: 'x', skipped: [] }),
    ]) {
      expect(await run(bad)).toMatchObject({ status: 'interrupted', error: 'invalid-response' })
    }
    // Another chat than the one asked for.
    const other = { chatId: 'y', record: record(head.hash), content: { ...good, id: 'y' } }
    expect(await run(heads, answer([other]))).toMatchObject({ error: 'invalid-response' })
    const forged = { chatId: 'x', record: record(head.hash), content: chat('x', [message('x1', 'changed')]) }
    expect(await run(heads, answer([forged]))).toMatchObject({ skipped: [{ reason: 'hash-mismatch' }] })
    const throwing = await new Device('phone').engine().client.sync(() => Promise.reject(new Error('offline')))
    expect(throwing).toMatchObject({ status: 'interrupted', error: 'transport' })
  })
})
