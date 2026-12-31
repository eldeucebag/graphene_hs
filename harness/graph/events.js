// Append-only event log — the source of truth (plan §3.2).
//
// Framing: each record is [uint32 BE payload length][JSON envelope bytes].
// The envelope carries a sha256 checksum over its canonical form (stable
// stringification with the checksum field excluded). A torn tail — short
// frame, oversized length, unparseable JSON, or checksum mismatch — causes
// truncation back to the last fully valid frame; the daemon then emits
// `graph.repaired` (T0.3).
//
// Single writer: one process owns the fd and assigns `seq`. Readers use
// readEventsReadOnly() and never repair.
import {
  openSync, readFileSync, writeSync, fsyncSync, closeSync, ftruncateSync,
} from 'node:fs';
import { stableStringify, sha256, uuid, nowMono } from '../util.js';

export const FRAME_HEADER_BYTES = 4;
const MAX_FRAME = 64 * 1024 * 1024; // 64 MiB sanity cap

export function computeChecksum(env) {
  const { checksum, ...rest } = env;
  return sha256(stableStringify(rest));
}

export function encodeFrame(env) {
  const json = Buffer.from(JSON.stringify(env), 'utf8');
  const frame = Buffer.alloc(FRAME_HEADER_BYTES + json.length);
  frame.writeUInt32BE(json.length, 0);
  json.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

// Parse a buffer of frames. Returns {events, validBytes, torn} where torn is
// null when the whole buffer is valid, otherwise a description of the break.
export function parseFrames(buf) {
  const events = [];
  let off = 0;
  let torn = null;
  while (off < buf.length) {
    if (buf.length - off < FRAME_HEADER_BYTES) { torn = { at: off, why: 'short_header' }; break; }
    const len = buf.readUInt32BE(off);
    if (len === 0 || len > MAX_FRAME) { torn = { at: off, why: 'bad_length:' + len }; break; }
    if (buf.length - off - FRAME_HEADER_BYTES < len) { torn = { at: off, why: 'truncated_payload' }; break; }
    let env;
    try {
      env = JSON.parse(buf.subarray(off + FRAME_HEADER_BYTES, off + FRAME_HEADER_BYTES + len).toString('utf8'));
    } catch {
      torn = { at: off, why: 'bad_json' }; break;
    }
    if (typeof env?.seq !== 'number' || typeof env?.kind !== 'string' || typeof env?.event_id !== 'string') {
      torn = { at: off, why: 'bad_envelope' }; break;
    }
    if (env.checksum !== computeChecksum(env)) { torn = { at: off, why: 'checksum_mismatch' }; break; }
    events.push(env);
    off += FRAME_HEADER_BYTES + len;
  }
  return { events, validBytes: off, torn };
}

// Read-only consumer (web server, inspector). Never mutates the file; stops
// cleanly at a torn tail and reports it.
export function readEventsReadOnly(path) {
  let buf;
  try { buf = readFileSync(path); } catch (e) {
    if (e.code === 'ENOENT') return { events: [], torn: null, missing: true };
    throw e;
  }
  const { events, torn } = parseFrames(buf);
  return { events, torn, missing: false };
}

export class EventLog {
  constructor(path, { project = 'default', fsyncBatch = 32 } = {}) {
    this.path = path;
    this.project = project;
    this.fsyncBatch = fsyncBatch;
    this.events = [];
    this.lastSeq = 0;
    this.lastEventId = null;
    this.repaired = null;   // {truncated_bytes, why, kept_events} when open() healed a torn tail
    this.fd = null;
    this.dirty = 0;
  }

  open({ repair = true } = {}) {
    let buf;
    try { buf = readFileSync(this.path); } catch (e) {
      if (e.code === 'ENOENT') { this.events = []; return this; }
      throw e;
    }
    const { events, validBytes, torn } = parseFrames(buf);
    if (torn) {
      if (repair && validBytes < buf.length) {
        const fd = openSync(this.path, 'r+');
        try { ftruncateSync(fd, validBytes); } finally { closeSync(fd); }
        this.repaired = { truncated_bytes: buf.length - validBytes, why: torn.why, kept_events: events.length };
      } else if (!repair) {
        this.repaired = { truncated_bytes: 0, why: torn.why, kept_events: events.length, repair_deferred: true };
      }
    }
    this.events = events;
    this.lastSeq = events.length ? events[events.length - 1].seq : 0;
    this.lastEventId = events.length ? events[events.length - 1].event_id : null;
    return this;
  }

  // Assign seq + ids, checksum, append, fsync per batch. Returns the envelope.
  append({ kind, node_id = null, payload = {}, refs = [], actor_binding_ref = null, causal_parent }) {
    if (typeof kind !== 'string' || !kind) throw new Error('event kind required');
    const seq = this.lastSeq + 1;
    const env = {
      event_id: uuid(),
      seq,
      causal_parent: causal_parent !== undefined ? causal_parent : this.lastEventId,
      ts_mono: nowMono(),
      ts_wall: Date.now(),
      project: this.project,
      node_id,
      kind,
      payload,
      refs,
      actor_binding_ref,
      checksum: '',
    };
    env.checksum = computeChecksum(env);
    if (this.fd === null) this.fd = openSync(this.path, 'a');
    writeSync(this.fd, encodeFrame(env));
    this.events.push(env);
    this.lastSeq = seq;
    this.lastEventId = env.event_id;
    this.dirty += 1;
    if (this.dirty >= this.fsyncBatch) this.flush();
    return env;
  }

  flush() {
    if (this.fd !== null && this.dirty > 0) { fsyncSync(this.fd); this.dirty = 0; }
  }

  close() {
    this.flush();
    if (this.fd !== null) { closeSync(this.fd); this.fd = null; }
  }

  readAll(fromSeq = 0) {
    return this.events.filter((e) => e.seq >= fromSeq);
  }
}