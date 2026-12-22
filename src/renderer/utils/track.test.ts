import { describe, expect, it, vi } from 'vitest'

vi.mock('@/platform', () => ({ default: {} }))

import { trackingEvent } from '@/packages/event'
import { trackEvent } from './track'

describe('usage tracking', () => {
  it('sends nothing, even to a tracker left on the page', () => {
    const plausible = vi.fn()
    const gtag = vi.fn()
    vi.stubGlobal('window', { location: { href: 'https://example.invalid/' }, plausible, gtag })

    trackEvent('generate', { provider: 'openai' })
    trackingEvent('generate')

    expect(plausible).not.toHaveBeenCalled()
    expect(gtag).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
