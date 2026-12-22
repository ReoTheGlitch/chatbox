import type { CopilotDetail } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { characterBlobKeys, fingerprintCharacter } from './character-content'

const base = (): CopilotDetail => ({
  id: 'x',
  name: 'Vessa',
  prompt: 'keeps a lantern',
  description: 'words',
  picUrl: 'https://example.invalid/old.png',
  sourceId: 'source',
  tags: ['one', 'two'],
  avatar: { type: 'storage-key', storageKey: 'picture:a' },
  backgroundImage: { type: 'url', url: 'https://example.invalid/bg.png' },
  screenshots: [{ type: 'storage-key', storageKey: 'picture:s' }],
  character: { greetings: ['hello'], lorebook: { entries: [] } },
})

const files: Record<string, string> = { 'picture:a': 'h1', 'picture:s': 'h2', 'picture:moved': 'h1' }

function hash(copilot: CopilotDetail) {
  const result = fingerprintCharacter(copilot, (key) => files[key])
  if (!result.ok) throw new Error(result.reason)
  return result.fingerprint
}
const changed = (change: object) => hash({ ...base(), ...change })

describe('character fingerprint', () => {
  it('has a versioned prefix and ignores the order of keys and undefined fields', () => {
    expect(hash(base())).toMatch(/^c1:[0-9a-f]{64}$/)
    const reversed = Object.fromEntries(Object.entries(base()).reverse()) as unknown as CopilotDetail
    expect(hash(reversed)).toBe(hash(base()))
    expect(changed({ extra: undefined, character: { lorebook: { entries: [] }, greetings: ['hello'] } })).toBe(
      hash(base())
    )
  })

  it('changes with every compared field', () => {
    for (const change of [
      { name: 'Vessa 2' },
      { prompt: 'other' },
      { description: 'other' },
      { picUrl: 'other' },
      { sourceId: 'other' },
      { tags: ['two', 'one'] },
      { tags: ['onetwo'] },
      { avatar: { type: 'url', url: 'h1' } },
      { avatar: undefined },
      { backgroundImage: { type: 'url', url: 'other' } },
      { screenshots: [] },
      { character: { greetings: ['hello', ''], lorebook: { entries: [] } } },
      { character: undefined },
      {
        character: {
          greetings: ['hello'],
          lorebook: {
            entries: [
              {
                id: 'e',
                keys: [],
                content: 'c',
                enabled: true,
                order: 1,
                scene: { firstMessageId: 'm1', lastMessageId: 'm2' },
              },
            ],
          },
        },
      },
    ]) {
      expect(changed(change), JSON.stringify(change)).not.toBe(hash(base()))
    }
    // Text cannot move from one field to the next.
    expect(changed({ name: 'ab', prompt: 'c' })).not.toBe(changed({ name: 'a', prompt: 'bc' }))
  })

  it('does not change with the id, a picture moved to another key, or what is kept per device', () => {
    for (const change of [
      { id: 'x~copy' },
      { avatar: { type: 'storage-key', storageKey: 'picture:moved' } },
      { starred: true, usedCount: 4, updatedAt: 9, createdAt: 3, unknown: 'kept' },
    ]) {
      expect(changed(change), JSON.stringify(change)).toBe(hash(base()))
    }
  })

  it('takes an empty optional text or list for an absent one', () => {
    const plain = { id: 'x', name: 'n', prompt: 'p' }
    expect(hash({ ...plain, description: '', picUrl: '', sourceId: '', tags: [], screenshots: [] })).toBe(hash(plain))
    expect(hash({ ...plain, character: { greetings: [] } })).not.toBe(hash(plain))
  })

  it('says why it has none', () => {
    const resolve = () => undefined
    expect(fingerprintCharacter(base(), resolve)).toEqual({
      ok: false,
      reason: 'unresolved-attachments',
      storageKeys: ['picture:a', 'picture:s'],
    })
    for (const bad of [{ character: {} }, { character: null }, { name: undefined }, { avatar: { type: 'other' } }]) {
      const copilot = { ...base(), ...bad } as unknown as CopilotDetail
      expect(fingerprintCharacter(copilot, resolve)).toEqual({ ok: false, reason: 'damaged' })
    }
    expect(characterBlobKeys(base())).toEqual(['picture:a', 'picture:s'])
  })
})
