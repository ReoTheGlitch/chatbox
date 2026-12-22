# Error logging

> Last updated: 2026-12

This fork sends no error reports. The Sentry SDKs, their setup, performance traces, session pings, source map upload and the settings switch were removed. Errors are shown to the user as before and written to the local app log (Settings, Advanced, Diagnostic Logs).

## Where errors are written

| Source | Path |
|---|---|
| `reportError()` | `src/renderer/utils/sentry.ts` |
| `SentryAdapter` calls in shared and main code | `createLoggingSentryAdapter` in `src/shared/utils/sentry_adapter.ts` |
| Uncaught errors and rejected promises in the page | `src/renderer/setup/global_error_log.ts` |
| Uncaught errors and rejected promises in the desktop main process | `src/main/main.ts` |
| React error boundaries | `src/renderer/components/common/ErrorBoundary.tsx`, which also shows the error page |
| A chat that fails to load | the sanitized diagnostic, also shown on screen for copying |

The names with "sentry" in them are kept so that upstream call sites merge without changes.

## What a line holds

`formatErrorForLog` (`src/shared/utils/sentry_policy.ts`) writes the error type, its code and status if they are short identifiers, the domain and operation, numbers and booleans from the context, and code locations (file name, line, column).

It leaves out the error message, because messages can quote chat text, prompts, file names or keys. Longer or free-text context values are dropped too.

## Known limits

- Without the message, some failures are harder to diagnose.
- Other log statements in the code, many of them from upstream, still write messages of errors to the local log. They were not changed.
- A main process crash is now written and the app exits at once.

## Tested

Unit tests cover the line format, the error boundary and the guard in `src/renderer/setup/no_tracking.test.ts` (no Sentry host, SDK import or dependency). No app build was run, and the log was not inspected on a PC or phone.
