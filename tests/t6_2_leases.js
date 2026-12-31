// T6.2 — lease exclusion. Concurrent claims on one resource never both hold;
// a released or TTL-expired lease frees the resource for re-lease.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { LeaseManager, LeaseError } from '../harness/broker/leases.js';
import { seedNode } from './fixtures/context.js';

export default {
  id: 'T6.2',
  name: 'lease exclusion + TTL reaping',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't62' }).open();
    seedNode(daemon, { nodeId: 'task_a', spec: null });
    seedNode(daemon, { nodeId: 'task_b', spec: null });
    const lm = new LeaseManager(daemon, { ttlMs: 1000 });
    const T0 = 1_000_000;

    // --- exclusion: a held resource cannot be granted to another holder ---
    const a = lm.request({ resource: 'db:postgres', holder: 'task_a', now: T0 });
    assert.throws(
      () => lm.request({ resource: 'db:postgres', holder: 'task_b', now: T0 + 1 }),
      LeaseError,
      'second holder refused while lease active',
    );
    // a different resource is unaffected
    const s = lm.request({ resource: 'port:5432', holder: 'task_b', now: T0 + 1 });
    assert.ok(s.id);
    // only one active lease on db:postgres
    const holders = lm.activeLeases(T0 + 2).filter((l) => l.resource === 'db:postgres');
    assert.equal(holders.length, 1, 'exactly one holder at a time');
    assert.equal(holders[0].holder, 'task_a');

    // --- release frees the resource ---
    lm.release(a.id);
    const b = lm.request({ resource: 'db:postgres', holder: 'task_b', now: T0 + 3 });
    assert.ok(b.id, 'resource re-leasable after release');
    assert.equal(b.holder, 'task_b');

    // --- TTL expiry: an un-released but expired lease is reaped by sweep ---
    const c = lm.request({ resource: 'engine:binary', holder: 'task_a', ttl_ms: 1000, now: T0 + 10 });
    // not yet expired
    assert.equal(lm.isExpired(daemon.state.leases[c.id], T0 + 500), false, 'not expired within TTL');
    // expired: activeLeases(now) excludes it, so a new claim succeeds without sweep
    const d = lm.request({ resource: 'engine:binary', holder: 'task_b', ttl_ms: 1000, now: T0 + 5000 });
    assert.ok(d.id, 'expired lease does not block a new claim');
    // sweep reaps the expired lease (ledgered)
    const reaped = lm.sweep(T0 + 5000);
    assert.ok(reaped.includes(c.id), 'sweep reaped the expired lease');
    assert.equal(daemon.state.leases[c.id].released_seq !== null, true, 'reaped lease marked released');

    // --- double release is refused (fresh, non-expired lease; b was reaped above) ---
    const e = lm.request({ resource: 'port:9999', holder: 'task_a', ttl_ms: 1_000_000, now: T0 + 6000 });
    lm.release(e.id);
    assert.throws(() => lm.release(e.id), LeaseError, 'double release refused');

    daemon.close();
  },
};