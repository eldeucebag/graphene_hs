// Leases — exclusive holds on non-isolable resources (plan §11.3, §11.3 T6.2).
// Grant/release with conflict detection, inventory grounding (T0.5), and TTL
// reaping. Exclusion invariant (T6.2): two holders never both hold the same
// resource; an expired lease is reaped by sweep() and becomes re-leasable.
import { uuid } from '../util.js';
import { parseCasRef } from '../graph/cas.js';

export class LeaseError extends Error {}

export class LeaseManager {
  constructor(daemon, { ttlMs = 300000 } = {}) {
    this.daemon = daemon;
    this.ttlMs = ttlMs;
  }

  // A lease is expired when granted_ts + ttl_ms has passed (wall clock).
  isExpired(l, now = Date.now()) {
    if (l.released_seq !== null) return true;
    const ts = l.granted_ts ?? 0;
    const ttl = l.ttl_ms ?? this.ttlMs;
    return ts + ttl < now;
  }

  activeLeases(now = Date.now()) {
    return Object.values(this.daemon.state.leases).filter((l) => !this.isExpired(l, now));
  }

  // Reap expired leases: emit lease.released so the resource frees up.
  sweep(now = Date.now()) {
    const reaped = [];
    for (const l of Object.values(this.daemon.state.leases)) {
      if (l.released_seq === null && this.isExpired(l, now)) {
        this.daemon.emit('lease.released', { node_id: l.holder, payload: { id: l.id, reason: 'ttl_expired' } });
        reaped.push(l.id);
      }
    }
    return reaped;
  }

  // Latest inventory receipt recorded in the graph, or null.
  latestInventory() {
    const invEvents = this.daemon.log.readAll(0).filter((e) => e.kind === 'inventory.recorded');
    if (!invEvents.length) return null;
    const last = invEvents[invEvents.length - 1];
    const hash = parseCasRef(last.refs[0] ?? '');
    if (!hash) return null;
    const doc = this.daemon.cas.getJSON(hash);
    return doc ? { hash, doc, event: last } : null;
  }

  // resource: string; gpu resources match /^gpu(:|$)/.
  request({ resource, holder, ttl_ms = this.ttlMs, id = null, now = Date.now() }) {
    if (!resource || !holder) throw new LeaseError('resource and holder required');

    // Exclusion (T6.2): no two active (non-expired) leases on the same resource.
    const conflict = this.activeLeases(now).find((l) => l.resource === resource);
    if (conflict) {
      throw new LeaseError(`resource ${resource} already held by ${conflict.holder} (lease ${conflict.id})`);
    }

    // T0.5 grounding: GPU leases must trace to an inventory receipt.
    let inventoryRef = null;
    const isGpu = /^gpu(:|$)/.test(resource);
    if (isGpu) {
      const inv = this.latestInventory();
      if (!inv) {
        throw new LeaseError(`gpu lease for ${resource} refused: no inventory.recorded receipt in graph`);
      }
      if (!Array.isArray(inv.doc.gpus) || inv.doc.gpus.length === 0) {
        throw new LeaseError(`gpu lease for ${resource} refused: inventory receipt lists no GPUs`);
      }
      inventoryRef = `cas://sha256:${inv.hash}`;
    }

    const leaseId = id ?? ('lease_' + uuid());
    const ev = this.daemon.emit('lease.granted', {
      node_id: holder,
      payload: { id: leaseId, resource, holder, ttl_ms, granted_ts: now, inventory_ref: inventoryRef },
      refs: inventoryRef ? [inventoryRef] : [],
    });
    return { id: leaseId, resource, holder, ttl_ms, granted_ts: now, inventory_ref: inventoryRef, event: ev };
  }

  release(leaseId) {
    const l = this.daemon.state.leases[leaseId];
    if (!l) throw new LeaseError(`no such lease: ${leaseId}`);
    if (l.released_seq !== null) throw new LeaseError(`lease ${leaseId} already released`);
    return this.daemon.emit('lease.released', {
      node_id: l.holder,
      payload: { id: leaseId },
    });
  }
}