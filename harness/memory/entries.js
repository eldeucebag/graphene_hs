// Memory and recall (plan §13).
//
// Entries are provenance-tagged assertions: append-only, namespaced
// project/task, each with producer, task, evidence refs, scope, confidence.
// `supersedes` for corrections; staleness is a flag, not deletion. Promotion
// from task memory to project memory happens only via root curation with an
// evidence ref — never last-write-wins. Retrieval is lexical-first over the
// projection (no model calls), in four shapes: discovery / scroll / read /
// browse. Always-resident memory has a hard cap with error-on-full rather than
// silent eviction. Conflicts surface with provenance for root arbitration.
import { uuid, sha256Text, stableStringify } from '../util.js';
import { validate } from '../contracts/registry.js';
import { estimateTokens } from '../context/tokens.js';

export class MemoryError extends Error {}

// Lexical score: fraction of query terms present in the entry text.
function lexicalScore(query, entry) {
  const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return 0;
  const hay = `${entry.value} ${entry.key ?? ''} ${(entry.tags ?? []).join(' ')}`.toLowerCase();
  let hit = 0;
  for (const t of terms) if (hay.includes(t)) hit += 1;
  return hit / terms.length;
}

export class MemoryStore {
  constructor(daemon, { residentCap = 4000 } = {}) {
    this.daemon = daemon;
    this.residentCap = residentCap;
  }

  get state() { return this.daemon.state.memory; }

  // ---- proposal (task-side; not yet authoritative) ------------------------
  // A proposal is a candidate entry. It becomes authoritative only through
  // promote() by a Root node with an evidence ref.
  propose({ ns = 'task', namespace_id, key = null, value, producer, task = null, evidence_refs = [], scope = 'task', confidence = 0.5, tags = [] }) {
    if (!value || typeof value !== 'string') throw new MemoryError('memory value required');
    if (!producer) throw new MemoryError('memory proposal requires a producer');
    const id = 'mem_' + uuid();
    const draft = {
      id, ns, namespace_id: namespace_id ?? (ns === 'task' ? (task ?? producer) : namespace_id),
      key, value, producer, task, evidence_refs, scope, confidence, tags,
      supersedes: null, stale: false,
    };
    // Record the proposal as a memory entry in a pending (non-project) namespace.
    // Proposals live in state.memory too but are only promotable via promote().
    this.daemon.emit('memory.promoted', {
      payload: { entry: { ...draft, _pending: true } },
    });
    return draft;
  }

  // ---- promotion (root curation; the only path to project memory) ---------
  promote(entryId, { rootId, evidence_ref }) {
    const pending = this.state[entryId];
    if (!pending) throw new MemoryError(`no such memory entry: ${entryId}`);
    if (pending._pending !== true) throw new MemoryError(`entry ${entryId} is not a pending proposal`);

    // Root curation gate: only a Root node may promote, and only with an
    // evidence ref. No last-write-wins.
    const root = this.daemon.state.nodes[rootId];
    if (!root || root.kind !== 'Root') {
      throw new MemoryError(`promotion requires a Root node curator; ${rootId} is not Root`);
    }
    if (!evidence_ref || typeof evidence_ref !== 'string') {
      throw new MemoryError('promotion requires an evidence ref (no evidence-free promotion)');
    }

    const promoted = {
      id: entryId,
      ns: 'project',
      namespace_id: root.id,
      key: pending.key,
      value: pending.value,
      producer: pending.producer,
      task: pending.task,
      evidence_refs: [...new Set([...(pending.evidence_refs ?? []), evidence_ref])],
      scope: 'project',
      confidence: pending.confidence,
      tags: pending.tags ?? [],
      supersedes: pending.supersedes ?? null,
      stale: false,
    };
    validate('memory_entry', promoted);
    this.daemon.emit('memory.promoted', { node_id: rootId, payload: { entry: promoted } });
    return promoted;
  }

  // Correct an entry: propose a replacement that supersedes it. The old entry
  // is flagged stale (fold), never deleted.
  supersede(oldId, { rootId, evidence_ref, value, key = null, producer, confidence = 0.5, tags = [] }) {
    const old = this.state[oldId];
    if (!old) throw new MemoryError(`no such memory entry: ${oldId}`);
    const draft = this.propose({
      ns: old.ns === 'project' ? 'project' : 'task',
      namespace_id: old.namespace_id,
      key: key ?? old.key,
      value, producer: producer ?? old.producer, task: old.task,
      evidence_refs: old.evidence_refs, scope: old.scope, confidence, tags,
    });
    // link supersession
    const linked = { ...draft, supersedes: oldId };
    this.daemon.emit('memory.promoted', { payload: { entry: { ...linked, _pending: true } } });
    return this.promote(linked.id, { rootId, evidence_ref });
  }

  markStale(entryId) {
    const e = this.state[entryId];
    if (!e) throw new MemoryError(`no such memory entry: ${entryId}`);
    this.daemon.emit('memory.promoted', { payload: { entry: { ...e, stale: true } } });
  }

  // ---- resident cap (error-on-full, never silent eviction) ----------------
  residentTokens(ids) {
    return ids.reduce((s, id) => s + (this.state[id] ? estimateTokens(this.state[id].value) : 0), 0);
  }

  assertResidentFits(ids) {
    const tokens = this.residentTokens(ids);
    if (tokens > this.residentCap) {
      throw new MemoryError(`resident memory full: ${tokens} > cap ${this.residentCap} (error-on-full, no eviction)`);
    }
    return tokens;
  }

  // ---- retrieval: four lexical shapes, no model calls ---------------------
  _live(includeStale = false) {
    // Retrieval operates over promoted entries only — pending proposals are
    // not authoritative and never surface in recall shapes.
    return Object.values(this.state).filter((e) => !e._pending && (includeStale || !e.stale));
  }

  // discovery(query): rank, dedup by task lineage, bounded window around top hit.
  discovery(query, { limit = 5, includeStale = false } = {}) {
    const scored = this._live(includeStale)
      .map((e) => ({ e, score: lexicalScore(query, e) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => (b.score - a.score) || (a.e.id < b.e.id ? -1 : 1));
    // dedup by task lineage (namespace_id): keep highest-scoring per lineage
    const seen = new Set();
    const out = [];
    for (const { e, score } of scored) {
      const lineage = e.namespace_id ?? e.task ?? e.id;
      if (seen.has(lineage)) continue;
      seen.add(lineage);
      out.push({ ...e, _score: score });
      if (out.length >= limit) break;
    }
    return out;
  }

  // scroll(anchorId, window): neighbors around an anchor in insertion order
  // (the projection preserves it; the event seq lives on the event, not the
  // entry — entries stay contract-valid documents).
  scroll(anchorId, { window = 5, includeStale = false } = {}) {
    const all = this._live(includeStale);
    const idx = all.findIndex((e) => e.id === anchorId);
    if (idx < 0) return [];
    const lo = Math.max(0, idx - window);
    const hi = Math.min(all.length, idx + window + 1);
    return all.slice(lo, hi);
  }

  // read(id, head/tail): bounded view of one entry.
  read(id, { head = null, tail = null, includeStale = true } = {}) {
    const e = this.state[id];
    if (!e) return null;
    if (!includeStale && e.stale) return null;
    const lines = e.value.split('\n');
    let v = e.value;
    if (head != null) v = lines.slice(0, head).join('\n');
    else if (tail != null) v = lines.slice(-tail).join('\n');
    return { ...e, value: v, _truncated: v !== e.value };
  }

  // browse(recent): most recent entries (reverse insertion order).
  browse({ limit = 10, includeStale = false } = {}) {
    return this._live(includeStale).slice().reverse().slice(0, limit);
  }

  // ---- conflicts (surface with provenance for root arbitration) -----------
  // Two live entries with the same (ns, namespace_id, key) but different
  // values are a conflict. Never auto-resolved.
  conflicts() {
    const byKey = new Map();
    for (const e of this._live(false)) {
      if (e.key == null) continue;
      const k = `${e.ns}\u0000${e.namespace_id}\u0000${e.key}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(e);
    }
    const out = [];
    for (const [k, entries] of byKey) {
      const values = new Set(entries.map((e) => e.value));
      if (values.size > 1) {
        const [ns, namespace_id, key] = k.split('\u0000');
        out.push({ ns, namespace_id, key, entries: entries.map((e) => ({ id: e.id, value: e.value, producer: e.producer, confidence: e.confidence, evidence_refs: e.evidence_refs })) });
      }
    }
    return out;
  }
}