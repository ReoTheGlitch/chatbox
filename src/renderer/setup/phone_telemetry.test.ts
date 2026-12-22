import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { removeAnalyticsScripts } from '../../../electron.vite.config'

const mocks = vi.hoisted(() => ({ trackingEvent: vi.fn(), sentryInit: vi.fn() }))
vi.mock('@/platform', () => ({ default: { trackingEvent: mocks.trackingEvent, type: 'mobile' } }))
vi.mock('@sentry/react', () => ({ init: mocks.sentryInit, close: vi.fn() }))
vi.mock('./session-diagnostics-integrations', () => ({ sessionDiagnosticsIntegrations: [] }))
vi.mock('@/stores/settingsStore', () => ({
  // Reporting is on in the settings, for example after importing a desktop backup.
  initSettingsStore: async () => ({ allowReportingAndTracking: true }),
  settingsStore: { getState: () => ({ allowReportingAndTracking: true }), subscribe: vi.fn() },
}))

describe('phone build telemetry', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.stubEnv('CHATBOX_BUILD_TARGET', 'mobile_app')
  })

  it('sends no events or error reports even when the setting allows them', async () => {
    const plausible = vi.fn()
    vi.stubGlobal('window', Object.assign(globalThis.window ?? {}, { plausible }))
    const { trackingEvent } = await import('@/packages/event')
    const { trackEvent } = await import('@/utils/track')
    const { initSentry } = await import('./sentry_init')

    trackingEvent('test')
    trackEvent('test')

    expect(await initSentry()).toBe(false)
    expect(mocks.trackingEvent).not.toHaveBeenCalled()
    expect(plausible).not.toHaveBeenCalled()
    expect(mocks.sentryInit).not.toHaveBeenCalled()
  })

  it('loads no remote scripts from the page', () => {
    const html = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8')
    const transform = removeAnalyticsScripts().transformIndexHtml as (html: string) => string

    expect(html).toContain('googletagmanager.com')
    expect(transform(html)).not.toMatch(/<script[^>]*src="https?:/)
    expect(() => transform('<script src="https://example.com/new.js"></script>')).toThrow(/remote scripts/)
  })
})
