// T2.4 — reload pointer round-trip. Under budget pressure the overflow ladder
// (rung 2) evicts attached skill bodies and leaves reload pointers in the
// manifest; ctx.fetch restores the body with an identical hash. The index
// tier stays in context.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ContextCompiler } from '../harness/context/compiler.js';
import { AssetStore } from '../harness/assets/store.js';
import { makeSpec } from './fixtures/spec.js';
import { seedNode, plantMessage, core, bodyOf } from './fixtures/context.js';

export default {
  id: 'T2.4',
  name: 'reload pointer round-trip via ctx.fetch',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't24' }).open();

    // Tight reserves so a modest context limit yields a small budget.
    const config = { budgets: { output_reserve: 256, tool_reserve: 256 } };
    const assets = new AssetStore(daemon);
    const compiler = new ContextCompiler(daemon, { config, assets, contextLimit: 4096 });

    const spec = makeSpec('task_1');
    seedNode(daemon, { nodeId: 'task_1', spec });
    assets.register(core('soul://base', 'soul'), 'tight budget soul\n');
    assets.attach('task_1', 'soul://base', { reason: 'seed' });

    // A ~2000-token skill body: fits the asset cap (no split), but blows the
    // compiled budget once pinned slots are accounted for.
    const skillBody = bodyOf(100, 80);
    const skill = assets.register(core('skill://file-edit', 'skill'), skillBody);
    assets.attach('task_1', 'skill://file-edit', { reason: 'edit work', withBody: true });
    for (let i = 0; i < 3; i++) plantMessage(daemon, 'task_1', `m${i}`, `working message ${i}`);

    // Sanity: the budget is small but positive, and pins fit inside it.
    const budget = compiler.budgetTokens();
    assert.ok(budget > 0 && budget < 3000, `tight budget expected, got ${budget}`);

    const r = compiler.compile('task_1', { step: 1 });

    // Rung 2 fired: skill bodies replaced by reload pointers.
    const rung2 = r.overflow.find((o) => o.rung === 2);
    assert.ok(rung2, 'overflow ladder rung 2 exercised: ' + JSON.stringify(r.overflow));
    assert.equal(rung2.action, 'skill_bodies_to_reload_pointers');

    // The manifest's skill_body slot now carries pointers, not bodies.
    const skillBodySlot = r.manifest.slots.find((s) => s.name === 'skill_body');
    assert.ok(skillBodySlot.items.length >= 1, 'skill_body slot still populated');
    for (const it of skillBodySlot.items) {
      assert.ok(it.ref.startsWith('ctx://fetch/'), `item is a reload pointer: ${it.ref}`);
    }
    assert.ok(r.reload_pointers.length >= 1, 'reload_pointers reported');

    // The index tier survived (index retained; body evicted).
    const indexSlot = r.manifest.slots.find((s) => s.name === 'skill_index');
    assert.ok(indexSlot.items.length >= 1, 'skill index retained in context');
    assert.match(r.rendered.skill_index, /skill:\/\/file-edit/);

    // Round-trip: fetch the pointer, hash must be identical to the registered
    // version hash, and content must equal the original body exactly.
    const pointer = r.reload_pointers[0];
    const parsed = AssetStore.parsePointer(pointer);
    assert.ok(parsed && parsed.assetId === 'skill://file-edit');
    assert.equal(parsed.versionHash, skill.version_hash, 'pointer names the registered version');

    const restored = assets.fetch(pointer);
    assert.equal(restored.hash, skill.version_hash, 'restored hash identical');
    assert.equal(restored.content, skillBody, 'restored content byte-identical');
    assert.equal(
      'sha256:' + createHash('sha256').update(restored.content).digest('hex'),
      restored.hash,
      'hash recomputes from restored content',
    );

    // The fetched pointer also works through the compiler's resolver.
    const resolved = compiler.resolveRef(pointer);
    assert.equal(resolved.hash, skill.version_hash);
    assert.equal(resolved.content, skillBody);

    daemon.close();
  },
};