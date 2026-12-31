// T1.5 — tier souls (owner direction, 2026-12-30): every substrate class
// carries a passed-down directive, because isolated tiers do not inherit the
// root harness's context or memory. The directive is deterministic,
// self-identifying (tier + sha256), bounded, and the compiled view leads
// with it. VM goldens additionally carry the files at /etc/graphene/.
import assert from 'node:assert/strict';
import { soulFor, soulSection, ROOT_SOUL, TIER_SOULS } from '../harness/souls/souls.js';
import { buildView } from '../harness/nodes/dispatch.js';
import { makeSpec } from './fixtures/spec.js';

const TIERS = ['host-proc', 'container', 'vm-cpu', 'vm-gpu'];

export default {
  id: 'T1.5',
  name: 'tier souls: passed-down directives, deterministic, view-leading',
  async run() {
    // every substrate class has a bounded, deterministic, self-identifying soul
    for (const tier of TIERS) {
      const s = soulFor(tier);
      assert.ok(s, `soul exists for ${tier}`);
      assert.equal(s.tier, tier);
      assert.match(s.hash, /^sha256:[0-9a-f]{64}$/);
      assert.equal(s.hash, soulFor(tier).hash, 'deterministic hash');
      assert.ok(s.text.length > 0 && s.text.length < 2000, 'soul is bounded');
      assert.match(s.text, /inherit/i, 'tier soul names its inheritance');
    }
    assert.ok(ROOT_SOUL.includes('ledger is the only truth'), 'root soul carries the constitution');
    // unknown tier -> null (view compiles without a section; contract rejects)
    assert.equal(soulFor('unknown-tier'), null);
    assert.equal(soulSection('unknown-tier'), null);

    // vm-gpu soul cites the owner policy (2026-12-30)
    assert.match(TIER_SOULS['vm-gpu'], />12 GiB/);
    assert.match(TIER_SOULS['vm-gpu'], /2026-12-30/);

    // the compiled view leads with the soul section, self-identifying
    const spec = makeSpec('task_soul', {
      backend: { class: 'vm-cpu', target_os: 'linux', image_ref: null, escalation_reason: null, gpu_required: false, exclusive_host: false },
    });
    const view = buildView(spec, []);
    assert.ok(view.goal.startsWith('## Directive (SOUL — passed down by the root harness'), 'view leads with the soul');
    assert.match(view.goal, /### Tier: vm-cpu \(sha256:[0-9a-f]{64}\)/, 'tier + hash self-identifying');
    assert.match(view.goal, /virtio-serial/, 'tier-specific directive present');
    assert.match(view.goal, /Goal: /, 'goal still present after the directive');
    // byte-stable across builds (deterministic views)
    assert.equal(buildView(spec, []).goal, view.goal, 'deterministic view');
    // a spec without a backend class still compiles safely (no section)
    const bare = makeSpec('task_bare', { backend: undefined });
    assert.ok(!buildView(bare, []).goal.includes('## Directive'), 'no soul section without a tier');
  },
};