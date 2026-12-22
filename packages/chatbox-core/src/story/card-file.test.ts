import { strToU8, zipSync, zlibSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { CardImportError, readCharacterCard, readLorebookFile } from './card-file'
import { CharacterProfileSchema, LORE_LIMITS, LorebookSchema } from './types'

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function join(...parts: (Uint8Array | number[])[]): Uint8Array {
  return Uint8Array.from(parts.flatMap((part) => [...part]))
}

const be32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]

// The reader does not check CRCs.
const chunk = (type: string, data: Uint8Array | number[] = []) =>
  join(be32(data.length), strToU8(type), data, [0, 0, 0, 0])

const png = (...chunks: Uint8Array[]) => join(SIGNATURE, chunk('IHDR', new Array(13).fill(0)), ...chunks, chunk('IEND'))

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const textChunk = (keyword: string, value: string) => chunk('tEXt', strToU8(`${keyword}\0${value}`, true))
const json = (value: unknown) => strToU8(JSON.stringify(value))

const card = (data: Record<string, unknown> = {}, spec = 'chara_card_v2') => ({
  spec,
  data: { name: 'Vell Orrin', description: 'A lamp keeper.', first_mes: 'Evening, {{user}}.', ...data },
})

function code(read: () => unknown): string | undefined {
  try {
    read()
  } catch (error) {
    return error instanceof CardImportError ? error.code : `other: ${error}`
  }
  return undefined
}

describe('PNG cards', () => {
  it('prefers ccv3 and returns a picture without the card text', () => {
    const file = png(
      textChunk('chara', base64(card({ name: 'Old' }))),
      chunk('IDAT', [1, 2, 3]),
      textChunk('ccv3', base64(card({ name: 'New' }, 'chara_card_v3')))
    )
    const result = readCharacterCard(join(file, strToU8('trailing secret')))
    expect(result.name).toBe('New')
    expect(result.picture?.bytes).toEqual(png(chunk('IDAT', [1, 2, 3])))
  })

  it('falls back to chara when ccv3 is unusable', () => {
    const file = png(textChunk('ccv3', '!!!not base64'), textChunk('chara', base64(card())))
    expect(readCharacterCard(file).name).toBe('Vell Orrin')
  })

  it('reads compressed text chunks', () => {
    const packed = zlibSync(strToU8(base64(card())))
    const z = png(chunk('zTXt', join(strToU8('chara\0'), [0], packed)))
    const i = png(chunk('iTXt', join(strToU8('chara\0'), [1, 0, 0, 0], packed)))
    expect(readCharacterCard(z).name).toBe('Vell Orrin')
    expect(readCharacterCard(i).name).toBe('Vell Orrin')
  })

  it('stops a compressed chunk bomb', () => {
    const bomb = zlibSync(new Uint8Array(40 * 1024 * 1024))
    expect(code(() => readCharacterCard(png(chunk('zTXt', join(strToU8('chara\0'), [0], bomb)))))).toBe('too-large')
  })

  it('rejects damaged and foreign files', () => {
    const good = png(textChunk('chara', base64(card())))
    expect(code(() => readCharacterCard(good.subarray(0, good.length - 20)))).toBe('damaged')
    expect(code(() => readCharacterCard(join(SIGNATURE, be32(0xffffffff), strToU8('tEXt'), [0, 0, 0, 0])))).toBe(
      'damaged'
    )
    expect(code(() => readCharacterCard(png(textChunk('chara', '%%%'))))).toBe('damaged')
    expect(code(() => readCharacterCard(png(textChunk('chara', 'QUJD'))))).toBe('damaged')
    expect(code(() => readCharacterCard(png()))).toBe('not-a-card')
    expect(code(() => readCharacterCard(strToU8('hello')))).toBe('not-a-card')
    expect(code(() => readCharacterCard(new Uint8Array(0)))).toBe('not-a-card')
    expect(code(() => readCharacterCard(new Uint8Array(64 * 1024 * 1024 + 1)))).toBe('too-large')
  })
})

describe('JSON cards', () => {
  it('composes a prompt and profile from a V2 card', () => {
    const result = readCharacterCard(
      json(
        card({
          system_prompt: '{{original}} Speak softly.',
          personality: 'Patient',
          scenario: null,
          mes_example: '<START>\n{{char}}: Hi.\n<START>\n{{char}}: Bye.',
          alternate_greetings: ['Morning.', '', 'Morning.', 7],
          post_history_instructions: '{{original}}\nStay brief.',
          nickname: 'Vee',
          tags: ['a', 'a', null],
          creator_notes: 'Made up.',
          character_version: 2,
        })
      )
    )
    expect(result.prompt).toBe(
      'Speak softly.\n\nDescription:\nA lamp keeper.\n\nPersonality:\nPatient\n\nExample dialogue:\n{{char}}: Hi.\n\n{{char}}: Bye.'
    )
    expect(result.character).toEqual({
      nickname: 'Vee',
      greetings: ['Evening, {{user}}.', 'Morning.', '7'],
      finalInstructions: 'Stay brief.',
      creatorNotes: 'Made up.',
      version: '2',
    })
    expect(result.tags).toEqual(['a'])
    expect(result.description).toBeUndefined()
    CharacterProfileSchema.parse(result.character)
  })

  it('reads V1 cards and adds a default role', () => {
    const result = readCharacterCard(json({ name: 'Pim', personality: 'Curious' }))
    expect(result.prompt).toMatch(/^You are \{\{char\}\}.*\{\{user\}\}/)
    expect(result.prompt).toContain('Personality:\nCurious')
  })

  it('names the reason for a refusal', () => {
    expect(code(() => readCharacterCard(json({ name: 'just-a-package', version: '1' })))).toBe('not-a-card')
    expect(code(() => readCharacterCard(json({ description: 'nameless' })))).toBe('no-name')
    expect(code(() => readCharacterCard(strToU8('{"name":')))).toBe('damaged')
    expect(readCharacterCard(json({ nickname: 'Nib', description: 'x' })).name).toBe('Nib')
  })

  it('uses only an embedded avatar', () => {
    const image = `data:image/png;base64,${Buffer.from(png(textChunk('chara', 'x'))).toString('base64')}`
    expect(readCharacterCard(json(card({ avatar: image }))).picture?.bytes).toEqual(png())
    expect(readCharacterCard(json(card({ avatar: 'https://example.invalid/a.png' }))).picture).toBeUndefined()
  })

  it('does not pollute prototypes', () => {
    const hostile =
      '{"__proto__":{"polluted":1},"spec":"chara_card_v2","data":{"__proto__":{"polluted":1},"name":"P","character_book":{"entries":{"__proto__":{"__proto__":{"polluted":1},"key":["a"],"content":"c"}}}}}'
    const result = readCharacterCard(strToU8(hostile))
    expect(result.character.lorebook?.entries).toHaveLength(1)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('CHARX', () => {
  const assets = [
    { type: 'icon', name: 'other', uri: 'embeded://b.png' },
    { type: 'icon', name: 'main', uri: 'embeded://assets/a.png' },
  ]
  const zip = (cardJson: unknown = card({ assets }, 'chara_card_v3')) =>
    zipSync({
      'card.json': json(cardJson),
      'assets/a.png': png(textChunk('chara', 'x')),
      'b.png': new Uint8Array([1]),
    })

  it('reads the card and main icon, with or without a prefix', () => {
    for (const file of [zip(), join([0xff, 0xd8, 0xff, 0xe0], new Uint8Array(500), zip())]) {
      const result = readCharacterCard(file)
      expect(result.name).toBe('Vell Orrin')
      expect(result.picture).toEqual({ bytes: png(), mediaType: 'image/png' })
    }
  })

  const patchSize = (file: Uint8Array, size: number) => {
    const copy = file.slice()
    const view = new DataView(copy.buffer)
    for (let at = 0; at < copy.length - 4; at++) {
      if (view.getUint32(at, true) === 0x02014b50) {
        view.setUint32(at + 24, size, true)
        break
      }
    }
    return copy
  }

  it('refuses entries that are too large or lie about their size', () => {
    const bomb = zipSync({ 'card.json': new Uint8Array(20 * 1024 * 1024) })
    expect(code(() => readCharacterCard(bomb))).toBe('too-large')
    expect(code(() => readCharacterCard(patchSize(bomb, 100)))).toBe('too-large')
    expect(code(() => readCharacterCard(patchSize(zip(), 100_000)))).toBe('damaged')
  })

  it('rejects zips without a card and cut zips', () => {
    expect(code(() => readCharacterCard(zipSync({ 'x.txt': strToU8('x') })))).toBe('not-a-card')
    expect(code(() => readCharacterCard(zip().subarray(0, 60)))).toBe('damaged')
  })
})

describe('lorebooks', () => {
  it('maps a card book, removes decorators and counts them', () => {
    const { lorebook, notes } = readLorebookFile(
      json(
        card({
          character_book: {
            scan_depth: 0,
            token_budget: 1e9,
            recursive_scanning: true,
            entries: [
              {
                keys: ['gate'],
                secondary_keys: ['x'],
                selective: false,
                content: '@@depth 4\n@@role system\nThe gate is iron.',
                insertion_order: 5,
                comment: 'Gate',
                use_regex: true,
                extensions: { match_whole_words: true },
              },
              { keys: 'a, b', secondary_keys: ['c'], selective: true, content: 'x', enabled: false, id: 1 },
              null,
            ],
          },
        })
      )
    )
    expect(lorebook).toMatchObject({ scanDepth: 1, tokenBudget: LORE_LIMITS.tokenBudget, recursive: true })
    expect(lorebook.entries[0]).toEqual({
      id: '1',
      name: 'Gate',
      keys: ['gate'],
      content: 'The gate is iron.',
      enabled: true,
      wholeWords: true,
      regex: true,
      order: 5,
    })
    expect(lorebook.entries[1]).toMatchObject({ id: '2', keys: ['a', 'b'], secondaryKeys: ['c'], enabled: false })
    expect(notes).toEqual({ regexEntries: 1, ignoredDecorators: 2, droppedEntries: 1 })
    LorebookSchema.parse(lorebook)
  })

  it('reads a SillyTavern world file, V3 lorebooks and bare books', () => {
    const world = {
      entries: {
        '0': { uid: 0, key: ['/drag(on)?/i'], content: 'x', disable: true, order: 3, matchWholeWords: null },
        '1': { uid: 1, key: ['tea'], keysecondary: ['cup'], selective: true, selectiveLogic: 2, content: 'y' },
      },
    }
    const { lorebook, notes } = readLorebookFile(json(world))
    expect(lorebook.entries[0]).toMatchObject({ regex: true, enabled: false, order: 3 })
    expect(lorebook.entries[1].secondaryKeys).toBeUndefined()
    expect(notes.regexEntries).toBe(1)
    const book = { name: 'B', entries: [{ keys: ['k'], content: 'c' }] }
    expect(readLorebookFile(json({ spec: 'lorebook_v3', data: book })).lorebook.name).toBe('B')
    expect(readLorebookFile(json(book)).lorebook.entries).toHaveLength(1)
    expect(code(() => readCharacterCard(json({ spec: 'lorebook_v3', data: book })))).toBe('not-a-card')
    expect(code(() => readLorebookFile(json(card())))).toBe('not-a-card')
  })

  it('enforces the limits', () => {
    const many = { entries: Array.from({ length: LORE_LIMITS.entries + 2 }, () => ({ keys: ['k'], content: 'c' })) }
    const result = readLorebookFile(json(many))
    expect(result.lorebook.entries).toHaveLength(LORE_LIMITS.entries)
    expect(result.notes.droppedEntries).toBe(2)
    LorebookSchema.parse(result.lorebook)
    const huge = { entries: [{ keys: [], content: 'x'.repeat(LORE_LIMITS.chars + 1) }] }
    expect(code(() => readLorebookFile(json(huge)))).toBe('too-large')
  })

  it('turns pictures in greetings into links, so that nothing is loaded from the web', () => {
    const card = readCharacterCard(
      new TextEncoder().encode(
        JSON.stringify({ name: 'Vessa', first_mes: 'Hi! ![map](https://example.com/m.png) ![a][b]' })
      )
    )
    expect(card.character.greetings).toEqual(['Hi! [map](https://example.com/m.png) [a][b]'])
  })
})
