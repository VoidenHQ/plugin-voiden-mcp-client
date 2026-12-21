import { describe, expect, it } from 'vitest'
import { resolveMcpBlock } from '../lib/mcpBlocks'

const doc = (attrs: Record<string, any>) => [{
  type: 'mcp-connection',
  content: [
    { type: 'mcpurl', content: 'https://example.test/mcp' },
    { type: 'mcpoperation', attrs },
  ],
}]

describe('resolveMcpBlock', () => {
  it.each([
    ['tool', 'call_tool'],
    ['resource', 'read_resource'],
    ['prompt', 'get_prompt'],
    ['list-tools', 'list_tools'],
    ['list-resources', 'list_resources'],
    ['list-prompts', 'list_prompts'],
  ])('runs capabilityType %s as %s', (capabilityType, operation) => {
    expect(resolveMcpBlock(doc({ capabilityType }))?.operation).toBe(operation)
  })

  it('does not send leftover tool arguments with a list', () => {
    const config = resolveMcpBlock(doc({ capabilityType: 'list-tools', args: '{"id": 1}' }))
    expect(config).toMatchObject({ operation: 'list_tools', toolArgs: undefined, promptArgs: undefined })
  })

  it.each([
    ['accept', 'accept'],
    ['decline', 'decline'],
    ['yes', 'decline'],
    [undefined, 'decline'],
  ])('answers approval prompts for onApproval %s with %s', (onApproval, expected) => {
    expect(resolveMcpBlock(doc({ capabilityType: 'tool', onApproval }))?.onApproval).toBe(expected)
  })
})
