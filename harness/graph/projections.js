// Pure fold: events -> projected state (plan §3.1). The projection is a pure
// function of the event sequence; snapshot + replay must reproduce state
// byte-identically (T0.2). No side effects, no I/O, no Date.now(), no rng.
import { stableStringify } from '../util.js';

export function emptyState() {
  return {
    seq: 0,
    project: null,
    nodes: {},        // id -> node
    edges: [],        // {src,dst,kind,seq,attrs}
    artifacts: {},    // hash -> {hash,producer,task,schema,bytes,seq}
    messages: {},     // id -> message row
    leases: {},       // id -> lease row
    usage: [],        // usage rows
    assets: {},       // asset_id -> {version_hash, manifest, seq} (latest registered)
    proposals: {},    // proposal_id -> learning-gate proposal doc (M7)
    asset_status: {}, // asset_id -> {version_hash, status, seq, reason, signal} (lifecycle overlay)
    approvals: {},    // approval_id -> staged-write approval doc (TOCTOU guard)
    summaries: {},    // node_id -> latest compaction summary doc
    memory: {},       // memory_id -> entry (append-only; staleness is a flag)
    counters: { events: 0, unfolded: 0, repairs: 0 },
  };
}

function nodeOf(state, id) {
  return id && state.nodes[id] ? state.nodes[id] : null;
}

export function applyEvent(state, ev) {
  const p = ev.payload || {};
  state.seq = Math.max(state.seq, ev.seq || 0);
  state.counters.events += 1;

  switch (ev.kind) {
    case 'project.created': {
      state.project = p.project ?? ev.project ?? null;
      break;
    }
    case 'node.created': {
      const id = ev.node_id || p.node_id;
      if (!id) throw new Error('node.created requires node_id');
      if (state.nodes[id]) throw new Error('duplicate node.created for ' + id);
      state.nodes[id] = {
        id,
        kind: p.kind ?? 'unknown',
        project: p.project ?? state.project,
        parent: p.parent ?? null,
        status: p.status ?? 'queued',
        binding_ref: p.binding_ref ?? null,
        backend_ref: p.backend_ref ?? null,
        workspace_ref: p.workspace_ref ?? null,
        view_spec_ref: p.view_spec_ref ?? null,
        spec: p.spec ?? null,
        created_seq: ev.seq,
        heartbeat: ev.ts_wall ?? null,
        counters: {},
        pins: Array.isArray(p.pins) ? p.pins.slice() : [],
        active_attaches: [],
        inbox: [],
      };
      break;
    }
    case 'node.status': {
      const n = nodeOf(state, ev.node_id || p.node_id);
      if (n) {
        if (p.status) n.status = p.status;
        n.heartbeat = ev.ts_wall ?? n.heartbeat;
      }
      break;
    }
    case 'edge.created': {
      const src = p.src ?? ev.node_id;
      const dst = p.dst;
      const kind = p.edge_kind ?? p.kind;
      if (!src || !dst || !kind) throw new Error('edge.created requires src,dst,kind');
      // Deterministic: keep insertion order == event seq order; dedupe on full key.
      const dup = state.edges.some((e) => e.src === src && e.dst === dst && e.kind === kind && e.seq === ev.seq);
      if (!dup) state.edges.push({ src, dst, kind, seq: ev.seq, attrs: p.attrs ?? {} });
      break;
    }
    case 'drop.written': {
      const hash = p.hash;
      if (!hash) throw new Error('drop.written requires payload.hash');
      if (!state.artifacts[hash]) {
        state.artifacts[hash] = {
          hash,
          producer: p.producer ?? null,
          task: p.task ?? null,
          schema: p.schema ?? null,
          bytes: p.bytes ?? 0,
          event_seq: ev.seq,
        };
      }
      break;
    }
    case 'message.appended': {
      const id = p.id;
      if (!id) throw new Error('message.appended requires payload.id');
      state.messages[id] = {
        id,
        node: p.node ?? ev.node_id,
        step: p.step ?? null,
        role: p.role ?? null,
        body_ref: p.body_ref ?? null,
        tokens: p.tokens ?? 0,
        compacted: p.compacted ?? 0,
        seq: ev.seq,
      };
      break;
    }
    case 'lease.granted': {
      const id = p.id;
      if (!id) throw new Error('lease.granted requires payload.id');
      state.leases[p.id] = {
        id,
        resource: p.resource ?? null,
        holder: p.holder ?? null,
        ttl_ms: p.ttl_ms ?? null,
        granted_ts: p.granted_ts ?? null,
        granted_seq: ev.seq,
        released_seq: null,
        inventory_ref: p.inventory_ref ?? null,
      };
      break;
    }
    case 'lease.released': {
      const l = state.leases[p.id];
      if (l) { l.released_seq = ev.seq; l.status = 'released'; }
      break;
    }
    case 'budget.spent': {
      const n = nodeOf(state, ev.node_id || p.node_id);
      if (n) {
        for (const [k, v] of Object.entries(p.spend ?? {})) {
          n.counters[k] = (n.counters[k] || 0) + v;
        }
        n.heartbeat = ev.ts_wall ?? n.heartbeat;
      }
      if (p.usage) state.usage.push({ ...p.usage, seq: ev.seq });
      break;
    }
    case 'graph.repaired': {
      state.counters.repairs += 1;
      break;
    }
    case 'asset.registered': {
      const aid = p.asset_id;
      if (!aid) throw new Error('asset.registered requires payload.asset_id');
      // Latest registered version wins; lineage via manifest.supersedes.
      state.assets[aid] = {
        version_hash: p.version_hash,
        manifest: p.manifest,
        body_ref: p.body_ref ?? null,
        seq: ev.seq,
      };
      break;
    }
    case 'asset.attached': {
      const n = nodeOf(state, ev.node_id || p.node_id);
      if (n) {
        n.active_attaches.push({
          asset_id: p.asset_id,
          version_hash: p.version_hash,
          reason: p.reason ?? null,
          step: p.step ?? null,
          with_body: p.with_body ?? false,
          manifest_hash: p.manifest_hash ?? null,
          seq: ev.seq,
        });
      }
      break;
    }
    case 'asset.detached': {
      const n = nodeOf(state, ev.node_id || p.node_id);
      if (n) {
        const idx = [...n.active_attaches].reverse()
          .findIndex((a) => a.asset_id === p.asset_id);
        if (idx >= 0) {
          const real = n.active_attaches.length - 1 - idx;
          n.active_attaches.splice(real, 1);
        }
      }
      break;
    }
    case 'compact.done': {
      // Mark dropped messages compacted; record the summary chain head.
      for (const id of (p.dropped_message_ids ?? [])) {
        if (state.messages[id]) state.messages[id].compacted = 1;
      }
      if (p.summary) state.summaries[ev.node_id || p.node_id] = p.summary;
      break;
    }
    case 'tool.denied': {
      state.counters.tool_denied = (state.counters.tool_denied || 0) + 1;
      break;
    }
    case 'sandbox.pool_decided': {
      state.last_pool_decision = {
        startup_ms: p.startup_ms ?? null,
        fuel_overhead_ms: p.fuel_overhead_ms ?? null,
        pool_size: p.pool_size ?? null,
        decision: p.decision ?? null,
        seq: ev.seq,
      };
      break;
    }
    case 'memory.promoted': {
      // Append-only: entries are never deleted. A promotion that supersedes an
      // earlier entry flags the earlier one stale rather than removing it (§13).
      const e = p.entry;
      if (!e || !e.id) throw new Error('memory.promoted requires payload.entry');
      // Store the entry document exactly as authored — it must stay
      // contract-valid. Ordering for retrieval comes from insertion order;
      // the event seq lives on the event, not the entry.
      state.memory[e.id] = { ...e };
      if (e.supersedes && state.memory[e.supersedes]) {
        state.memory[e.supersedes] = { ...state.memory[e.supersedes], stale: true };
      }
      break;
    }
    case 'inbox.consumed': {
      const n = nodeOf(state, ev.node_id || p.node_id);
      if (n && Array.isArray(n.inbox)) {
        const item = n.inbox.find((u) => u.id === p.id);
        if (item) item.consumed = true;
      }
      break;
    }
    case 'update.delivered': {
      const n = nodeOf(state, p.to_node ?? ev.node_id);
      if (n) {
        n.inbox.push({
          id: p.id,
          from: p.from_node ?? null,
          type: p.type ?? 'status',
          kind: p.kind ?? 'update',
          summary: p.summary ?? '',
          // §0.4: every inbox message carries its verification receipt set.
          receipts: p.receipts ?? [],
          result: p.result ?? null,
          actionable: p.actionable !== false,
          consumed: false,
          seq: ev.seq,
        });
      }
      break;
    }
    case 'proposal.created': {
      const pid = p.proposal_id;
      if (!pid) throw new Error('proposal.created requires payload.proposal_id');
      state.proposals[pid] = { ...p, seq: ev.seq };
      break;
    }
    case 'mutation.committed': {
      // Known mutation types fold into dedicated state; unknown types (e.g.
      // arbitration) keep the default unfolded-counter behavior.
      const t = p.type;
      if (t === 'asset_status' && p.asset_id) {
        state.asset_status[p.asset_id] = {
          version_hash: p.version_hash ?? null, status: p.to ?? null,
          seq: ev.seq, reason: p.reason ?? null, signal: p.signal ?? null,
        };
      } else if (t === 'approval_staged' && p.approval?.approval_id) {
        state.approvals[p.approval.approval_id] = { ...p.approval, seq: ev.seq };
      } else if ((t === 'approval_applied' || t === 'approval_rejected_stale') && p.approval_id) {
        const a = state.approvals[p.approval_id];
        if (a) a.status = t === 'approval_applied' ? 'applied' : 'rejected_stale';
      } else if (t === 'proposal_curated' && p.proposal_id) {
        const pr = state.proposals[p.proposal_id];
        if (pr) {
          pr.status = p.decision === 'publish' ? 'published' : p.decision === 'merge' ? 'merged' : 'rejected';
          pr.decision = p.decision;
        }
      } else {
        state.counters.unfolded += 1;
      }
      break;
    }
    default:
      state.counters.unfolded += 1;
      break;
  }
  return state;
}

export function applyEvents(state, events) {
  for (const ev of events) applyEvent(state, ev);
  return state;
}

export function serialize(state) {
  return stableStringify(state);
}

// Snapshot helpers ----------------------------------------------------------

export function snapshotDoc(state) {
  const body = { snapshot_seq: state.seq, state };
  return { ...body, checksum: stableStringify({ snapshot_seq: state.seq, state }) };
}

export function makeSnapshot(state) {
  const doc = snapshotDoc(state);
  return { seq: state.seq, doc, canonical: stableStringify(doc) };
}

export function verifySnapshot(doc) {
  const { checksum, ...rest } = doc;
  const expect = stableStringify(rest);
  // checksum was computed over {snapshot_seq,state}; recompute the same way
  const recomputed = stableStringify({ snapshot_seq: doc.snapshot_seq, state: doc.state });
  return { ok: recomputed === checksum, expect, got: checksum };
}