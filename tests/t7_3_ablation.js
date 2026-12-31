// T7.3 — ablation deltas drive retention. Retention authority is the measured
// marginal value of an item, not time-based staleness. Every retained asset
// must show a measured delta >= threshold; below-threshold items are archived
// (never deleted). With ablation not required, retention is unconditional.
import assert from 'node:assert/strict';
import { measureAblation, decideRetention, ablateBatch } from '../harness/models/ablation.js';

// fake registered batch: pass_rate with/without the item, keyed by id.
// Deltas are chosen off the floating-point boundary (0.5, 0.2, 0.0) so the
// batch assertions are exact; the ==threshold boundary is unit-tested below
// with exactly-representable values (0.25).
const BATCH = {
  'skill-high': { with: 0.90, without: 0.40 },   // delta 0.50 -> retain
  'skill-mid':  { with: 0.70, without: 0.50 },   // delta 0.20 -> retain
  'skill-none': { with: 0.50, without: 0.50 },   // delta 0.00 -> archive
};
function makeRunBatch() {
  return async (item, { without }) => {
    const b = BATCH[item.id];
    const rate = without ? b.without : b.with;
    return { pass_rate: rate, n: 20, receipts: [`event://acceptance-${item.id}-${without ? 'without' : 'with'}`] };
  };
}

export default {
  id: 'T7.3',
  name: 'ablation deltas drive retention',
  async run() {
    const items = Object.keys(BATCH).map((id) => ({ id, class: 'skill', body: `#${id}` }));

    // --- single-item ablation: measured marginal value ---
    const m = await measureAblation({ runBatch: makeRunBatch(), item: items[0] });
    assert.equal(m.item_id, 'skill-high');
    assert.equal(m.delta, 0.50, 'delta = with - without');
    assert.ok(m.item_hash, 'item is content-addressed');
    assert.ok(m.with.receipts.length && m.without.receipts.length, 'ablation cites receipts');

    // --- retention driven by the delta ---
    assert.equal(decideRetention({ delta: 0.50, threshold: 0.05 }).retain, true);
    assert.equal(decideRetention({ delta: 0.25, threshold: 0.25 }).retain, true, 'delta == threshold retains (exact)');
    assert.equal(decideRetention({ delta: 0.2, threshold: 0.25 }).retain, false, 'below threshold archives');
    assert.equal(decideRetention({ delta: 0.50, threshold: 0.05, ablationRequired: false }).retain, true);
    assert.equal(decideRetention({ delta: -1, threshold: 0.05, ablationRequired: false }).retain, true, 'not-required retains unconditionally');

    // --- batch: every retained asset shows measured value ---
    const results = await ablateBatch({ runBatch: makeRunBatch(), items, threshold: 0.05, ablationRequired: true });
    const retained = results.filter((r) => r.retention.retain).map((r) => r.item_id);
    const archived = results.filter((r) => !r.retention.retain).map((r) => r.item_id);
    assert.deepEqual(retained.sort(), ['skill-high', 'skill-mid'], 'delta >= threshold retained');
    assert.deepEqual(archived, ['skill-none'], 'delta < threshold archived');
    // T7.3 core invariant: every retained asset demonstrates measured marginal value
    for (const r of results.filter((x) => x.retention.retain)) {
      assert.ok(r.delta >= 0.05, `retained ${r.item_id} must show measured delta >= threshold (got ${r.delta})`);
    }
    // archived items are flagged, not deleted (archive-not-delete, §6)
    const archivedItem = results.find((r) => r.item_id === 'skill-none');
    assert.equal(archivedItem.retention.reason, 'delta_below_threshold');
    assert.ok(archivedItem.with && archivedItem.without, 'ablation evidence retained for archived item');

    // --- ablation not required => everything retained regardless of delta ---
    const noReq = await ablateBatch({ runBatch: makeRunBatch(), items, threshold: 0.05, ablationRequired: false });
    assert.equal(noReq.every((r) => r.retention.retain), true, 'ablation-not-required retains all');
    assert.equal(noReq.every((r) => r.retention.reason === 'ablation_not_required'), true);
  },
};