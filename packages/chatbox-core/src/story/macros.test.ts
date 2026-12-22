import { describe, expect, it } from 'vitest'
import { applyMacros } from './macros'

describe('applyMacros', () => {
  it('replaces names in any spelling', () => {
    expect(applyMacros('{{char}} {{ USER }} <BOT> <user>', { char: 'Vell', user: 'Sam' })).toBe('Vell Sam Vell Sam')
    expect(applyMacros('{{user}}', { char: 'Vell' })).toBe('User')
  })

  it('removes comments and keeps unknown macros', () => {
    expect(applyMacros('a{{// note {{char}} {x} }}b{{Comment: y}}c {{roll:d6}} {{// open', { char: 'V' })).toBe(
      'abc {{roll:d6}} {{// open'
    )
  })

  it('takes names literally and expands once', () => {
    expect(applyMacros('{{char}}!', { char: '$& {{user}}', user: 'Sam' })).toBe('$& {{user}}!')
  })
})
