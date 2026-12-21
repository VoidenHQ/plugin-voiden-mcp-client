import { describe, expect, it } from 'vitest'
import { assertionNodes } from '../lib/assertionNodes'

const failed = { description: 'tool still there', passed: false }
const passed = { description: 'fast enough', passed: true }

// The result blocks can only be expanded inside a response-doc that lists them as open.
const wrapped = (type: string, attrs: any) => [{
  type: 'response-doc',
  attrs: { activeNode: type, openNodes: ['assertion-results', 'script-assertion-results'] },
  content: [{ type, attrs }],
}]

describe('assertionNodes', () => {
  it('shows assertions-table results', () => {
    const attrs = { results: [failed], totalAssertions: 1, passedAssertions: 0, failedAssertions: 1 }
    expect(assertionNodes({ assertionResults: attrs })).toEqual(wrapped('assertion-results', attrs))
  })

  it('counts script assertions that come without totals', () => {
    expect(assertionNodes({ scriptAssertionResults: { results: [failed, passed] } })).toEqual(
      wrapped('script-assertion-results', { results: [failed, passed], totalAssertions: 2, passedAssertions: 1, failedAssertions: 1 }),
    )
  })

  it('adds nothing when the request has no assertions', () => {
    expect(assertionNodes(undefined)).toEqual([])
    expect(assertionNodes({})).toEqual([])
    expect(assertionNodes({ assertionResults: { results: [], totalAssertions: 0 } })).toEqual([])
  })
})
