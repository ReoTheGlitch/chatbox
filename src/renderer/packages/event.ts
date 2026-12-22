import type { AnalyticsEventParams } from '@shared/analytics'

/**
 * Does nothing: this fork has no usage tracking. Kept so upstream call sites merge cleanly.
 */
export function trackingEvent(_name: string, _params: AnalyticsEventParams = {}) {}
