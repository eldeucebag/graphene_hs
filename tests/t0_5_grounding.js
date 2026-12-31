// T0.5 — inventory grounding. Every GPU lease decision must trace to a
// field of a recorded inventory receipt. Negative path: GPU lease refused
// when no inventory exists or the receipt lists no GPUs. Positive path:
// grant carries inventory_ref that resolves in CAS and names a real GPU.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { LeaseManager, LeaseError } from '../harness/broker/leases.js';
import { recordInventory } from '../harness/observe/inventory.js';
import { validate } from '../harness/contracts/registry.js';
import { parseCasRef } from '../harness/graph/cas.js';

export default {
  id: 'T0.5',
  name: 'inventory receipt grounds GPU lease decisions',
  async run({ tmp, configHash }) {
    const proj = join(tmp, 'project');
    const d = new GraphDaemon(proj, { projectName: 't05' }).open();
    const leases = new LeaseManager(d);

    // --- probe produces a schema-valid receipt ---
    const { receipt, hash, event } = recordInventory(d, { configHash });
    validate('inventory_receipt', receipt);
    assert.ok(receipt.host.cpus >= 1, 'probe saw CPUs');
    assert.ok(Array.isArray(receipt.gpus), 'gpus is an array');
    assert.ok(event.refs.length === 1 && parseCasRef(event.refs[0]) === hash, 'event refs resolve to CAS');
    assert.deepEqual(d.cas.getJSON(hash), receipt, 'CAS round-trip of receipt');

    // --- negative: GPU lease without any inventory in the graph ---
    const proj2 = join(tmp, 'noinv');
    const d2 = new GraphDaemon(proj2, { projectName: 't05b' }).open();
    const leases2 = new LeaseManager(d2);
    assert.throws(() => leases2.request({ resource: 'gpu:0', holder: 'task_x' }), LeaseError,
      'gpu lease refused with no inventory receipt');

    // --- negative: inventory exists but lists zero GPUs ---
    // (simulate a GPU-less host by injecting a synthetic receipt directly)
    const synthetic = {
      ...receipt,
      receipt_id: 'inv_synthetic_nogpu',
      gpus: [],
    };
    const synDrop = d2.drop(Buffer.from(JSON.stringify(synthetic)), { schema: 'inventory_receipt' });
    d2.emit('inventory.recorded', {
      payload: { receipt_id: synthetic.receipt_id, hash: synDrop.hash },
      refs: [`cas://sha256:${synDrop.hash}`],
    });
    assert.throws(() => leases2.request({ resource: 'gpu:0', holder: 'task_x' }), LeaseError,
      'gpu lease refused when receipt lists no GPUs');
    d2.close();

    // --- positive: grant is grounded on the real receipt ---
    // (skip on a GPU-less host rather than fail — grounding is the invariant,
    //  not hardware presence)
    if (receipt.gpus.length === 0) {
      d.close();
      return;
    }
    const grant = leases.request({ resource: 'gpu:0', holder: 'task_1' });
    assert.ok(grant.inventory_ref, 'grant carries inventory_ref');
    const invHash = parseCasRef(grant.inventory_ref);
    assert.equal(invHash, hash, 'grant traces to the recorded receipt');
    const grounded = d.cas.getJSON(invHash);
    assert.ok(grounded.gpus.length > 0, 'receipt field backing the decision is non-empty');
    assert.equal(grounded.receipt_id, receipt.receipt_id, 'receipt identity matches');

    // grant event itself carries the ref
    const grantEv = d.log.readAll(0).find((e) => e.kind === 'lease.granted');
    assert.ok(grantEv.refs.includes(grant.inventory_ref), 'ledger event cites grounding ref');

    // --- exclusion: same resource cannot be held twice ---
    assert.throws(() => leases.request({ resource: 'gpu:0', holder: 'task_2' }), LeaseError,
      'second holder refused while lease active');

    // --- non-GPU resource needs no grounding ---
    const other = leases.request({ resource: 'port:8067', holder: 'task_web' });
    assert.equal(other.inventory_ref, null, 'non-gpu lease ungrounded by design');

    // --- release frees the resource ---
    leases.release(grant.id);
    const regrant = leases.request({ resource: 'gpu:0', holder: 'task_3' });
    assert.ok(regrant.id && regrant.id !== grant.id, 'resource re-leasable after release');

    d.close();
  },
};