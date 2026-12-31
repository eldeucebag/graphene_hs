// T2.3 — cache stability. prefix_hash is unchanged across N steps absent
// attach/detach (volatile material — recent messages — sits strictly after the
// stable pinned prefix), and changes exactly when an attach lands.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ContextCompiler } from '../harness/context/compiler.js';
import { AssetStore } from '../harness/assets/store.js';
import { makeSpec } from './fixtures/spec.js';
import { seedNode, plantMessage, core } from './fixtures/context.js';

export default {
  id: 'T2.3',
  name: 'prefix_hash stable across steps; churns only on attach/detach',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't23' }).open();
    const assets = new AssetStore(daemon);

    const spec = makeSpec('task_1');
    seedNode(daemon, { nodeId: 'task_1', spec });
    assets.register(core('soul://base', 'soul'), 'stable soul body\n');
    assets.register(core('agent://worker', 'agent'), 'stable agent body\n');
    assets.attach('task_1', 'soul://base', { reason: 'seed' });
    assets.attach('task_1', 'agent://worker', { reason: 'seed' });

    const compiler = new ContextCompiler(daemon, { assets, contextLimit: 32768 });

    // Step 1 baseline.
    const r1 = compiler.compile('task_1', { step: 1 });
    const baseline = r1.prefix_hash;

    // Steps 2..5: grow the volatile span (messages) between compiles.
    for (let s = 2; s <= 5; s++) {
      plantMessage(daemon, 'task_1', `m${s}`, `volatile message ${s} with content that changes every step ${'y'.repeat(s * 10)}`);
      const r = compiler.compile('task_1', { step: s });
      assert.equal(r.prefix_hash, baseline, `prefix_hash stable at step ${s} despite volatile recent slot`);
      // The recent slot DID change (manifest differs), proving the prefix is not
      // just "everything is frozen".
      assert.notDeepEqual(r.rendered.recent, r1.rendered.recent, 'recent slot grows across steps');
    }

    // Attach churns the pinned agent slot -> prefix must change.
    assets.register(core('agent://reviewer', 'agent'), 'reviewer agent body\n');
    assets.attach('task_1', 'agent://reviewer', { reason: 'add reviewer' });
    const rAttach = compiler.compile('task_1', { step: 6 });
    assert.notEqual(rAttach.prefix_hash, baseline, 'prefix_hash changes on attach');

    // Detach restores the pinned prefix exactly (pins re-read from graph).
    assets.detach('task_1', 'agent://reviewer', { reason: 'remove reviewer' });
    const rDetach = compiler.compile('task_1', { step: 7 });
    assert.equal(rDetach.prefix_hash, baseline, 'prefix_hash returns to baseline after detach');

    // No timestamps/random IDs in the pinned prefix: render it twice across a
    // wall-clock gap and require byte equality.
    const before = JSON.stringify(rDetach.manifest.slots.filter((s) => ['soul', 'agent', 'spec'].includes(s.name)));
    const busyWait = Date.now() + 15;
    while (Date.now() < busyWait) { /* gap */ }
    const rLater = compiler.compile('task_1', { step: 8 });
    const after = JSON.stringify(rLater.manifest.slots.filter((s) => ['soul', 'agent', 'spec'].includes(s.name)));
    assert.equal(after, before, 'pinned prefix rendering has no wall-clock dependence');
    assert.equal(rLater.prefix_hash, baseline, 'prefix_hash stable across time gap');

    daemon.close();
  },
};