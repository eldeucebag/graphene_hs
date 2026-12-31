// T0.2 — snapshot + replay must reproduce projected state byte-identically.
// Builds a nontrivial event sequence (nodes, edges, drops, messages, leases,
// budget, status transitions), snapshots mid-stream, continues, then rebuilds
// from the snapshot alone and compares canonical serializations.
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { emptyState, applyEvents, serialize, verifySnapshot } from '../harness/graph/projections.js';
import { readEventsReadOnly } from '../harness/graph/events.js';

function seed(daemon) {
  daemon.emit('project.created', { payload: { project: 't02', root: daemon.projectRoot } });
  daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running' } });
  daemon.emit('node.created', {
    node_id: 'task_1',
    payload: { kind: 'Task', parent: 'root_1', status: 'queued', spec: { id: 'task_1', goal: 'fix pagination' } },
  });
  daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_1', edge_kind: 'owns' } });
  const drop = daemon.drop(Buffer.from('{"result":"ok"}\n'), { producer: 'task_1', schema: 'task_report', task: 'task_1' });
  daemon.emit('message.appended', {
    node_id: 'task_1',
    payload: { id: 'msg_1', node: 'task_1', step: 1, role: 'assistant', body_ref: `drop://sha256:${drop.hash}`, tokens: 42, compacted: 0 },
  });
  daemon.emit('budget.spent', {
    node_id: 'task_1',
    payload: { spend: { tokens: 42, tool_calls: 1 }, usage: { node: 'task_1', binding_ref: 'b1', backend: 'container', task_kind: 'dev', tokens_in: 30, tokens_out: 12, tool_calls: 1, wall_ms: 120 } },
  });
  daemon.emit('node.status', { node_id: 'task_1', payload: { status: 'running' } });
}

export default {
  id: 'T0.2',
  name: 'snapshot + replay byte-identical',
  async run({ tmp }) {
    const proj = join(tmp, 'project');
    const d1 = new GraphDaemon(proj, { projectName: 't02' }).open();
    seed(d1);
    const snap = d1.snapshot();
    assert.ok(existsSync(snap.path), 'snapshot file written');

    // Continue past the snapshot.
    seedcontinued(d1);
    const liveCanonical = serialize(d1.state);
    const liveSeq = d1.state.seq;
    d1.close();

    // Reopen cold: open() loads the snapshot then replays the tail.
    const d2 = new GraphDaemon(proj, { projectName: 't02' }).open();
    assert.equal(d2.state.seq, liveSeq, 'replayed to same seq');
    assert.equal(serialize(d2.state), liveCanonical, 'projection byte-identical after snapshot+replay');

    // Independent check: full replay from zero (no snapshot) must also match.
    const { events } = readEventsReadOnly(join(proj, 'graph', 'events.jsonl'));
    const fromZero = applyEvents(emptyState(), events);
    assert.equal(serialize(fromZero), liveCanonical, 'cold full replay matches too');

    // Snapshot doc self-checksum verifies.
    const doc = JSON.parse(readFileSync(snap.path, 'utf8'));
    assert.ok(verifySnapshot(doc).ok, 'snapshot checksum valid');

    // verifyReplay against the stored snapshot.
    const v = d2.verifyReplay(doc);
    assert.ok(v.ok, 'daemon.verifyReplay ok');
    d2.close();
  },
};

function seedcontinued(daemon) {
  daemon.emit('node.created', { node_id: 'task_2', payload: { kind: 'Task', parent: 'root_1', status: 'queued' } });
  daemon.emit('edge.created', { payload: { src: 'task_1', dst: 'task_2', edge_kind: 'depends_on' } });
  daemon.emit('lease.granted', { payload: { id: 'lease_1', resource: 'gpu:0', holder: 'task_2', ttl_ms: 300000, inventory_ref: null } });
  daemon.emit('node.status', { node_id: 'task_2', payload: { status: 'running' } });
  daemon.emit('mutation.committed', { node_id: 'root_1', payload: { note: 'integration merge' } });
}