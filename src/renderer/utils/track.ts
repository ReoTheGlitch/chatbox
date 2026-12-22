/**
 * Does nothing: this fork has no usage tracking. Kept so upstream call sites merge cleanly.
 */
export function trackEvent(_event: string, _props: Record<string, unknown> = {}) {}
