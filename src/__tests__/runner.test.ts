import { describe, expect, it } from 'vitest'
import { buildRequest } from '../runner'

describe('buildRequest', () => {
  it('passes the approval answer on with the tool call', () => {
    const request: any = buildRequest([{
      type: 'mcp-connection',
      content: [
        { type: 'mcpurl', content: 'https://example.test/mcp' },
        { type: 'mcpoperation', attrs: { capabilityType: 'tool', toolName: 'trash', onApproval: 'accept' } },
      ],
    }] as any)
    expect(request.mcp).toMatchObject({ operation: 'call_tool', toolName: 'trash', onApproval: 'accept' })
  })
})
