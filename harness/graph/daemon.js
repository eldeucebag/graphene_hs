// GraphDaemon — the single writer. Owns the EventLog fd, the projected state,
// and the SQLite mirror. Everything else (CLI, web, brokers) goes through it.
//
// Open protocol:
//   1. EventLog.open() — heals torn tail if any, records `repaired`.
//   2. Load latest snapshot (if any) and replay events after its seq.
//   3. Mirror: incremental catch-up from mirrored_seq, or full rebuild when
//      the mirror is behind the snapshot in a way that can't be replayed.
//   4. If a repair happened, emit `graph.repaired` (invariant: audit is a gate).
import { existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventLog, readEventsReadOnly } from './events.js';
import { CAS } from './cas.js';
import { emptyState, applyEvent, applyEvents, serialize, makeSnapshot, verifySnapshot } from './projections.js';
import { Mirror } from './mirror.js';

const SNAPSHOT_PREFIX = 'snapshot.';

function snapshotPath(dir, seq) {
  return join(dir, `${SNAPSHOT_PREFIX}${String(seq).padStart(12, '0')}.json`);
}

function latestSnapshot(graphDir) {
  if (!existsSync(graphDir)) return null;
  const files = readdirSync(graphDir)
    .filter((f) => f.startsWith(SNAPSHOT_PREFIX) && f.endsWith('.json'))
    .sort();
  if (!files.length) return null;
  const last = files[files.length - 1];
  try {
    const doc = JSON.parse(readFileSync(join(graphDir, last), 'utf8'));
    const v = verifySnapshot(doc);
    if (!v.ok) return { corrupt: true, path: join(graphDir, last), detail: v };
    return { doc, path: join(graphDir, last) };
  } catch (e) {
    return { corrupt: true, path: join(graphDir, last), error: String(e) };
  }
}

export class GraphDaemon {
  constructor(projectRoot, { projectName = 'graphene', fsyncBatch = 32, jitter = [20, 150] } = {}) {
    this.projectRoot = projectRoot;
    this.projectName = projectName;
    this.graphDir = join(projectRoot, 'graph');
    this.eventsPath = join(this.graphDir, 'events.jsonl');
    mkdirSync(this.graphDir, { recursive: true });

    this.log = new EventLog(this.eventsPath, { project: projectName, fsyncBatch });
    this.cas = new CAS(join(projectRoot, 'blobs'));
    this.state = emptyState();
    this.mirror = new Mirror(join(this.graphDir, 'index.sqlite'), { jitter });
    this.repairEvent = null;
  }

  open() {
    this.log.open({ repair: true });
    this.mirror.open();

    const snap = latestSnapshot(this.graphDir);
    let startSeq = 0;
    if (snap && snap.doc) {
      // Snapshot migration: snapshots written before later milestones lack
      // the state maps those milestones added to emptyState() (assets,
      // proposals, memory, ...). Merge defaults in — missing keys
      // initialize, existing replayed data is untouched.
      this.state = { ...emptyState(), ...snap.doc.state };
      startSeq = snap.doc.snapshot_seq;
      // Re-fold from the snapshot seq onward (inclusive of nothing already folded).
      applyEvents(this.state, this.log.readAll(startSeq + 1));
    } else {
      if (snap && snap.corrupt) {
        // Corrupt snapshot: fall back to full replay from zero.
        this.state = emptyState();
        applyEvents(this.state, this.log.readAll(0));
      } else {
        applyEvents(this.state, this.log.readAll(0));
      }
    }

    // Mirror catch-up / rebuild.
    const mirrored = this.mirror.mirroredSeq();
    if (mirrored < this.state.seq) {
      // Rebuild is the safe path when the mirror predates the snapshot or is
      // simply behind; incremental apply is used when it's a clean tail.
      if (mirrored === 0 || mirrored <= startSeq) {
        this.mirror.rebuild(this.log.readAll(0));
      } else {
        this.mirror.applyEvents(this.log.readAll(mirrored + 1));
      }
    }

    if (this.log.repaired) {
      const ev = this.emit('graph.repaired', {
        node_id: null,
        payload: {
          truncated_bytes: this.log.repaired.truncated_bytes,
          why: this.log.repaired.why,
          kept_events: this.log.repaired.kept_events,
        },
      });
      this.repairEvent = ev;
    }

    return this;
  }

  // Single append path. Applies the fold, mirrors the event, fsyncs per batch.
  emit(kind, { node_id = null, payload = {}, refs = [], actor_binding_ref = null } = {}) {
    const ev = this.log.append({ kind, node_id, payload, refs, actor_binding_ref });
    applyEvent(this.state, ev);
    this.mirror.applyEvents([ev]);
    return ev;
  }

  // CAS drop + ledger event in one step (ledger commit precedes mutation is
  // satisfied at the artifact level: the drop is written to CAS first, then
  // the event records it; readers only trust the event once CAS resolves).
  drop(buf, { producer = null, task = null, schema = null } = {}) {
    const { hash, bytes } = this.cas.put(buf);
    const ev = this.emit('drop.written', {
      node_id: null,
      payload: { hash, bytes, producer, task, schema },
      refs: [`cas://sha256:${hash}`],
    });
    return { hash, bytes, event: ev };
  }

  snapshot() {
    const { seq, doc, canonical } = makeSnapshot(this.state);
    const p = snapshotPath(this.graphDir, seq);
    const tmp = p + '.tmp';
    writeFileSync(tmp, canonical);
    writeFileSync(p, canonical); // rename not required for M0; tmp kept for crash-safety study
    return { seq, path: p, bytes: Buffer.byteLength(canonical) };
  }

  // T0.2: rebuild state purely from a snapshot + event replay, then compare
  // against the live projection. Both must serialize byte-identically.
  verifyReplay(snapshotDoc) {
    const base = structuredClone(snapshotDoc.state);
    applyEvents(base, this.log.readAll(snapshotDoc.snapshot_seq + 1));
    const a = serialize(base);
    const b = serialize(this.state);
    return { ok: a === b, snapshot_seq: snapshotDoc.snapshot_seq, live_seq: this.state.seq };
  }

  close() {
    this.log.close();
    this.mirror.close();
  }

  // Convenience readers ---------------------------------------------------
  events(fromSeq = 0, limit = Infinity) {
    return this.log.readAll(fromSeq).slice(0, limit);
  }

  nodeCount() {
    return Object.keys(this.state.nodes).length;
  }
}