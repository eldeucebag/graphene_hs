// Minimal live-probe fixtures (plan §12.1). On slow local tiers every chat call
// costs minutes (cold prefill ~3.6 s/token, warm decode ~0.6 tok/s on
// PolyStrata as measured 2026-12-29), so the default probe set is the smallest
// honest measurement: one tool-call trial, one recall case at depth 2, one
// edit fixture. Prompts are kept tiny on purpose — prefill is per-token.
// `graphene probe --full` uses the config depths instead.

export function minimalFixtures() {
  return {
    tokenizer_hash: 'unknown',
    tool_call: {
      cases: [
        {
          messages: [
            { role: 'system', content: 'You have tools. Call one when asked.' },
            { role: 'user', content: 'Read the file notes.txt with the read_file tool.' },
          ],
          tools: [{
            type: 'function',
            function: {
              name: 'read_file',
              description: 'Read a text file from the workspace.',
              parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
            },
          }],
          expected_tool: { name: 'read_file' },
          expected_args: { path: 'notes.txt' },
          max_tokens: 64,
        },
      ],
    },
    recall: {
      depths: [2],
      by_depth: {
        2: [
          {
            messages: [
              { role: 'system', content: 'Remember the facts you are given.' },
              { role: 'user', content: 'The depot code is ORANGE-3. The codeword is BLUE-7. What is the codeword? Answer with only the codeword.' },
            ],
            expected_facts: ['BLUE-7'],
            max_tokens: 32,
          },
        ],
      },
    },
    edit: {
      cases: [
        {
          messages: [
            { role: 'user', content: 'Fix the off-by-one. Reply with ONLY the fixed line:\nfor i in range(0, n-1):' },
          ],
          expected_contains: ['range(0, n)'],
          max_tokens: 48,
        },
      ],
    },
  };
}