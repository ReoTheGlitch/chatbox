import type { AnalyticsEventParams } from '@shared/analytics'
import platform from '@/platform'
import { settingsStore } from '@/stores/settingsStore'
import { TELEMETRY_AVAILABLE } from '@/variables'

export function trackingEvent(name: string, params: AnalyticsEventParams = {}) {
  const allowReportingAndTracking = settingsStore.getState().allowReportingAndTracking
  if (!TELEMETRY_AVAILABLE || !allowReportingAndTracking) {
    return
  }
  platform.trackingEvent(name, params)
}
