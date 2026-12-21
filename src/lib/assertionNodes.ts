/** Response blocks for the request's assertion results, the same ones the REST
 *  and GraphQL plugins add. The blocks themselves belong to simple-assertions
 *  and voiden-scripting, which also write these metadata fields. */

interface AssertionSummary {
  results?: Array<{ passed?: boolean }>;
  totalAssertions?: number;
  passedAssertions?: number;
  failedAssertions?: number;
}

export interface AssertionMetadata {
  assertionResults?: AssertionSummary;
  scriptAssertionResults?: AssertionSummary;
  preScriptAssertions?: AssertionSummary;
  scriptAssertions?: AssertionSummary;
}

function toNode(type: string, summary: AssertionSummary | undefined) {
  const results = summary?.results ?? [];
  if (!summary || results.length === 0) return [];
  const passed = results.filter((r) => r?.passed).length;
  return [{
    type,
    attrs: {
      results,
      totalAssertions: summary.totalAssertions ?? results.length,
      passedAssertions: summary.passedAssertions ?? passed,
      failedAssertions: summary.failedAssertions ?? results.length - passed,
    },
  }];
}

export function assertionNodes(metadata: AssertionMetadata | undefined) {
  const content = [
    ...toNode('assertion-results', metadata?.assertionResults),
    ...toNode(
      'script-assertion-results',
      metadata?.scriptAssertionResults ?? metadata?.preScriptAssertions ?? metadata?.scriptAssertions,
    ),
  ];
  if (content.length === 0) return [];
  // They keep their expanded state on a parent response-doc; without one they
  // stay closed and can't be opened.
  return [{
    type: 'response-doc',
    attrs: { activeNode: content[0].type, openNodes: ['assertion-results', 'script-assertion-results'] },
    content,
  }];
}
