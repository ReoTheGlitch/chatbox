import { ApiError } from '@shared/models/errors'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const reportErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/utils/sentry', () => ({
  reportError: (error: unknown, context: unknown) => reportErrorMock(error, context),
}))

import { captureAgentModeException } from './agent-mode'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('captureAgentModeException', () => {
  it('skips expected provider errors', () => {
    captureAgentModeException(new ApiError('rate limited'), { operation: 'suggestion' })
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('captures unexpected errors with tags', () => {
    const error = new Error('boom')
    captureAgentModeException(error, {
      operation: 'generation',
      provider: 'openai',
      model: 'gpt-4o',
      agentMode: 'on',
      fullAccess: true,
    })
    expect(reportErrorMock).toHaveBeenCalledWith(error, {
      domain: 'agent-mode',
      operation: 'generation',
      priority: 'high',
      tags: { provider: 'openai', model: 'gpt-4o', agent_mode: 'on', full_access: 'true' },
    })
  })

  it('sanitizes custom-provider identifiers and drops user-typed model ids', () => {
    captureAgentModeException(new Error('boom'), {
      operation: 'generation',
      provider: 'custom-provider-3f1c9a2e',
      model: 'my-private-model',
    })
    expect(reportErrorMock.mock.calls[0][1].tags).toEqual({ provider: 'custom' })
  })

  it('strips user-entered MCP server names from tool_name tags', () => {
    captureAgentModeException(new Error('boom'), {
      operation: 'tool_pause_continue',
      toolName: 'mcp__my_company_server__search_docs',
    })
    expect(reportErrorMock.mock.calls[0][1].tags).toEqual({ tool_name: 'mcp__search_docs' })
  })

  it('keeps builtin tool names as-is', () => {
    captureAgentModeException(new Error('boom'), {
      operation: 'tool_retry',
      toolName: 'write_file',
    })
    expect(reportErrorMock.mock.calls[0][1].tags).toEqual({ tool_name: 'write_file' })
  })
})
