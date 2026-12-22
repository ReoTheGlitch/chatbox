import type { CopilotDetail } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { fingerprintCharacter } from '../character-content'
import { characterForRestore, SyncCharacterDevice } from './character'
import { type CharacterDevice, character, characterDevice } from './character.test-support'
import type { SyncDeviceOptions } from './chat'
import { chat, Device, message, sha, syncOnce, wire } from './engine.test-support'
import { envelope, SYNC_PROTOCOL } from './protocol'

const hashOf = (copilot: CopilotDetail) => {
  const result = fingerprintCharacter(copilot, (key) => /^picture:sync:(.*)$/.exec(key)?.[1])
  if (!result.ok) throw new Error(result.reason)
  return result.fingerprint
}

async function pair(...ids: string[]) {
  const pc = characterDevice('pc')
  const phone = characterDevice('phone')
  for (const id of ids) pc.people.save(character(id, `start ${id}`))
  await syncOnce(phone.device, pc.device)
  return { pc, phone }
}

const sync = (phone: CharacterDevice, pc: CharacterDevice, log?: string[]) => syncOnce(phone.device, pc.device, log)
const setPrompt = (at: CharacterDevice, id: string, prompt: string) =>
  at.people.edit(id, (copilot) => {
    copilot.prompt = prompt
  })
const prompts = (at: CharacterDevice) => at.people.items.map((copilot) => copilot.prompt).sort()
const same = (a: CharacterDevice, b: CharacterDevice) => expect(a.people.view()).toEqual(b.people.view())

describe('character sync', () => {
  it('sends characters both ways, with chats, and then changes nothing', async () => {
    const pc = characterDevice('pc')
    const phone = characterDevice('phone')
    pc.people.save(character('a', 'from the pc', { createdAt: 5 }))
    phone.people.save(character('b', 'from the phone'))
    await pc.device.save(chat('c', [message('c1', 'hello')]))

    const first = await sync(phone, pc)
    expect(first).toMatchObject({
      status: 'complete',
      received: ['c'],
      sent: [],
      characters: { received: ['a'], sent: ['b'], skipped: [] },
    })
    same(phone, pc)
    expect(phone.people.get('a')?.createdAt).toBe(5)

    const log: string[] = []
    pc.people.writes = phone.people.writes = 0
    const second = await sync(phone, pc, log)
    expect(second.characters).toMatchObject({ received: [], sent: [], skipped: [] })
    expect([pc.people.writes, phone.people.writes]).toEqual([0, 0])
    expect(log).toHaveLength(4)
  })

  it('keeps both versions of a clash under the same name, without stars', async () => {
    const { pc, phone } = await pair('a')
    pc.people.edit('a', (copilot) => Object.assign(copilot, { starred: true, usedCount: 3, localNote: 'pc only' }))
    phone.people.edit('a', (copilot) => Object.assign(copilot, { starred: false, usedCount: 9 }))
    setPrompt(pc, 'a', 'pc line')
    setPrompt(phone, 'a', 'phone line')
    const log: string[] = []
    const { characters } = await sync(phone, pc, log)
    expect(characters.copies).toHaveLength(1)
    const copy = characters.copies[0]
    expect(copy.startsWith('a~')).toBe(true)
    same(phone, pc)
    for (const at of [pc, phone]) {
      expect(at.people.get(copy)).toMatchObject({ name: 'character a', prompt: 'phone line' })
      expect(at.people.get(copy)?.starred).toBeUndefined()
      expect(at.people.get('a')?.prompt).toBe('pc line')
    }
    expect(pc.people.get('a')).toMatchObject({ starred: true, usedCount: 3, localNote: 'pc only' })
    expect(phone.people.get('a')).toMatchObject({ starred: false, usedCount: 9 })
    expect(phone.people.get('a')).not.toHaveProperty('localNote')
    expect(phone.people.recovery.map((entry) => entry.copilot.prompt)).toContain('phone line')
    expect(log.join()).not.toMatch(/starred|usedCount|updatedAt|localNote/)
  })

  it('removes the fields the other side removed, and does not count a star or an empty field as a change', async () => {
    const { pc, phone } = await pair('a')
    pc.people.edit('a', (copilot) => Object.assign(copilot, { description: 'words', tags: ['x'], sourceId: 's' }))
    await sync(phone, pc)
    pc.people.edit('a', (copilot) => {
      delete copilot.description
      delete copilot.tags
    })
    phone.people.edit('a', (copilot) => Object.assign(copilot, { starred: true, usedCount: 2 }))
    expect((await sync(phone, pc)).characters).toMatchObject({ received: ['a'], sent: [], copies: [] })
    expect(phone.people.get('a')).not.toHaveProperty('description')
    expect(phone.people.get('a')).not.toHaveProperty('tags')
    expect(phone.people.get('a')).toMatchObject({ starred: true, usedCount: 2, sourceId: 's' })

    phone.people.edit('a', (copilot) => Object.assign(copilot, { description: '', tags: [], screenshots: [] }))
    expect((await sync(phone, pc)).characters).toMatchObject({ received: [], sent: [], copies: [] })
  })

  it('carries pictures both ways under its own keys', async () => {
    const { pc, phone } = await pair()
    const full = (at: CharacterDevice, id: string) => {
      at.device.blobs.put(`picture:copilot-icon:${id}`, `icon of ${id}`)
      at.device.blobs.put(`picture:copilot-bg:${id}`, `background of ${id}`)
      at.people.save(
        character(id, 'p', {
          avatar: { type: 'storage-key', storageKey: `picture:copilot-icon:${id}` },
          backgroundImage: { type: 'storage-key', storageKey: `picture:copilot-bg:${id}` },
          screenshots: [{ type: 'url', url: 'https://example.invalid/a.png' }],
        })
      )
    }
    full(pc, 'a')
    full(phone, 'b')
    const result = await sync(phone, pc)
    expect(result.characters).toMatchObject({ received: ['a'], sent: ['b'], skipped: [] })
    same(phone, pc)
    for (const [at, id] of [
      [phone, 'a'],
      [pc, 'b'],
    ] as const) {
      const { avatar } = at.people.get(id) as CopilotDetail
      expect(avatar).toEqual({ type: 'storage-key', storageKey: `picture:sync:${sha(`icon of ${id}`)}` })
      expect(at.people.broken).toEqual([])
    }

    // The same key with another picture: the object the store hands out has not changed.
    pc.device.blobs.put('picture:copilot-icon:b', 'x')
    pc.device.blobs.put('picture:copilot-icon:a', 'a new face')
    expect((await sync(phone, pc)).characters).toMatchObject({ received: ['a'], sent: [] })
    same(phone, pc)
  })

  it('does not share a picture key of another character, which may be written again', async () => {
    const { pc, phone } = await pair()
    phone.device.blobs.put('picture:copilot-icon:mine', 'shared face')
    phone.people.save(
      character('mine', 'p', { avatar: { type: 'storage-key', storageKey: 'picture:copilot-icon:mine' } })
    )
    pc.device.blobs.put('picture:k', 'shared face')
    pc.people.save(character('theirs', 'p', { avatar: { type: 'storage-key', storageKey: 'picture:k' } }))
    await sync(phone, pc)
    const { avatar } = phone.people.get('theirs') as CopilotDetail
    expect(avatar).toMatchObject({ storageKey: `picture:sync:${sha('shared face')}` })
    phone.device.blobs.put('picture:copilot-icon:mine', 'changed face')
    expect((await sync(phone, pc)).characters).toMatchObject({ sent: ['mine'], copies: [] })
    expect(phone.people.view().theirs).toBe(pc.people.view().theirs)
  })

  it('skips a character with a local or unreadable picture or a damaged profile, and leaves both sides', async () => {
    const { pc, phone } = await pair('local', 'lost', 'damaged', 'outline', 'corrupt', 'busy', 'fine')
    const picture = (storageKey: string) => ({ type: 'storage-key' as const, storageKey })
    pc.people.edit('local', (copilot) => {
      copilot.avatar = picture('local:/invented')
    })
    pc.people.edit('lost', (copilot) => {
      copilot.avatar = picture('picture:never-written')
    })
    pc.people.edit('damaged', (copilot) => Object.assign(copilot, { character: { greetings: 'none' } }))
    pc.people.edit('outline', (copilot) => Object.assign(copilot, { tags: 'none' }))
    pc.people.records.set('corrupt', { format: 99 })
    pc.people.editing.add('busy')
    for (const id of ['damaged', 'outline', 'busy', 'fine']) setPrompt(phone, id, `new ${id}`)
    const before = phone.people.view()

    const { status, characters } = await sync(phone, pc)
    expect(status).toBe('complete')
    expect(Object.fromEntries(characters.skipped.map((skip) => [skip.chatId, skip.reason]))).toEqual({
      local: 'local-path',
      lost: 'unresolved-attachments',
      damaged: 'damaged',
      outline: 'damaged',
      corrupt: 'corrupt',
      busy: 'busy:editing',
    })
    expect(characters).toMatchObject({ sent: ['fine'], received: [], deletedHere: [], deletedThere: [] })
    expect(phone.people.view()).toEqual(before)

    // Deleting on the other side does not delete what cannot be read.
    for (const id of ['damaged', 'outline']) phone.people.remove(id)
    expect((await sync(phone, pc)).characters.deletedThere).toEqual([])
    expect(pc.people.get('damaged')).toBeDefined()
    expect(pc.people.get('outline')).toBeDefined()
  })

  it('takes a missing character back, never deleting it', async () => {
    const { pc, phone } = await pair('a', 'b')
    pc.people.lose('a')
    phone.people.lose('b')
    const { characters } = await sync(phone, pc)
    expect(characters).toMatchObject({
      received: ['b'],
      sent: ['a'],
      deletedHere: [],
      deletedThere: [],
      copies: [],
      skipped: [],
    })
    expect(prompts(pc)).toEqual(['start a', 'start b'])
    same(phone, pc)
  })

  it('lets a deletion travel and an edit beat it, also through a device that never had the character', async () => {
    const { pc, phone } = await pair('a', 'b')
    const other = characterDevice('other')
    await sync(other, pc)
    phone.people.remove('a')
    phone.people.remove('b')
    setPrompt(pc, 'b', 'still writing')
    pc.people.lose('a')
    const { characters } = await sync(phone, pc)
    // The PC had lost `a`, so nothing is deleted there, but it learns of the deletion.
    expect(characters).toMatchObject({ received: ['b'], deletedThere: [], copies: [] })
    expect((await sync(other, pc)).characters.deletedHere).toEqual(['a'])
    for (const at of [pc, phone, other]) expect(prompts(at)).toEqual(['still writing'])
    for (const at of [phone, other]) {
      expect((await sync(at, pc)).characters).toMatchObject({ received: [], sent: [], skipped: [] })
    }
  })

  it('announces nothing for a character deleted before it was ever synced', async () => {
    const { pc, phone } = await pair()
    phone.people.save(character('a', 'short lived'))
    phone.people.remove('a')
    const log: string[] = []
    await sync(phone, pc, log)
    expect(log.join()).not.toContain('"a"')
    expect(pc.people.records.size).toBe(0)
  })

  it('does not let an imported old backup replace newer writing', async () => {
    const { pc, phone } = await pair('a')
    const old = [...phone.people.items]
    setPrompt(pc, 'a', 'newer')
    await sync(phone, pc)
    phone.people.importBackup(old)
    await sync(phone, pc)
    await sync(phone, pc)
    expect(prompts(pc)).toEqual(['newer', 'start a'])
    same(phone, pc)
  })

  it('counts deletions of each kind apart and takes their confirmations apart', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f']
    const { pc, phone } = await pair(...ids)
    for (const id of ids) await pc.device.save(chat(id, [message(`${id}1`, id)]))
    await sync(phone, pc)
    for (const id of ids.slice(0, 3)) await pc.device.remove(id)
    for (const id of ids.slice(0, 4)) pc.people.remove(id)

    const held = await sync(phone, pc)
    expect(held.needsConfirmation).toBeNull()
    expect(held.deletedHere.sort()).toEqual(['a', 'b', 'c'])
    expect(held.characters.needsConfirmation?.here.sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(held.characters.deletedHere).toEqual([])

    const run = (options: object) => phone.device.engine().client.sync(wire(pc.device), options)
    expect((await run({ confirmedDeletions: ids })).characters.deletedHere).toEqual([])
    const done = await run({ confirmedCharacterDeletions: ids })
    expect(done.characters.deletedHere.sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(done.characters.needsConfirmation).toBeNull()
    same(phone, pc)
  })

  it.each(['pc', 'phone'] as const)('keeps the chat result when the list of the %s cannot be read', async (broken) => {
    const { pc, phone } = await pair('a')
    await pc.device.save(chat('c', [message('c1', 'hello')]))
    ;(broken === 'pc' ? pc : phone).people.unreadable = true
    const result = await sync(phone, pc)
    expect(result).toMatchObject({
      status: 'interrupted',
      error: broken === 'pc' ? 'host' : 'local',
      received: ['c'],
      characters: { received: [], sent: [], deletedHere: [], deletedThere: [] },
    })
  })

  it('syncs chats as before when one side has no characters', async () => {
    const plain = new Device('pc')
    const phone = characterDevice('phone')
    phone.people.save(character('a', 'stays'))
    await plain.save(chat('c', [message('c1', 'hello')]))
    const result = await syncOnce(phone.device, plain)
    expect(result).toMatchObject({ status: 'complete', received: ['c'], characters: { sent: [], skipped: [] } })

    const pc = characterDevice('pc')
    pc.people.save(character('b', 'stays too'))
    expect(await syncOnce(new Device('old'), pc.device)).toMatchObject({
      status: 'complete',
      characters: { skipped: [] },
    })
  })

  it.each(['pc', 'phone'] as const)('loses nothing when the %s dies between any two writes', async (victim) => {
    for (let at = 1, died = true; died; at++) {
      const { pc, phone } = await pair('a', 'b')
      setPrompt(phone, 'a', 'phone line')
      setPrompt(pc, 'a', 'pc line')
      phone.people.remove('b')
      const target = victim === 'pc' ? pc : phone
      target.device.fuse = at
      await sync(phone, pc)
      died = target.device.dead
      target.device.revive()
      await sync(phone, pc)
      await sync(phone, pc)
      same(phone, pc)
      expect(
        prompts(pc).filter((prompt) => prompt !== 'start b'),
        `write ${at}`
      ).toEqual(['pc line', 'phone line'])
      expect(at).toBeLessThan(30)
    }
  })

  it('deletes nothing on the PC for a request that does not allow it', async () => {
    const { pc, phone } = await pair('a')
    phone.people.remove('a')
    const send = wire(pc.device)
    const { characters } = await phone.device.engine().client.sync((request) => {
      const { type, kind } = request as { type: string; kind?: string }
      return send(type === 'chat' && kind === 'character' ? { ...(request as object), allowDelete: false } : request)
    })
    expect(characters).toMatchObject({ deletedThere: [], skipped: [{ reason: 'delete-unconfirmed', side: 'pc' }] })
    expect(prompts(pc)).toEqual(['start a'])
  })

  // List and record are two writes. A phone that dies between them looks as if its user had changed the version
  // it took, which must not move the copy of the version it gave up.
  it('keeps the copy when the phone dies between list and record and the PC goes on', async () => {
    for (let at = 1, died = true; died; at++) {
      const { pc, phone } = await pair('a')
      setPrompt(phone, 'a', 'phone line')
      setPrompt(pc, 'a', 'pc line')
      phone.device.fuse = at
      await sync(phone, pc)
      died = phone.device.dead
      phone.device.revive()
      setPrompt(pc, 'a', 'pc again')
      await sync(phone, pc)
      await sync(phone, pc)
      same(phone, pc)
      expect(prompts(pc), `write ${at}`).toEqual(expect.arrayContaining(['pc again', 'phone line']))
      expect(at).toBeLessThan(30)
    }
  })

  it('restores a saved version as an independent new character', async () => {
    const { pc, phone } = await pair('a')
    pc.people.edit('a', (copilot) => Object.assign(copilot, { starred: true, usedCount: 4 }))
    setPrompt(phone, 'a', 'newer')
    await sync(phone, pc)
    const [saved] = pc.people.recovery
    const restored = characterForRestore(saved, () => 'new-id', 77)
    expect(restored).toEqual({ id: 'new-id', name: 'character a', prompt: 'start a', createdAt: 77, updatedAt: 77 })
  })
})

describe('hostile characters', () => {
  const record = (hash: string | null) => ({ format: 1, heads: ['evil'], history: [], hash, merged: [] })

  // Applying checks the hash again, so only this shows that content is refused before anything is planned.
  it('checks the hash of content as it arrives', () => {
    const device = new SyncCharacterDevice(characterDevice('pc').people, {} as SyncDeviceOptions)
    const good = character('x', 'hello')
    expect(device.checkIncoming(good, 'x', hashOf(good))).toBe(good)
    expect(() => device.checkIncoming({ ...good, prompt: 'changed' }, 'x', hashOf(good))).toThrow('hash-mismatch')
  })

  it('refuses a bad character and writes nothing', async () => {
    const pc = characterDevice('pc', { limits: { chars: 1_000 } })
    const good = character('x', 'hello')
    const hash = hashOf(good)
    const picture = (storageKey: string) => ({ ...good, avatar: { type: 'storage-key', storageKey } })
    const travelling = `picture:sync:${sha('face')}`
    const cases: [unknown, string, string][] = [
      [good, `c1:${'0'.repeat(64)}`, 'hash-mismatch'],
      [{ ...good, id: 'y' }, hash, 'id-mismatch'],
      [{ ...good, starred: true }, hash, 'invalid-content'],
      [{ ...good, usedCount: 1 }, hash, 'invalid-content'],
      [{ ...good, updatedAt: 1 }, hash, 'invalid-content'],
      [{ ...good, extra: 1 }, hash, 'invalid-content'],
      [{ ...good, prompt: 5 }, hash, 'invalid-content'],
      [{ ...good, character: { greetings: [1] } }, hash, 'invalid-content'],
      [{ ...good, prompt: 'y'.repeat(2_000) }, hash, 'invalid-content'],
      [{ ...good, avatar: { type: 'url', url: 'u', storageKey: 'k' } }, hash, 'invalid-content'],
      [picture('local:/etc/invented'), hash, 'local-path'],
      [picture('picture:copilot-icon:x'), hash, 'invalid-content'],
      [picture(`file:sync:${sha('face')}`), hash, 'invalid-content'],
      // Right in every way, but the picture never came.
      [picture(travelling), hashOf(picture(travelling) as CopilotDetail), 'attachments'],
      [JSON.parse(`{"id":"x","name":"n","prompt":"p","__proto__":{}}`), hash, 'invalid-content'],
      [null, hash, 'invalid-content'],
    ]
    for (const [content, claimed, reason] of cases) {
      const request = envelope({
        type: 'chat',
        kind: 'character',
        chatId: 'x',
        allowDelete: true,
        mine: { chatId: 'x', record: record(claimed), content },
      })
      const answer = await pc.device.engine().host.handle(request)
      expect(answer, JSON.stringify(content)?.slice(0, 80)).toMatchObject({ chats: [], skipped: [{ reason }] })
    }
    expect(pc.people.items).toEqual([])
    expect(pc.people.records.size).toBe(0)
  })

  it('applies nothing from a bad answer, and refuses the other kind', async () => {
    const good = character('x', 'hello')
    const head = { chatId: 'x', heads: ['evil'], hash: hashOf(good) }
    const heads = (kind: string, chats: unknown[] = []) => envelope({ type: 'heads', kind, chats, skipped: [] })
    const answer = (kind: string, chats: unknown[]) =>
      envelope({ type: 'chat', kind, chatId: 'x', chats, changed: [], deleted: [], copies: [], skipped: [] })
    const run = async (...replies: unknown[]) => {
      const phone = characterDevice('phone')
      let calls = 0
      const result = await phone.device.engine().client.sync(async () => replies[calls++])
      expect(phone.people.items).toEqual([])
      return result
    }
    const content = { chatId: 'x', record: record(head.hash), content: good }
    for (const replies of [
      [heads('chat'), heads('chat', [head])],
      [heads('chat'), heads('character', [head]), answer('chat', [content])],
      [heads('character', [head])],
    ]) {
      expect(await run(...replies)).toMatchObject({ status: 'interrupted', error: 'invalid-response' })
    }
    const forged = { ...content, content: { ...good, prompt: 'changed' } }
    const result = await run(heads('chat'), heads('character', [head]), answer('character', [forged]))
    expect(result.characters.skipped).toMatchObject([{ reason: 'hash-mismatch' }])
  })

  it('refuses the protocol before characters', async () => {
    const pc = characterDevice('pc')
    expect(SYNC_PROTOCOL).toBe(5)
    for (const request of [{ type: 'heads' }, { type: 'heads', kind: 'character' }]) {
      expect(await pc.device.engine().host.handle({ ...envelope(request), protocol: 3 })).toMatchObject({
        code: 'incompatible',
      })
    }
    for (const request of [{ type: 'heads' }, { type: 'heads', kind: 'story' }]) {
      expect(await pc.device.engine().host.handle(envelope(request))).toMatchObject({ code: 'invalid-request' })
    }
  })
})
