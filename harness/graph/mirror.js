// SQLite mirror — derived, never authoritative (plan §3.3). Rebuildable from
// the event log at any time. WAL mode; application-level retry with
// randomized jitter on SQLITE_BUSY (T0.4). FTS5 over message bodies.
import { DatabaseSync } from 'node:sqlite';
import { stableStringify, sleepMs, randInt } from '../util.js';

const DDL = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY, kind TEXT, project TEXT, parent TEXT,
  status TEXT, binding_ref TEXT, backend_ref TEXT, snapshot_seq INTEGER);
CREATE TABLE IF NOT EXISTS edges(src TEXT, dst TEXT, kind TEXT, event_seq INTEGER, attrs TEXT,
  PRIMARY KEY(src,dst,kind,event_seq));
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, kind TEXT, node_id TEXT,
  ts_mono INTEGER, payload TEXT, checksum TEXT);
CREATE TABLE IF NOT EXISTS artifacts(hash TEXT PRIMARY KEY, producer TEXT, task TEXT, schema TEXT,
  bytes INTEGER, event_seq INTEGER);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, node TEXT, step INTEGER, role TEXT,
  body_ref TEXT, tokens INTEGER, compacted INTEGER);
CREATE TABLE IF NOT EXISTS usage(node TEXT, binding_ref TEXT, backend TEXT, task_kind TEXT,
  tokens_in INTEGER, tokens_out INTEGER, tool_calls INTEGER,
  wall_ms INTEGER, cache_read INTEGER, cache_write INTEGER);
CREATE TABLE IF NOT EXISTS leases(id TEXT PRIMARY KEY, resource TEXT, holder TEXT,
  ttl_ms INTEGER, granted_seq INTEGER, released_seq INTEGER);
`;

// NOTE on deviation from the plan's literal DDL (§3.3): the plan writes
//   messages_fts USING fts5(body, content='messages', content_rowid='rowid')
// which is external-content mode — it reads column values from `messages` on
// demand. But `messages` stores only `body_ref` (a CAS pointer), not `body`,
// so external-content MATCH/snippet cannot resolve the column and raises
// "SQL logic error". We use a standalone FTS5 table instead: it stores the
// body text for lexical recall and we join it back to `messages` metadata by
// rowid. This preserves the plan's intent (FTS recall over message bodies,
// messages table stays a thin CAS-pointer index) while actually working.
const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body);
`;

export class Mirror {
  constructor(path, { jitter = [20, 150], retries = 12 } = {}) {
    this.path = path;
    this.jitter = jitter;
    this.retries = retries;
    this.db = null;
  }

  open({ readOnly = false } = {}) {
    this.db = readOnly
      ? new DatabaseSync(this.path, { readOnly: true })
      : new DatabaseSync(this.path);
    if (!readOnly) {
      this.db.exec('PRAGMA journal_mode=WAL');
      this.db.exec(DDL);
      this.db.exec(FTS_DDL);
      const row = this.db.prepare("SELECT value FROM meta WHERE key='mirrored_seq'").get();
      if (!row) this.db.prepare("INSERT INTO meta(key,value) VALUES('mirrored_seq','0')").run();
    }
    return this;
  }

  mirroredSeq() {
    if (!this.db) return 0;
    const row = this.db.prepare("SELECT value FROM meta WHERE key='mirrored_seq'").get();
    return row ? Number(row.value) : 0;
  }

  _retry(fn) {
    let attempt = 0;
    for (;;) {
      try {
        return fn();
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        if (/BUSY|LOCKED/i.test(msg) && attempt < this.retries) {
          attempt += 1;
          sleepMs(randInt(this.jitter[0], this.jitter[1]));
          continue;
        }
        throw e;
      }
    }
  }

  // Apply a seq-ordered slice of events. Idempotent per event (INSERT OR
  // IGNORE / conditional updates) so concurrent writers on disjoint slices
  // converge; mirrored_seq only moves forward.
  applyEvents(events) {
    if (!events.length) return 0;
    return this._retry(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        let maxSeq = this.mirroredSeq();
        for (const ev of events) {
          this._applyOne(ev);
          if (ev.seq > maxSeq) maxSeq = ev.seq;
        }
        // Forward-only: concurrent writers on disjoint slices must not
        // regress mirrored_seq when they commit out of order.
        this.db.prepare(
          "UPDATE meta SET value=? WHERE key='mirrored_seq' AND CAST(value AS INTEGER) < ?"
        ).run(String(maxSeq), maxSeq);
        this.db.exec('COMMIT');
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw e;
      }
      return events.length;
    });
  }

  _applyOne(ev) {
    const p = ev.payload || {};
    this.db.prepare('INSERT OR IGNORE INTO events(seq,kind,node_id,ts_mono,payload,checksum) VALUES(?,?,?,?,?,?)')
      .run(ev.seq, ev.kind, ev.node_id ?? null, ev.ts_mono ?? 0, stableStringify(p), ev.checksum ?? '');

    switch (ev.kind) {
      case 'node.created': {
        const id = ev.node_id || p.node_id;
        if (!id) break;
        this.db.prepare(`INSERT OR REPLACE INTO nodes(id,kind,project,parent,status,binding_ref,backend_ref,snapshot_seq)
          VALUES(?,?,?,?,?,?,?,?)`)
          .run(id, p.kind ?? 'unknown', p.project ?? null, p.parent ?? null, p.status ?? 'queued',
            p.binding_ref ?? null, p.backend_ref ?? null, ev.seq);
        break;
      }
      case 'node.status': {
        const id = ev.node_id || p.node_id;
        if (id && p.status) {
          this.db.prepare('UPDATE nodes SET status=? WHERE id=?').run(p.status, id);
        }
        break;
      }
      case 'edge.created': {
        const src = p.src ?? ev.node_id;
        const dst = p.dst;
        const kind = p.edge_kind ?? p.kind;
        if (src && dst && kind) {
          this.db.prepare('INSERT OR IGNORE INTO edges(src,dst,kind,event_seq,attrs) VALUES(?,?,?,?,?)')
            .run(src, dst, kind, ev.seq, stableStringify(p.attrs ?? {}));
        }
        break;
      }
      case 'drop.written': {
        if (p.hash) {
          this.db.prepare('INSERT OR IGNORE INTO artifacts(hash,producer,task,schema,bytes,event_seq) VALUES(?,?,?,?,?,?)')
            .run(p.hash, p.producer ?? null, p.task ?? null, p.schema ?? null, p.bytes ?? 0, ev.seq);
        }
        break;
      }
      case 'message.appended': {
        if (p.id) {
          const ins = this.db.prepare('INSERT OR IGNORE INTO messages(id,node,step,role,body_ref,tokens,compacted) VALUES(?,?,?,?,?,?,?)')
            .run(p.id, p.node ?? ev.node_id ?? null, p.step ?? null, p.role ?? null,
              p.body_ref ?? null, p.tokens ?? 0, p.compacted ?? 0);
          // Index the body only when the message row is new, so re-applying
          // the same event never duplicates the FTS entry.
          if (Number(ins.changes) > 0) {
            const rw = this.db.prepare('SELECT rowid FROM messages WHERE id=?').get(p.id);
            if (rw) {
              this.db.prepare('INSERT INTO messages_fts(rowid,body) VALUES(?,?)')
                .run(Number(rw.rowid), String(p.body ?? p.body_ref ?? ''));
            }
          }
        }
        break;
      }
      case 'lease.granted': {
        if (p.id) {
          this.db.prepare(`INSERT OR REPLACE INTO leases(id,resource,holder,ttl_ms,granted_seq,released_seq)
            VALUES(?,?,?,?,?,NULL)`)
            .run(p.id, p.resource ?? null, p.holder ?? null, p.ttl_ms ?? null, ev.seq);
        }
        break;
      }
      case 'lease.released': {
        if (p.id) this.db.prepare('UPDATE leases SET released_seq=? WHERE id=?').run(ev.seq, p.id);
        break;
      }
      case 'budget.spent': {
        if (p.usage) {
          const u = p.usage;
          this.db.prepare(`INSERT INTO usage(node,binding_ref,backend,task_kind,tokens_in,tokens_out,tool_calls,wall_ms,cache_read,cache_write)
            VALUES(?,?,?,?,?,?,?,?,?,?)`)
            .run(u.node ?? ev.node_id ?? null, u.binding_ref ?? null, u.backend ?? null, u.task_kind ?? null,
              u.tokens_in ?? 0, u.tokens_out ?? 0, u.tool_calls ?? 0, u.wall_ms ?? 0,
              u.cache_read ?? 0, u.cache_write ?? 0);
        }
        break;
      }
      default:
        break;
    }
  }

  rebuild(events) {
    return this._retry(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const t of ['messages_fts', 'messages', 'usage', 'leases', 'artifacts', 'edges', 'nodes', 'events', 'meta']) {
          this.db.exec('DELETE FROM ' + t);
        }
        this.db.exec('COMMIT');
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
      this.db.prepare("INSERT INTO meta(key,value) VALUES('mirrored_seq','0')").run();
      return this.applyEvents(events);
    });
  }

  ftsSearch(query, limit = 50) {
    return this._retry(() => this.db.prepare(
      `SELECT m.id, m.node, m.role, snippet(messages_fts, 0, '[', ']', '…', 12) AS snip
       FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
       WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?`
    ).all(query, limit));
  }

  close() {
    if (this.db) { try { this.db.close(); } catch { /* ignore */ } this.db = null; }
  }
}