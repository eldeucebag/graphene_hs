// T0.3 — induced torn tail: truncate to the last valid frame, emit
// graph.repaired, and prove no phantom state survives. Also covers a
// checksum-corrupted frame mid-file (everything after it is dropped).
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { encodeFrame } from '../harness/graph/events.js';
import { emptyState, applyEvents, serialize } from '../harness/graph/projections.js';

function seed(daemon, n) {
  daemon.emit('project.created', { payload: { project: 't03' } });
  for (let i = 0; i < n; i++) {
    daemon.emit('node.created', { node_id: `node_${i}`, payload: { kind: 'Task', status: 'queued' } });
  }
}

export default {
  id: 'T0.3',
  name: 'torn-tail repair with no phantom state',
  async run({ tmp }) {
    const proj = join(tmp, 'project');
    const eventsPath = join(proj, 'graph', 'events.jsonl');

    // --- healthy baseline ---
    const d1 = new GraphDaemon(proj, { projectName: 't03' }).open();
    seed(d1, 6);
    const goodCanonical = serialize(d1.state);
    const goodSeq = d1.state.seq;
    const goodSize = statSync(eventsPath).size;
    d1.close();

    // --- scenario A: partial frame at the tail (interrupted write) ---
    appendFileSync(eventsPath, Buffer.from([0x00, 0x00, 0x01, 0x00, 0x41, 0x42, 0x43])); // claims 256 bytes, delivers 3
    // --- scenario B: a full frame whose checksum was corrupted ---
    const bogus = {
      event_id: 'phantom-1', seq: goodSeq + 1, causal_parent: null,
      ts_mono: 1, ts_wall: 2, project: 't03', node_id: 'phantom',
      kind: 'node.created', payload: { kind: 'Ghost' }, refs: [],
      actor_binding_ref: null, checksum: 'f'.repeat(64),
    };
    appendFileSync(eventsPath, encodeFrame(bogus));

    // Reopen: repair must heal both. The graph.repaired event itself advances
    // seq by one — audit is a gate, so the heal is recorded, not silent.
    const d2 = new GraphDaemon(proj, { projectName: 't03' }).open();
    assert.ok(d2.log.repaired, 'repair recorded');
    assert.equal(d2.state.counters.repairs, 1, 'graph.repaired folded into state');
    assert.equal(d2.state.seq, goodSeq + 1, 'seq = last valid event + the repair event');
    assert.equal(d2.state.nodes.phantom, undefined, 'phantom node did not survive');
    assert.equal(Object.keys(d2.state.nodes).length, 6, 'only real nodes remain');

    // The repaired state (minus the repair counter) equals the healthy one.
    const repairedSeq = d2.state.seq;
    const repaired = JSON.parse(JSON.stringify(d2.state));
    repaired.counters.repairs = 0;
    repaired.counters.events -= 1; // the graph.repaired event itself
    const healthy = JSON.parse(JSON.stringify(
      applyEvents(emptyState(), readAll(eventsPath))
    ));
    // compare node/edge structure only (counters legitimately differ)
    assert.deepEqual(repaired.nodes, healthy.nodes);
    assert.deepEqual(repaired.edges, healthy.edges);
    assert.deepEqual(repaired.artifacts, healthy.artifacts);
    d2.close();

    // File was physically truncated back to validity: garbage frames gone,
    // only the repair event appended on top of the healthy log.
    const { readEventsReadOnly: rero } = await import('../harness/graph/events.js');
    const after = rero(eventsPath);
    assert.equal(after.torn, null, 'file parses cleanly after heal');
    assert.equal(after.events.length, repairedSeq, 'exactly the valid events + repair remain on disk');
    assert.ok(statSync(eventsPath).size < goodSize + 600, 'torn bytes removed from disk');

    // --- scenario C: read-only consumer reports the tear without healing ---
    const d3 = new GraphDaemon(proj, { projectName: 't03' }).open();
    d3.close();
    appendFileSync(eventsPath, Buffer.from([0xff, 0xff]));
    const { readEventsReadOnly } = await import('../harness/graph/events.js');
    const ro = readEventsReadOnly(eventsPath);
    assert.ok(ro.torn, 'read-only parse reports torn tail');
    assert.equal(ro.events.length, repairedSeq, 'read-only sees only valid frames');
    // ...and the file is untouched by the read-only path.
    assert.ok(statSync(eventsPath).size >= goodSize, 'read-only did not truncate');

    // Final heal through the writer: the tail garbage is dropped and the heal
    // itself is recorded, so seq advances by exactly one over the valid tail.
    const d4 = new GraphDaemon(proj, { projectName: 't03' }).open();
    assert.equal(d4.state.seq, repairedSeq + 1, 'healed tail + one recorded repair event');
    assert.equal(Object.keys(d4.state.nodes).length, 6, 'still no phantom state');
    d4.close();
  },
};

function readAll(path) {
  // synchronous frame read
  const buf = readFileSync(path);
  const out = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (off + 4 + len > buf.length) break;
    out.push(JSON.parse(buf.subarray(off + 4, off + 4 + len).toString('utf8')));
    off += 4 + len;
  }
  return out;
}