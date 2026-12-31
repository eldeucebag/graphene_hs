// Ablation measurement (plan §6, §17, T7.3). Retention authority is the
// *measured* marginal value of an item (asset or binding), not time-based
// staleness. Run a registered task batch with the item and without it; the
// delta is the item's measured value. `ablation_required_for_retention` makes
// the delta a hard gate (config assets.ablation_required_for_retention).
import { sha256Text, stableStringify } from '../util.js';

// runBatch(item, {without}) -> {pass_rate, n, receipts:[]}
// Returns the measured marginal value of `item`.
export async function measureAblation({ runBatch, item }) {
  if (typeof runBatch !== 'function') throw new Error('runBatch(fn) required');
  const withRes = await runBatch(item, { without: false });
  const withoutRes = await runBatch(item, { without: true });
  const withRate = withRes.pass_rate ?? 0;
  const withoutRate = withoutRes.pass_rate ?? 0;
  return {
    item_id: item.id,
    item_hash: sha256Text(stableStringify(item)),
    with: { pass_rate: withRate, n: withRes.n ?? 0, receipts: withRes.receipts ?? [] },
    without: { pass_rate: withoutRate, n: withoutRes.n ?? 0, receipts: withoutRes.receipts ?? [] },
    delta: withRate - withoutRate,
  };
}

// Retention is driven by the measured delta. When ablation is required, an
// item below the threshold is archived (never deleted — §6 archive-not-delete).
export function decideRetention({ delta, threshold = 0.05, ablationRequired = true }) {
  if (!ablationRequired) return { retain: true, reason: 'ablation_not_required', delta, threshold };
  const retain = delta >= threshold;
  return {
    retain,
    reason: retain ? 'delta_meets_threshold' : 'delta_below_threshold',
    delta,
    threshold,
  };
}

// Batch helper: ablate a set of items, return per-item deltas + retention.
export async function ablateBatch({ runBatch, items, threshold = 0.05, ablationRequired = true }) {
  const out = [];
  for (const item of items) {
    const m = await measureAblation({ runBatch, item });
    const r = decideRetention({ delta: m.delta, threshold, ablationRequired });
    out.push({ ...m, retention: r });
  }
  return out;
}