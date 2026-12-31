// M2 gate: manifest complete per step. Every compile emits a schema-valid
// ContextManifest covering every ViewSpec slot, with pins, prefix_hash, and
// token accounting; the manifest is CAS-dropped and ledgered; compile is
// deterministic (same inputs -> same prefix_hash and rendered slots).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ContextCompiler } from '../harness/context/compiler.js';
import { AssetStore } from '../harness/assets/store.js';
import { defaultViewSpec, viewspecHash } from '../harness/context/viewspec.js';
import { TOKENIZER_HASH } from '../harness/context/tokens.js';
import { validate } from '../harness/contracts/registry.js';
import { makeSpec } from './fixtures/spec.js';
import { seedNode, plantMessage, core } from './fixtures/context.js';

export default {
  id: 'T2.1',
  name: 'context manifest complete + deterministic per step',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't21' }).open();
    const assets = new AssetStore(daemon);

    const spec = makeSpec('task_1');
    seedNode(daemon, { nodeId: 'task_1', spec });

    // Attach a soul, an agent, and a skill (with body) so pinned slots have material.
    const soul = assets.register(core('soul://base', 'soul'), 'You are a careful engineer. Invariants: never drop pins.\n');
    const agent = assets.register(core('agent://worker', 'agent'), 'Role: implement and test fixes.\n');
    const skill = assets.register(core('skill://file-edit', 'skill', { required_tools: ['fs.read'] }), 'Edit files carefully. Use diffs.\n'.repeat(4));
    assets.attach('task_1', 'soul://base', { reason: 'seed' });
    assets.attach('task_1', 'agent://worker', { reason: 'seed' });
    assets.attach('task_1', 'skill://file-edit', { reason: 'seed', withBody: true });

    // Evidence + recent + inbox material.
    daemon.drop(Buffer.from('artifact-a\n'), { producer: 'task_1', schema: 'text' });
    daemon.drop(Buffer.from('artifact-b\n'), { producer: 'task_1', schema: 'text' });
    plantMessage(daemon, 'task_1', 'm1', 'first message body');
    plantMessage(daemon, 'task_1', 'm2', 'second message body');
    daemon.emit('update.delivered', { payload: { id: 'upd_1', to_node: 'task_1', from_node: 'root_1', type: 'status', summary: 'root says proceed' } });

    const compiler = new ContextCompiler(daemon, { assets, contextLimit: 32768 });
    const vs = defaultViewSpec();
    const vsHash = viewspecHash(vs);

    const r1 = compiler.compile('task_1', { step: 1, viewspec: vs });

    // Manifest validates against the contract.
    validate('context_manifest', r1.manifest);
    assert.equal(r1.manifest.view_spec_hash, vsHash);
    assert.equal(r1.manifest.step_ref, 'task_1:step:1');

    // Every ViewSpec slot is present, in fixed order, with required fields.
    const slotNames = r1.manifest.slots.map((s) => s.name);
    assert.deepEqual(slotNames, vs.slots.map((s) => s.name), 'all slots present in fixed order');
    for (const s of r1.manifest.slots) {
      assert.match(s.selector_hash, /^sha256:/);
      assert.ok(Number.isInteger(s.cap) && Number.isInteger(s.used));
      for (const it of s.items) {
        assert.ok(typeof it.ref === 'string' && it.ref.length);
        assert.match(it.hash, /^sha256:/);
        assert.ok(Number.isInteger(it.tokens));
      }
    }

    // Pinned slots actually carry their material.
    const bySlot = Object.fromEntries(r1.manifest.slots.map((s) => [s.name, s]));
    assert.ok(bySlot.soul.items.length >= 1, 'soul slot filled');
    assert.ok(bySlot.agent.items.length >= 1, 'agent slot filled');
    assert.ok(bySlot.spec.items.length === 1, 'spec slot filled');
    assert.ok(bySlot.skill_index.items.length >= 1, 'skill index present');
    assert.ok(r1.manifest.pins.length >= 3, 'pins recorded (soul+agent+spec)');

    // prefix_hash + token accounting present and well-formed.
    assert.match(r1.prefix_hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(r1.manifest.prefix_hash, r1.prefix_hash);
    assert.equal(r1.manifest.token_accounting.tokenizer_hash, TOKENIZER_HASH);
    assert.equal(r1.manifest.token_accounting.basis, 'estimate');
    assert.deepEqual(r1.manifest.cache_counters, { read: null, write: null });

    // Manifest is CAS-dropped and the event ledger cites it.
    assert.ok(r1.manifest_ref.startsWith('cas://sha256:'));
    const stored = daemon.cas.getJSON(r1.manifest_ref.replace('cas://sha256:', ''));
    assert.deepEqual(stored, r1.manifest, 'manifest round-trips through CAS');
    const viewEvents = daemon.events(0).filter((e) => e.kind === 'view.compiled');
    assert.equal(viewEvents.length, 1);
    assert.equal(viewEvents[0].payload.manifest_ref, r1.manifest_ref);
    assert.equal(viewEvents[0].payload.prefix_hash, r1.prefix_hash);

    // Determinism: recompiling the same state yields identical prefix + rendering.
    const r2 = compiler.compile('task_1', { step: 1, viewspec: vs });
    assert.equal(r2.prefix_hash, r1.prefix_hash, 'prefix_hash deterministic across compiles');
    assert.deepEqual(r2.rendered, r1.rendered, 'rendered slots deterministic');
    assert.equal(r2.manifest.prefix_hash, r1.manifest.prefix_hash);

    daemon.close();
  },
};