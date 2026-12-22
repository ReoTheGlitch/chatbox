# Error handling

Errors are only written to the local app log; see [`docs/technical/sentry-error-reporting.md`](docs/technical/sentry-error-reporting.md).

`setup/global_error_log.ts` owns the global browser error and unhandled-rejection listeners. Explicit handled failures should use `reportError()` with stable domain and operation tags.
