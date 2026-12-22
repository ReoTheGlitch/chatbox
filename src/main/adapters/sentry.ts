import { createLoggingSentryAdapter } from '../../shared/utils/sentry_adapter'
import { getLogger } from '../util'

const log = getLogger('error')

/** 主进程的适配器：只写本地日志 */
export const sentry = createLoggingSentryAdapter((line) => log.error(line))
