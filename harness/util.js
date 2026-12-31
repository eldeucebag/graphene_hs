// Shared primitives: canonical serialization, hashing, sync sleep, ids.
import { createHash, randomUUID } from 'node:crypto';

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(s) {
  return sha256(Buffer.from(s, 'utf8'));
}

// Deterministic JSON: object keys sorted, undefined dropped. Used for event
// checksums, snapshot comparison (T0.2 byte-identical replay) and all
// persisted canonical forms. Never iterate raw dict order for persisted data.
export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  const parts = [];
  for (const k of keys) {
    if (v[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + stableStringify(v[k]));
  }
  return '{' + parts.join(',') + '}';
}

// Synchronous sleep (node:sqlite mirror is sync; retry jitter must not
// promise-chain into reordering).
export function sleepMs(ms) {
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, Math.max(0, Math.round(ms)));
}

export function randInt(lo, hi) {
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

export const uuid = () => randomUUID();

// Monotonic clock in microseconds (envelope ts_mono).
export function nowMono() {
  return Number(process.hrtime.bigint() / 1000n);
}

// Expand a leading ~ to $HOME (for api_key_file paths in config).
export function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return process.env.HOME ?? p;
  if (p.startsWith('~/')) return `${process.env.HOME ?? ''}${p.slice(1)}`;
  return p;
}