/** Pictures and files in a sync. All content and paths are invented. */
import { describe, expect, it } from 'vitest'
import type { Message, Session } from '../../types/session'
import { fingerprintSessionContent } from '../content-fingerprint'
import { syncBlobKey } from './blobs'
import type { SyncProgress, SyncSend } from './client'
import { blobKeys, outgoingContent } from './content'
import { chat, Device, message, sha, syncOnce, wire } from './engine.test-support'
import { envelope, MAX_PIECE_CHARS } from './protocol'

const SECRET = 'invented-folder'

const picture = (id: string, key: string): Message => ({
  id,
  role: 'user',
  contentParts: [
    { type: 'text', text: id },
    { type: 'image', storageKey: key },
  ],
})

/** A chat naming a file in every field that can. Returns what each file holds. */
function everywhere(device: Device, id = 'a') {
  const contents = new Map<string, string>()
  const blob = (key: string, value: string) => {
    device.blobs.put(key, value)
    contents.set(value, key)
    return key
  }
  const path = `file:/home/${SECRET}/report.pdf-10-1`
  const file = (n: string, key: string) => ({
    id: path,
    name: `report-${n}.pdf`,
    fileType: 'application/pdf',
    localPath: `/home/${SECRET}/report.pdf`,
    storageKey: blob(key, `text ${n} 中文内容 😀`),
    rawStorageKey: blob(`${key}_raw`, `raw ${n} abcd😀efgh`),
  })
  const link = (n: string) => ({
    id: blob(`file:link-${n}`, `page ${n}`),
    url: `https://example.invalid/${n}`,
    title: n,
    storageKey: `file:link-${n}`,
  })
  const first: Message = {
    id: `${id}-m1`,
    role: 'assistant',
    contentParts: [
      { type: 'image', storageKey: blob('picture:one', 'abcd😀 first picture') },
      {
        type: 'tool-call',
        state: 'result',
        toolCallId: 'c1',
        toolName: 'x',
        args: {},
        resultStorageKey: blob('tool-result:one', 'a long result'),
        resultImageStorageKey: blob('picture:result', ''),
      },
    ],
    files: [file('1', path)],
    compactedFiles: [file('2', 'file:two')],
    links: [link('1')],
    compactedLinks: [link('2')],
  }
  Object.assign(first, { pictures: [{ storageKey: blob('picture:legacy', 'legacy picture') }] })
  const session = chat(id, [first, picture(`${id}-m2`, blob('picture:fork-live', 'live branch'))], {
    assistantAvatarKey: blob('picture:assistant-avatar:x', 'an avatar'),
    backgroundImage: { type: 'storage-key', storageKey: blob('picture:background:x', 'a background') },
    threads: [{ id: 't1', name: 'old', createdAt: 1, messages: [picture(`${id}-t`, blob('picture:thread', 'thr'))] }],
    messageForksHash: {
      [`${id}-m1`]: {
        position: 0,
        createdAt: 1,
        lists: [
          { id: 'l1', messages: [] },
          { id: 'l2', messages: [picture(`${id}-f`, blob('picture:fork-other', 'other branch'))] },
        ],
      },
    },
  })
  return { session, contents }
}

const held = async (device: Device) =>
  (await Promise.all([...(await device.referenced())].map((key) => device.blobs.read(key)))).sort()

async function same(pc: Device, phone: Device) {
  const view = await pc.view()
  expect(await phone.view()).toEqual(view)
  expect(JSON.stringify(view)).not.toContain('unresolved')
  expect([...pc.broken, ...phone.broken]).toEqual([])
  expect(await held(phone)).toEqual(await held(pc))
}

const devices = (pieceChars = MAX_PIECE_CHARS) => [
  new Device('pc', { limits: { pieceChars } }),
  new Device('phone', { limits: { pieceChars } }),
]

const reasons = (result: Awaited<ReturnType<typeof syncOnce>>) =>
  result.skipped.map((skip) => `${skip.chatId} ${skip.side} ${skip.reason}`)

const types = (log: string[], type: string) => log.filter((entry) => entry.includes(`"type":"${type}"`)).length / 2

describe('sync of pictures and files', () => {
  // 5 splits the emoji of the first picture between two pieces.
  it.each([
    ['pc', 5],
    ['phone', 5],
    ['pc', MAX_PIECE_CHARS],
    ['phone', 1],
  ] as const)('carries every key position from the %s in pieces of %i', async (from, size) => {
    const [pc, phone] = devices(size)
    const sender = from === 'pc' ? pc : phone
    const receiver = from === 'pc' ? phone : pc
    const { session, contents } = everywhere(sender)
    await sender.save(session)

    const log: string[] = []
    const result = await syncOnce(phone, pc, log)
    expect(result).toMatchObject({ status: 'complete', skipped: [] })
    await same(pc, phone)
    expect(await held(receiver)).toEqual([...contents.keys()].sort())
    expect(log.join()).not.toContain(SECRET)
    const received = (await receiver.get('a')) as Session
    expect(JSON.stringify(received)).not.toContain(SECRET)
    expect(received.messages[0].files?.[0].id).toBe(received.messages[0].files?.[0].storageKey)
    expect(received.messages[0].links?.[0].id).toBe('https://example.invalid/1')

    pc.blobs.reads = phone.blobs.reads = 0
    const again: string[] = []
    expect(await syncOnce(phone, pc, again)).toMatchObject({ received: [], sent: [], skipped: [] })
    expect([pc.blobs.reads, phone.blobs.reads, again.length]).toEqual([0, 0, 2])
  })

  it('keeps apart equal keys with different content', async () => {
    const [pc, phone] = devices()
    pc.blobs.put('file:same', 'of the pc')
    phone.blobs.put('file:same', 'of the phone')
    const file = { id: 'file:same', name: 'n', fileType: 't', storageKey: 'file:same' }
    await pc.save(chat('a', [{ ...message('a1', 'x'), files: [file] }]))
    await phone.save(chat('b', [{ ...message('b1', 'x'), files: [file] }]))
    expect((await syncOnce(phone, pc)).skipped).toEqual([])
    await same(pc, phone)
    expect(pc.blobs.files.get('file:same')).toBe('of the pc')
    expect(phone.blobs.files.get('file:same')).toBe('of the phone')
  })

  it('keeps both pictures of a clash', async () => {
    const [pc, phone] = devices(3)
    await pc.save(chat('a', [message('a1', 'start')]))
    await syncOnce(phone, pc)
    pc.blobs.put('picture:new', 'drawn on the pc')
    await pc.edit('a', (session) => session.messages.push(picture('p', 'picture:new')))
    phone.blobs.put('picture:new', 'taken on the phone')
    await phone.edit('a', (session) => session.messages.push(picture('q', 'picture:new')))
    const result = await syncOnce(phone, pc)
    expect(result).toMatchObject({ skipped: [] })
    expect(result.copies).toHaveLength(1)
    await same(pc, phone)
    expect(await held(phone)).toEqual(['drawn on the pc', 'taken on the phone'])
  })

  it('uses its own key again, a picture of another chat, and copies what could be overwritten', async () => {
    const [pc, phone] = devices()
    const file = { id: 'k', name: 'n', fileType: 't', storageKey: `file:/${SECRET}/doc` }
    phone.blobs.put(file.storageKey, 'document')
    await phone.save(chat('a', [{ ...message('a1', 'x'), files: [file] }]))
    await syncOnce(phone, pc)
    await pc.edit('a', (session) => session.messages.push(message('a2', 'more')))
    expect((await syncOnce(phone, pc)).skipped).toEqual([])
    expect((await phone.get('a'))?.messages[0].files?.[0].storageKey).toBe(file.storageKey)

    phone.blobs.put('file:loose', 'loose')
    phone.blobs.put('picture:kept', 'kept')
    await phone.blobs.hashes(['file:loose', 'picture:kept'])
    pc.blobs.put('file:other', 'loose')
    pc.blobs.put('picture:other', 'kept')
    await pc.save(chat('b', [{ ...picture('b1', 'picture:other'), files: [{ ...file, storageKey: 'file:other' }] }]))
    const log: string[] = []
    expect((await syncOnce(phone, pc, log)).skipped).toEqual([])
    expect(types(log, 'blob-get')).toBe(0)
    expect(blobKeys((await phone.get('b')) as Session)?.sort()).toEqual([
      syncBlobKey('file', sha('loose')),
      'picture:kept',
    ])
  })

  it('sends nothing the PC already has', async () => {
    const [pc, phone] = devices()
    pc.blobs.put('picture:x', 'shared picture')
    phone.blobs.put('picture:y', 'shared picture')
    await pc.blobs.hashes(['picture:x'])
    await phone.save(chat('a', [picture('a1', 'picture:y')]))
    await phone.save(chat('b', [picture('b1', 'picture:y')]))
    const log: string[] = []
    await pc.save(chat('c', [picture('c1', 'picture:x')]))
    expect((await syncOnce(phone, pc, log)).skipped).toEqual([])
    expect([types(log, 'blob-put'), types(log, 'blob-get')]).toEqual([0, 0])
    await same(pc, phone)
  })

  it('skips a chat whose file was lost, unless the other device has it', async () => {
    const [pc, phone] = devices()
    await phone.save(chat('never', [picture('n1', 'picture:never')]))
    phone.blobs.put('picture:seen', 'seen once')
    phone.blobs.put('picture:both', 'on both')
    await phone.blobs.hashes(['picture:seen', 'picture:both'])
    phone.blobs.lose('picture:seen')
    phone.blobs.lose('picture:both')
    pc.blobs.put('picture:copy', 'on both')
    await pc.blobs.hashes(['picture:copy'])
    await phone.save(chat('seen', [picture('s1', 'picture:seen')]))
    await phone.save(chat('both', [picture('b1', 'picture:both')]))
    const log: string[] = []
    const result = await syncOnce(phone, pc, log)
    expect(reasons(result).sort()).toEqual(['never phone unresolved-attachments', 'seen phone unresolved-attachments'])
    expect(result.sent).toEqual(['both'])
    expect(types(log, 'blob-put')).toBe(0)
    expect(Object.keys(await pc.view())).toEqual(['both'])

    // The other way round: the phone lacks what the PC has lost.
    pc.blobs.put('picture:gone', 'gone from the pc')
    await pc.blobs.hashes(['picture:gone'])
    pc.blobs.lose('picture:gone')
    await pc.save(chat('gone', [picture('g1', 'picture:gone')]))
    expect(reasons(await syncOnce(phone, pc))).toContain('gone pc unresolved-attachments')
    expect(await phone.get('gone')).toBeNull()
  })

  it.each([false, true])('does not pass on a file changed in place; another copy: %s', async (spare) => {
    const [pc, phone] = devices(4)
    pc.blobs.put('picture:a', 'the right content')
    if (spare) pc.blobs.put('picture:spare', 'the right content')
    await pc.blobs.hashes(['picture:a', 'picture:spare'])
    await pc.save(chat('a', [picture('a1', 'picture:a')]))
    const send = wire(pc)
    const result = await phone.engine().client.sync((request) => {
      if ((request as { type: string }).type === 'blob-get') pc.blobs.corrupt('picture:a', 'something else!!!!!')
      return send(request)
    })
    if (spare) {
      // The damaged key is forgotten and the spare is served.
      expect(result.skipped).toEqual([])
      expect(await held(phone)).toEqual(['the right content'])
    } else {
      expect(reasons(result)).toEqual(['a pc unresolved-attachments'])
      expect(await phone.view()).toEqual({})
    }
    expect([...phone.blobs.files.values()]).not.toContain('something else!!!!!')
    // The hash stays, so the damage is no edit.
    expect(pc.blobs.remembered.get('picture:a')).toBe(sha('the right content'))
    expect(await pc.blobs.has('picture:a')).toBe(false)
  })

  const hashOf = (device: Device, chatId: string) => device.sync.data.records.get(chatId)?.value
  const keysOf = async (device: Device, chatId: string) => blobKeys((await device.get(chatId)) as Session)

  it('does not spread a damaged file, and heals the chat from a good copy', async () => {
    const [pc, phone] = devices()
    const late = new Device('late')
    pc.blobs.put('picture:a', 'good')
    await pc.save(chat('a', [picture('a1', 'picture:a')]))
    await syncOnce(phone, pc)
    const version = hashOf(pc, 'a')
    pc.blobs.corrupt('picture:a', 'junk')

    expect(reasons(await syncOnce(late, pc))).toEqual(['a pc unresolved-attachments'])
    expect(await syncOnce(phone, pc)).toMatchObject({ received: [], sent: [], skipped: [] })
    expect(hashOf(pc, 'a')).toEqual(version)
    expect(await held(phone)).toEqual(['good'])

    // The next exchange of the chat brings a good copy.
    await phone.edit('a', (session) => session.messages.push(message('a2', 'more')))
    expect((await syncOnce(phone, pc)).skipped).toEqual([])
    expect(await keysOf(pc, 'a')).toEqual([syncBlobKey('picture', sha('good'))])
    await same(pc, phone)
    expect((await syncOnce(late, pc)).skipped).toEqual([])
    await same(pc, late)
  })

  it('heals a damaged file of the phone from the PC', async () => {
    const [pc, phone] = devices()
    phone.blobs.put('picture:a', 'good')
    await phone.save(chat('a', [picture('a1', 'picture:a')]))
    await syncOnce(phone, pc)
    phone.blobs.corrupt('picture:a', 'junk')
    pc.blobs.lose(syncBlobKey('picture', sha('good')))
    await phone.edit('a', (session) => session.messages.push(message('a2', 'phone words')))
    expect(reasons(await syncOnce(phone, pc))).toEqual(['a phone unresolved-attachments'])

    // The PC gets the file again: the phone fetches it along with the PC's new words.
    pc.blobs.put(syncBlobKey('picture', sha('good')), 'good')
    await pc.edit('a', (session) => session.messages.push(message('a3', 'pc words')))
    expect((await syncOnce(phone, pc)).skipped).toEqual([])
    expect(await keysOf(phone, 'a')).toEqual([syncBlobKey('picture', sha('good'))])
    await same(pc, phone)
  })

  it.each([
    ['is newer', 'lost'],
    ['deleted the chat', 'lost'],
    ['is newer', 'too large'],
  ])('gets what the PC has although the phone cannot send a file: the PC %s, the file %s', async (how, why) => {
    const pc = new Device('pc')
    let phone = new Device('phone')
    pc.blobs.put('picture:a', 'tiny')
    await pc.save(chat('a', [picture('a1', 'picture:a')]))
    await syncOnce(phone, pc)
    const key = syncBlobKey('picture', sha('tiny'))
    if (why === 'lost') phone.blobs.lose(key)
    else {
      // The same phone with a lower limit than when it got the file.
      const strict = new Device('strict', { limits: { blobChars: 2 } })
      await strict.restore(await phone.image())
      phone = strict
    }
    pc.blobs.lose('picture:a')
    if (how === 'is newer')
      await pc.edit('a', (session) => {
        session.messages = [message('a2', 'no picture now')]
      })
    else await pc.remove('a')

    const log: string[] = []
    const result = await syncOnce(phone, pc, log)
    expect(log.join()).toContain('"withheld":"attachments"')
    expect(result.skipped).toEqual([])
    expect(result).toMatchObject(how === 'is newer' ? { received: ['a'] } : { deletedHere: ['a'] })
    expect(await phone.view()).toEqual(await pc.view())
  })

  it.each([
    ['unresolved-attachments', {}],
    ['attachment-too-large', { limits: { blobChars: 5 } }],
  ] as const)('changes nothing in a clash that needs the file: %s', async (reason, options) => {
    const pc = new Device('pc')
    const phone = new Device('phone', options)
    await pc.save(chat('a', [message('a1', 'start')]))
    await syncOnce(phone, pc)
    phone.blobs.put('picture:new', 'a long picture')
    await phone.blobs.hashes(['picture:new'])
    if (reason === 'unresolved-attachments') phone.blobs.lose('picture:new')
    await phone.edit('a', (session) => session.messages.push(picture('p', 'picture:new')))
    await pc.edit('a', (session) => session.messages.push(message('q', 'pc line')))

    const before = [await pc.get('a'), await phone.get('a')]
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await syncOnce(phone, pc)
      expect(reasons(result)).toEqual([`a phone ${reason}`])
      expect(result.copies).toEqual([])
    }
    expect([await pc.get('a'), await phone.get('a')]).toEqual(before)
    expect(Object.keys(await pc.view())).toEqual(['a'])
  })

  it('stores an uploaded file once', async () => {
    const [pc, phone] = devices()
    phone.blobs.put('picture:a', 'one picture')
    await phone.save(chat('a', [picture('a1', 'picture:a')]))
    expect((await syncOnce(phone, pc)).skipped).toEqual([])
    expect([...pc.blobs.files.keys()]).toEqual([syncBlobKey('picture', sha('one picture'))])
  })

  /** A clash whose copy is on both sides. */
  async function copied() {
    const [pc, phone] = devices()
    await pc.save(chat('a', [message('a1', 'start')]))
    await syncOnce(phone, pc)
    await phone.edit('a', (session) => session.messages.push(message('p', 'phone line')))
    await pc.edit('a', (session) => session.messages.push(message('q', 'pc line')))
    const [copy] = (await syncOnce(phone, pc)).copies
    return { pc, phone, copy }
  }

  it.each(['has lost a file', 'is busy'])('updates a chat although its copy on the phone %s', async (how) => {
    const { pc, phone, copy } = await copied()
    phone.blobs.put('picture:new', 'lost later')
    await phone.blobs.hashes(['picture:new'])
    await phone.edit(copy, (session) => session.messages.push(picture('n', 'picture:new')))
    let runs = 0
    // Free when its change is committed, busy when its turn comes.
    if (how === 'is busy') {
      phone.beforeRun = (id) => {
        if (id === copy && ++runs === 2) phone.busy.set(copy, 'editing')
      }
    } else phone.blobs.lose('picture:new')
    await pc.edit('a', (session) => session.messages.push(message('r', 'newer on the pc')))
    const result = await syncOnce(phone, pc)
    expect(result.received).toEqual(['a'])
    expect(result.skipped.map((skip) => skip.chatId)).toEqual([copy])
  })

  it('does not send a file that no longer matches', async () => {
    const [pc, phone] = devices()
    phone.blobs.put('picture:a', 'before')
    await phone.blobs.hashes(['picture:a'])
    phone.blobs.corrupt('picture:a', 'after')
    await phone.save(chat('a', [picture('a1', 'picture:a')]))
    expect(reasons(await syncOnce(phone, pc))).toEqual(['a phone unresolved-attachments'])
    expect(pc.blobs.files.size).toBe(0)
  })

  it('skips a file that is too large', async () => {
    const pc = new Device('pc')
    const phone = new Device('phone', { limits: { blobChars: 5 } })
    pc.blobs.put('picture:pc', 'much too large')
    phone.blobs.put('picture:phone', 'also too large')
    await pc.save(chat('a', [picture('a1', 'picture:pc')]))
    await phone.save(chat('b', [picture('b1', 'picture:phone')]))
    expect(reasons(await syncOnce(phone, pc)).sort()).toEqual([
      'a phone attachment-too-large',
      'b phone attachment-too-large',
    ])
    expect([Object.keys(await pc.view()), Object.keys(await phone.view())]).toEqual([['a'], ['b']])
  })

  it('reports progress and survives a failing listener', async () => {
    const [pc, phone] = devices(4)
    pc.blobs.put('picture:pc', '0123456789')
    phone.blobs.put('picture:phone', 'abc')
    await pc.save(chat('a', [picture('a1', 'picture:pc')]))
    await phone.save(chat('b', [picture('b1', 'picture:phone')]))
    const seen: SyncProgress[] = []
    const result = await phone.engine().client.sync(wire(pc), {
      onProgress: (progress) => {
        seen.push(progress)
        throw new Error('broken screen')
      },
    })
    expect(result).toMatchObject({ status: 'complete', skipped: [] })
    expect(seen.at(-1)).toEqual({ files: 2, chars: 13 })
  })

  // Dies before or after the PC handles the request; the app may restart and clean up.
  it.each(['lost request', 'lost answer', 'restart'] as const)(
    'converges when the connection dies at any request: %s',
    async (how) => {
      for (let at = 1, died = true; died; at++) {
        const [pc, phone] = devices(9)
        await pc.save(chat('a', [message('a1', 'start')]))
        await syncOnce(phone, pc)
        const written: string[] = []
        for (const [device, id] of [
          [pc, 'a'],
          [phone, 'a'],
          [pc, 'from-pc'],
          [phone, 'from-phone'],
        ] as const) {
          const value = `${device.name} ${id} 😀 picture content`
          written.push(value)
          device.blobs.put(`picture:${id}`, value)
          if (id === 'a') await device.edit(id, (session) => session.messages.push(picture(device.name, 'picture:a')))
          else await device.save(chat(id, [picture(id, `picture:${id}`)]))
        }
        died = false
        let count = 0
        const real = wire(pc)
        const send: SyncSend = async (request) => {
          if (++count !== at) return real(request)
          died = true
          if (how !== 'lost request') await real(request)
          if (how === 'restart') {
            for (const device of [pc, phone]) {
              device.restart()
              device.blobs.clean(await device.referenced())
            }
          }
          throw new Error('connection lost')
        }
        await phone.engine().client.sync(send)
        const clean: SyncSend = async (request) => {
          // The clean-up job may run at any time.
          for (const device of [pc, phone]) device.blobs.clean(await device.referenced())
          return real(request)
        }
        expect((await phone.engine().client.sync(clean)).skipped, `request ${at}`).toEqual([])
        await phone.engine().client.sync(clean)
        await same(pc, phone)
        expect(await held(pc), `request ${at}`).toEqual(written.sort())
        expect(at).toBeLessThan(200)
      }
    },
    60_000
  )

  it('keeps the phone version while the copy that holds it cannot be fetched', async () => {
    const [pc, phone] = devices()
    await pc.save(chat('a', [message('a1', 'start')]))
    await syncOnce(phone, pc)
    phone.blobs.put('picture:new', 'only picture')
    await phone.edit('a', (session) => session.messages.push(picture('p', 'picture:new')))
    await pc.edit('a', (session) => session.messages.push(message('q', 'pc line')))
    const send = wire(pc)
    // Both devices lose the file between the upload and the phone's turn to store the copy.
    const result = await phone.engine().client.sync(async (request) => {
      const response = await send(request)
      if ((request as { type: string }).type === 'chat') {
        phone.blobs.lose('picture:new')
        pc.blobs.lose(syncBlobKey('picture', sha('only picture')))
      }
      return response
    })
    expect(reasons(result)).toContain('a phone copy-first')
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(reasons(await syncOnce(phone, pc))).toContain('a phone copy-first')
      expect(await keysOf(phone, 'a')).toEqual(['picture:new'])
    }
    phone.blobs.put('picture:new', 'only picture')
    await phone.blobs.hashes(['picture:new'])
    expect((await syncOnce(phone, pc)).skipped).toEqual([])
    await same(pc, phone)
    expect(Object.keys(await phone.view())).toHaveLength(2)
  })

  it.each(['lost on the pc', 'never seen on the pc'])(
    'loses nothing when a copy edited on the PC has a file %s',
    async (how) => {
      const [pc, phone] = devices()
      await pc.save(chat('a', [message('a1', 'start')]))
      await syncOnce(phone, pc)
      await phone.edit('a', (session) => session.messages.push(message('p', 'phone line')))
      await pc.edit('a', (session) => session.messages.push(message('q', 'pc line')))
      const send = wire(pc)
      await phone.engine().client.sync(async (request) => {
        const response = await send(request)
        if ((request as { type: string }).type === 'chat') throw new Error('response lost')
        return response
      })
      const copy = Object.keys(await pc.view()).find((id) => id !== 'a') as string
      pc.blobs.put('picture:late', 'added to the copy')
      if (how === 'lost on the pc') await pc.blobs.hashes(['picture:late'])
      await pc.edit(copy, (session) => session.messages.push(picture('late', 'picture:late')))
      pc.blobs.lose('picture:late')

      const result = await syncOnce(phone, pc)
      expect(reasons(result)).toContain(`${copy} pc unresolved-attachments`)
      if (how === 'lost on the pc') {
        // The copy moved on, so it is no longer part of the chat's answer.
        expect(result.received).toEqual(['a'])
        expect((await phone.sync.listRecovery()).map((entry) => entry.sessionId)).toContain('a')
      } else {
        // The PC still takes it for the keeper, cannot supply it and skips the chat.
        expect(reasons(result)).toContain('a pc unresolved-attachments')
        expect(JSON.stringify(await phone.get('a'))).toContain('phone line')
      }
      expect(JSON.stringify(await pc.get(copy))).toContain('phone line')

      pc.blobs.put('picture:late', 'added to the copy')
      expect((await syncOnce(phone, pc)).skipped).toEqual([])
      await same(pc, phone)
    }
  )
})

describe('hostile file messages', () => {
  const ask = (pc: Device, body: object) => pc.engine().host.handle(envelope(body))
  const put = (pc: Device, value: string, total: number, offset: number, data: string) =>
    ask(pc, { type: 'blob-put', hash: sha(value), kind: 'file', total, offset, data })

  it('checks every upload', async () => {
    const pc = new Device('pc', { limits: { blobChars: 100 } })
    const hash = sha('hello')
    for (const body of [
      { type: 'blobs', hashes: ['x'] },
      { type: 'blobs', hashes: [hash.toUpperCase()] },
      { type: 'blobs', hashes: Array(1_001).fill(hash) },
      { type: 'blob-get', hash, offset: -1 },
      { type: 'blob-get', hash: '../x', offset: 0 },
      { type: 'blob-put', hash, kind: 'file', total: 1.5, offset: 0, data: '' },
      { type: 'blob-put', hash, kind: 'file', total: 2 ** 60, offset: 0, data: '' },
      { type: 'blob-put', hash, kind: 'file', total: 5, offset: 0, data: 'x'.repeat(MAX_PIECE_CHARS + 1) },
      { type: 'blob-put', hash, kind: 'file', total: 5, offset: 0, data: 'he', key: 'file:invented' },
      { type: 'blob-put', hash, kind: 'local', total: 5, offset: 0, data: 'he' },
      { type: 'blob-put', hash, total: 5, offset: 0, data: 'he' },
    ]) {
      expect(await ask(pc, body)).toMatchObject({ type: 'error', code: 'invalid-request' })
    }
    expect(await put(pc, 'hello', 101, 0, 'he')).toMatchObject({ status: 'refused' })
    // No upload to continue.
    expect(await put(pc, 'hello', 5, 2, 'llo')).toMatchObject({ status: 'more', received: 0 })
    expect(await put(pc, 'hello', 5, 0, 'he')).toMatchObject({ status: 'more', received: 2 })
    // A wrong offset appends nothing.
    expect(await put(pc, 'hello', 5, 3, 'lo')).toMatchObject({ status: 'more', received: 2 })
    expect(await put(pc, 'hello', 6, 2, 'llo')).toMatchObject({ status: 'refused' })
    expect(await put(pc, 'hello', 5, 2, 'llo')).toMatchObject({ status: 'more', received: 0 })
    await put(pc, 'hello', 5, 0, 'he')
    expect(await put(pc, 'hello', 5, 2, 'llo, too much')).toMatchObject({ status: 'refused' })
    expect(await put(pc, 'hello', 5, 0, 'HELLO')).toMatchObject({ status: 'refused' })
    expect(pc.blobs.files.size).toBe(0)
    // Offset 0 starts again.
    await put(pc, 'hello', 5, 0, 'xx')
    await put(pc, 'hello', 5, 0, 'he')
    expect(await put(pc, 'hello', 5, 2, 'llo')).toMatchObject({ status: 'stored', received: 5 })
    expect(await put(pc, 'hello', 5, 0, '')).toMatchObject({ status: 'stored' })
    expect(await put(pc, '', 0, 0, '')).toMatchObject({ status: 'stored', received: 0 })
    expect(await ask(pc, { type: 'blob-get', hash: sha(''), offset: 0 })).toMatchObject({ total: 0, data: '' })

    // Only four unfinished uploads are kept.
    for (const value of ['u1', 'u2', 'u3', 'u4', 'u5']) await put(pc, value, 2, 0, 'u')
    expect(await put(pc, 'u1', 2, 1, '1')).toMatchObject({ status: 'more', received: 0 })
    expect(await put(pc, 'u2', 2, 1, '2')).toMatchObject({ status: 'stored' })
  })

  it('writes no chat with a foreign key or an absent file', async () => {
    const pc = new Device('pc')
    pc.blobs.put('picture:theirs', 'x')
    await pc.blobs.hashes(['picture:theirs'])
    const send = (key: string) => {
      const content = chat('x', [picture('x1', key)])
      const record = { format: 1, heads: ['evil'], history: [], hash: `v1:${sha('unused')}`, merged: [] }
      return ask(pc, {
        type: 'chat',
        kind: 'chat',
        chatId: 'x',
        allowDelete: true,
        mine: { chatId: 'x', record, content },
      })
    }
    for (const key of ['picture:theirs', 'file:sync:abc', '../etc/invented']) {
      expect(await send(key)).toMatchObject({ skipped: [{ reason: 'invalid-content' }] })
    }
    expect(await send('local:/invented')).toMatchObject({ skipped: [{ reason: 'local-path' }] })

    // A correct chat whose file never came.
    const [other, phone] = devices()
    phone.blobs.put('picture:a', 'never uploaded')
    await phone.save(chat('x', [picture('x1', 'picture:a')]))
    const real = wire(other)
    const result = await phone
      .engine()
      .client.sync((request) =>
        (request as { type: string }).type === 'blob-put'
          ? Promise.resolve(envelope({ type: 'blob-put', hash: sha('never uploaded'), status: 'stored', received: 14 }))
          : real(request)
      )
    expect(reasons(result)).toEqual(['x pc attachments'])
    expect(await other.sync.listChats()).toEqual([])
  })

  it('writes nothing at all for a chat whose files are not here', async () => {
    const pc = new Device('pc')
    await pc.save(chat('a', [message('a1', 'on the pc')]))
    const key = syncBlobKey('picture', sha('never sent'))
    const content = chat('a', [picture('a1', key)])
    const hash = fingerprintSessionContent(content, () => sha('never sent'))
    const record = { format: 1, heads: ['other'], history: [], hash: hash.ok ? hash.fingerprint : '', merged: [] }
    const mine = { chatId: 'a', record, content }
    expect(await ask(pc, { type: 'chat', kind: 'chat', chatId: 'a', allowDelete: true, mine })).toMatchObject({
      skipped: [{ reason: 'attachments' }],
    })
    // Not even the PC's own version of it.
    expect(pc.applies).toBe(0)
  })

  // Storage drops such a branch, so this asks the function itself.
  it('sends no key from a branch no screen reaches', () => {
    const lists = [{ id: 'l', messages: [picture('gone', `file:/${SECRET}/x`)] }]
    const session = chat('a', [message('a1', 'x')], {
      messageForksHash: { nowhere: { position: 0, createdAt: 1, lists } },
    })
    const hash = fingerprintSessionContent(session, () => undefined)
    const result = outgoingContent(session, () => undefined, hash.ok ? hash.fingerprint : '')
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })

  async function pulled(change: (answer: Record<string, unknown>) => unknown, options = {}) {
    const [pc] = devices()
    const phone = new Device('phone', options)
    pc.blobs.put('picture:a', 'genuine')
    await pc.save(chat('a', [picture('a1', 'picture:a')]))
    const real = wire(pc)
    let gets = 0
    const result = await phone.engine().client.sync(async (request) => {
      const answer = (await real(request)) as Record<string, unknown>
      if (answer.type !== 'blob-get') return answer
      gets += 1
      return change(answer)
    })
    expect(await phone.view()).toEqual({})
    return { result, gets, phone }
  }

  it('applies nothing from a PC that sends the wrong file', async () => {
    const wrong = await pulled((answer) => ({ ...answer, data: 'forged!' }))
    expect([reasons(wrong.result), wrong.gets]).toEqual([['a phone attachments'], 2])
    const long = await pulled((answer) => ({ ...answer, data: 'genuine and more' }))
    expect([reasons(long.result), long.phone.blobs.files.size]).toEqual([['a phone attachments'], 0])
    const huge = await pulled((answer) => ({ ...answer, total: 1e12 }))
    expect(reasons(huge.result)).toEqual(['a phone attachment-too-large'])
    const stuck = await pulled((answer) => ({ ...answer, data: '' }))
    expect([stuck.result.status, stuck.result.error, stuck.gets]).toEqual(['interrupted', 'transport', 1])
    const other = await pulled((answer) => ({ ...answer, hash: sha('other') }))
    expect(other.result.error).toBe('invalid-response')
  })

  it.each(['more', 'refused'] as const)('does not loop on a PC that only answers "%s"', async (status) => {
    const [pc, phone] = devices(4)
    phone.blobs.put('picture:a', 'sixteen letters.')
    await phone.save(chat('a', [picture('a1', 'picture:a')]))
    const real = wire(pc)
    let puts = 0
    const result = await phone.engine().client.sync((request) => {
      const { type, hash } = request as { type: string; hash: string }
      if (type !== 'blob-put') return real(request)
      puts += 1
      return Promise.resolve(envelope({ type: 'blob-put', hash, status, received: 0 }))
    })
    if (status === 'more') {
      expect([result.status, result.error, puts]).toEqual(['interrupted', 'transport', 12])
    } else {
      expect([reasons(result), puts]).toEqual([['a pc attachments'], 1])
    }
    expect(await pc.view()).toEqual({})
  })
})
