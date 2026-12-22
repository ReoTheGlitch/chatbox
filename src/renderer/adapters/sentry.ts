import { getLogger } from '@/lib/utils'
import { createLoggingSentryAdapter, type SentryAdapter, type SentryScope } from '../../shared/utils/sentry_adapter'

const log = getLogger('error')

/** 渲染进程的适配器实现：只写本地日志 */
export class RendererSentryAdapter implements SentryAdapter {
  private readonly adapter = createLoggingSentryAdapter((line) => log.error(line))

  captureException(error: unknown): void {
    this.adapter.captureException(error)
  }

  withScope(callback: (scope: SentryScope) => void): void {
    this.adapter.withScope(callback)
  }
}
