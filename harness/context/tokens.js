// Token accounting (plan §4.9, §5.2). M2 runs without a bound model, so all
// counts come from a deterministic estimator; the estimator's identity is the
// tokenizer_hash and the basis is recorded as 'estimate' in every manifest —
// never passed off as server counters. When M6 binds a real tokenizer, the
// hash changes and costs are re-measured (stale-cost rule, §6).
import { sha256Text } from '../util.js';

export const ESTIMATOR_ID = 'graphene-estimator-v1:chars/4+overhead';
export const TOKENIZER_HASH = 'sha256:' + sha256Text(ESTIMATOR_ID);

// chars/4 with a small per-item overhead — deterministic, monotone, cheap.
export function estimateTokens(text) {
  if (text === null || text === undefined) return 0;
  const s = String(text);
  if (!s.length) return 0;
  return Math.ceil(s.length / 4) + 1;
}

// Canonical accounting block for manifests.
export function tokenAccounting() {
  return {
    tokenizer_hash: TOKENIZER_HASH,
    basis: 'estimate',
    estimate_error_bound: null,
  };
}