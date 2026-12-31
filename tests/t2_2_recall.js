// T2.2 — compaction recall gate. Tagged facts planted in the span are queried
// post-compaction; recall below threshold rejects the summary and falls back to
// rebuild. Root and task are gated separately. Pins are never touched.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ContextCompiler } from '../harness/context/compiler.js';
import { Compactor, plantFacts } from '../harness/context/compaction.js';
import { AssetStore } from '../harness/assets/store.js';
import { makeSpec } from './fixtures/spec.js';
import { seedNode, plantMessage, core } from './fixtures/context.js';

function fact(n) { return `zebra-quantum-${n}`; }

// A summarizer that faithfully retains every planted fact.
const goodSummarizer = ({ facts }) => ({
  rationale: 'kept all tagged facts',
  dead_ends: [],
  tacit_observations: [],
  retained_facts: facts.map((f) => ({ value: f.value, source_ref: `event://${f.source_seq}` })),
  next_step_hint: 'continue',
});

// A summarizer that drops every fact (recall must fail -> rebuild).
const badSummarizer = () => ({
  rationale: 'dropped everything',
  dead_ends: [],
  tacit_observations: [],
  retained_facts: [],
  next_step_hint: '',
});

export default {
  id: 'T2.2',
  name: 'compaction recall gate (root + task, separate)',
  async run({ tmp }) {
    // --- plant facts helper ---
    function plant(nodeId, daemon, count) {
      for (let i = 0; i < count; i++) {
        plantMessage(daemon, nodeId, `${nodeId}_m${i}`,
          `step note ${i}. fact [[gf:${nodeId}_f${i}:${fact(i)}]] recorded here.`);
      }
    }

    // ========== PASSING gate (task node) ==========
    {
      const daemon = new GraphDaemon(join(tmp, 'pass'), { projectName: 't22p' }).open();
      const assets = new AssetStore(daemon);
      const spec = makeSpec('task_root');
      seedNode(daemon, { nodeId: 'task_root', kind: 'Root', parent: null, spec });
      seedNode(daemon, { nodeId: 'task_child', kind: 'Task', parent: 'task_root', spec: makeSpec('task_child') });
      assets.register(core('soul://base', 'soul'), 'invariants soul\n');
      assets.attach('task_root', 'soul://base', { reason: 'seed' });

      plant('task_root', daemon, 4);
      plant('task_child', daemon, 3);

      const compiler = new ContextCompiler(daemon, { assets, contextLimit: 32768 });
      const compactor = new Compactor(daemon, { compiler, recallGate: 0.90 });

      // Root gated separately from task.
      const rootReceipt = compactor.compact('task_root', { summarizer: goodSummarizer });
      assert.equal(rootReceipt.node_id, 'task_root');
      assert.ok(rootReceipt.gate.planted >= 4, 'root facts planted: ' + rootReceipt.gate.planted);
      assert.equal(rootReceipt.gate.recall, 1.0, 'root recall perfect with good summarizer');
      assert.ok(rootReceipt.gate.passed, 'root gate passed');
      assert.equal(rootReceipt.tier, 'summarize', 'root used summarize tier');
      assert.equal(rootReceipt.fallback, false);
      assert.ok(rootReceipt.summary_hash, 'root summary hashed');

      const childReceipt = compactor.compact('task_child', { summarizer: goodSummarizer });
      assert.equal(childReceipt.node_id, 'task_child', 'task gated independently');
      assert.ok(childReceipt.gate.passed);
      assert.equal(childReceipt.tier, 'summarize');

      // Pins retained, never compacted.
      assert.ok(rootReceipt.retained_pins.some((p) => p.kind === 'spec'), 'root spec pin retained');
      assert.ok(rootReceipt.retained_pins.some((p) => p.kind === 'attach' && p.asset_id === 'soul://base'), 'soul attach pin retained');

      // Messages marked compacted in the projection.
      const rootMsgs = Object.values(daemon.state.messages).filter((m) => m.node === 'task_root');
      assert.ok(rootMsgs.length > 0 && rootMsgs.every((m) => m.compacted), 'root span compacted');

      // Summary chained into state.
      assert.ok(daemon.state.summaries.task_root, 'root summary stored');
      daemon.close();
    }

    // ========== FAILING gate -> rebuild fallback ==========
    {
      const daemon = new GraphDaemon(join(tmp, 'fail'), { projectName: 't22f' }).open();
      const assets = new AssetStore(daemon);
      seedNode(daemon, { nodeId: 'task_x', spec: makeSpec('task_x') });
      plant('task_x', daemon, 5);

      const compiler = new ContextCompiler(daemon, { assets, contextLimit: 32768 });
      const compactor = new Compactor(daemon, { compiler, recallGate: 0.90 });

      const receipt = compactor.compact('task_x', { summarizer: badSummarizer });
      assert.equal(receipt.gate.planted, 5, 'all 5 facts planted');
      assert.ok(receipt.gate.recall < 0.90, 'recall below gate: ' + receipt.gate.recall);
      assert.equal(receipt.gate.passed, false, 'gate failed');
      assert.equal(receipt.tier, 'rebuild', 'fell back to rebuild tier');
      assert.equal(receipt.fallback, true, 'fallback flagged');
      assert.ok(receipt.rebuild_ref, 'rebuild produced a manifest ref');
      assert.equal(receipt.summary_hash, null, 'rejected summary not stored');
      assert.ok(!daemon.state.summaries.task_x, 'no summary persisted on failure');
      daemon.close();
    }

    // --- plantFacts unit ---
    const found = plantFacts('a [[gf:id1:val-one]] b [[gf:id2:val-two]] c');
    assert.equal(found.length, 2);
    assert.deepEqual(found[0], { id: 'id1', value: 'val-one' });
    assert.deepEqual(found[1], { id: 'id2', value: 'val-two' });
  },
};