// T4.4 — memory provenance and gated promotion. Every promoted entry carries
// producer + evidence refs + scope + confidence (schema-validated). Promotion
// to project memory requires a Root curator and an evidence ref — never
// last-write-wins, never evidence-free. Corrections supersede (old entry
// flagged stale, not deleted). Conflicts surface with provenance. Resident cap
// is error-on-full, never silent eviction.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { MemoryStore, MemoryError } from '../harness/memory/entries.js';
import { validate } from '../harness/contracts/registry.js';
import { seedNode } from './fixtures/context.js';

function seedOrg(daemon) {
  daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running' } });
  daemon.emit('node.created', { node_id: 'task_1', payload: { kind: 'Task', parent: 'root_1', status: 'running' } });
  daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_1', edge_kind: 'owns' } });
}

export default {
  id: 'T4.4',
  name: 'memory provenance + root-gated promotion',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't44' }).open();
    seedOrg(daemon);
    const mem = new MemoryStore(daemon, { residentCap: 10_000 });
    const evidence = daemon.drop(Buffer.from('evidence: measured pass rate 0.97\n'), { producer: 'task_1', schema: 'evidence' });
    const evRef = `drop://sha256:${evidence.hash}`;

    // --- propose (task-side, pending) ---
    const draft = mem.propose({
      ns: 'task', namespace_id: 'task_1', key: 'pagination.base',
      value: 'pagination index is 1-based', producer: 'task_1', task: 'task_1',
      evidence_refs: [evRef], confidence: 0.8,
    });
    assert.ok(draft.id.startsWith('mem_'));
    assert.equal(daemon.state.memory[draft.id]._pending, true, 'proposal is pending, not authoritative');
    // pending proposals do not surface in retrieval
    assert.equal(mem.browse({ limit: 10 }).length, 0, 'pending proposal not in browse');

    // --- promotion requires a Root curator ---
    assert.throws(() => mem.promote(draft.id, { rootId: 'task_1', evidence_ref: evRef }), MemoryError,
      'non-Root promotion refused');
    // --- promotion requires an evidence ref ---
    assert.throws(() => mem.promote(draft.id, { rootId: 'root_1' }), MemoryError,
      'evidence-free promotion refused');

    // --- valid promotion ---
    const promoted = mem.promote(draft.id, { rootId: 'root_1', evidence_ref: evRef });
    assert.equal(promoted.ns, 'project');
    assert.equal(promoted.scope, 'project');
    validate('memory_entry', promoted);                       // schema-valid
    assert.ok(promoted.evidence_refs.length >= 1, 'evidence ref attached');
    assert.equal(promoted.producer, 'task_1', 'provenance: producer preserved');
    assert.equal(daemon.state.memory[draft.id].stale, false);
    // now authoritative + retrievable
    assert.ok(mem.browse({ limit: 10 }).some((e) => e.id === draft.id), 'promoted entry surfaces in browse');

    // --- every promoted entry carries full provenance ---
    for (const e of Object.values(daemon.state.memory)) {
      if (e._pending) continue;
      assert.ok(e.producer, 'producer present');
      assert.ok(Array.isArray(e.evidence_refs) && e.evidence_refs.length >= 1, 'evidence_refs present');
      assert.ok(typeof e.confidence === 'number', 'confidence present');
      validate('memory_entry', e);
    }

    // --- correction supersedes (append-only; old flagged stale, not deleted) ---
    const corrected = mem.supersede(draft.id, {
      rootId: 'root_1', evidence_ref: evRef,
      value: 'pagination index is 0-based (corrected)', producer: 'task_1', confidence: 0.95,
    });
    assert.equal(corrected.supersedes, draft.id);
    assert.equal(daemon.state.memory[draft.id].stale, true, 'superseded entry flagged stale');
    assert.ok(daemon.state.memory[draft.id], 'superseded entry still present (append-only, never deleted)');
    assert.equal(daemon.state.memory[corrected.id].stale, false);
    // retrieval excludes stale by default
    assert.ok(!mem.browse({ limit: 10 }).some((e) => e.id === draft.id), 'stale entry excluded from browse');
    assert.ok(mem.browse({ limit: 10, includeStale: true }).some((e) => e.id === draft.id), 'stale visible when requested');

    // --- conflicts surface with provenance, never auto-resolved ---
    const a = mem.propose({ ns: 'project', namespace_id: 'root_1', key: 'cache.ttl', value: 'ttl=60s', producer: 'task_1', evidence_refs: [evRef], confidence: 0.5 });
    const b = mem.propose({ ns: 'project', namespace_id: 'root_1', key: 'cache.ttl', value: 'ttl=300s', producer: 'task_1', evidence_refs: [evRef], confidence: 0.6 });
    mem.promote(a.id, { rootId: 'root_1', evidence_ref: evRef });
    mem.promote(b.id, { rootId: 'root_1', evidence_ref: evRef });
    const conflicts = mem.conflicts();
    const ttlConflict = conflicts.find((c) => c.key === 'cache.ttl');
    assert.ok(ttlConflict, 'conflicting ttl surfaced');
    assert.equal(ttlConflict.entries.length, 2);
    assert.ok(ttlConflict.entries.every((e) => e.producer && e.evidence_refs), 'conflict carries provenance');

    // --- resident cap: error-on-full, never silent eviction ---
    const tight = new MemoryStore(daemon, { residentCap: 10 });
    const big = mem.propose({ ns: 'project', namespace_id: 'root_1', key: 'big', value: 'x'.repeat(400), producer: 'task_1', evidence_refs: [evRef] });
    mem.promote(big.id, { rootId: 'root_1', evidence_ref: evRef });
    assert.throws(() => tight.assertResidentFits([big.id]), MemoryError, 'resident cap errors on full');
    assert.ok(daemon.state.memory[big.id], 'cap did not evict the entry');

    // --- four recall shapes work over promoted entries ---
    const alphaDraft = mem.propose({ ns: 'project', namespace_id: 'root_1', key: 'k1', value: 'alpha beta gamma', producer: 'task_1', evidence_refs: [evRef], tags: ['t'] });
    mem.promote(alphaDraft.id, { rootId: 'root_1', evidence_ref: evRef });
    const disc = mem.discovery('alpha');
    assert.ok(disc.length >= 1 && disc[0].value.includes('alpha'), 'discovery ranks by lexical match');
    const anchor = disc[0].id;
    const scrolled = mem.scroll(anchor, { window: 2 });
    assert.ok(scrolled.some((e) => e.id === anchor), 'scroll includes anchor');
    const read = mem.read(anchor, { head: 1 });
    assert.ok(read && typeof read.value === 'string', 'read returns a bounded view');

    daemon.close();
  },
};