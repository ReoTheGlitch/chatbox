import { beforeEach, describe, expect, it, vi } from 'vitest'

const { initSettingsStoreMock, settingsStoreGetStateMock, settingsStoreSubscribeMock } = vi.hoisted(() => ({
  initSettingsStoreMock: vi.fn(async () => ({ allowReportingAndTracking: false })),
  settingsStoreGetStateMock: vi.fn(() => ({ allowReportingAndTracking: false })),
  settingsStoreSubscribeMock: vi.fn(),
}))

vi.mock('@/analytics/jk', () => ({
  initJkAnalytics: vi.fn(),
  trackJkViewEvent: vi.fn(),
}))
vi.mock('@/analytics/jk-events', () => ({ JK_EVENTS: { APP_LAUNCH: 'app_launch' } }))
vi.mock('@/stores/settingsStore', () => ({
  initSettingsStore: initSettingsStoreMock,
  settingsStore: {
    getState: settingsStoreGetStateMock,
    subscribe: settingsStoreSubscribeMock,
  },
}))

describe('settings-backed telemetry initialization', () => {
  beforeEach(() => {
    initSettingsStoreMock.mockClear()
    settingsStoreGetStateMock.mockReset()
    settingsStoreGetStateMock.mockReturnValue({ allowReportingAndTracking: false })
    settingsStoreSubscribeMock.mockClear()
    vi.resetModules()
  })

  it('does not hydrate settings as an import side effect', async () => {
    await import('./jk_analytics_init')

    expect(initSettingsStoreMock).not.toHaveBeenCalled()
  })

  it('hydrates settings only after explicit post-migration initialization', async () => {
    const { initJkTracking } = await import('./jk_analytics_init')

    await initJkTracking()

    expect(initSettingsStoreMock).toHaveBeenCalledTimes(1)
  })
})
