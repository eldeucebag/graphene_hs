// Content-addressed blob store (plan §3.1): blobs/ab/cd/<sha256>.
// Write protocol: temp file in the target dir -> fsync -> atomic rename.
// Existing hash = no-op (dedupe).
import { mkdirSync, existsSync, openSync, writeSync, fsyncSync, closeSync, renameSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { sha256 } from '../util.js';

export class CAS {
  constructor(root) {
    this.root = root; // <project>/blobs
    mkdirSync(this.root, { recursive: true });
  }

  pathFor(hash) {
    return join(this.root, hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  has(hash) {
    return existsSync(this.pathFor(hash));
  }

  // Returns {hash, bytes, deduped}
  put(buf) {
    if (typeof buf === 'string') buf = Buffer.from(buf, 'utf8');
    if (!Buffer.isBuffer(buf)) throw new Error('CAS.put requires Buffer or string');
    const hash = sha256(buf);
    const dest = this.pathFor(hash);
    if (existsSync(dest)) return { hash, bytes: buf.length, deduped: true };
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = dest + '.tmp-' + process.pid + '-' + Date.now();
    const fd = openSync(tmp, 'w');
    try { writeSync(fd, buf); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, dest);
    return { hash, bytes: buf.length, deduped: false };
  }

  get(hash) {
    const p = this.pathFor(hash);
    if (!existsSync(p)) return null;
    return readFileSync(p);
  }

  getText(hash) {
    const b = this.get(hash);
    return b === null ? null : b.toString('utf8');
  }

  getJSON(hash) {
    const t = this.getText(hash);
    return t === null ? null : JSON.parse(t);
  }

  stats(hash) {
    const p = this.pathFor(hash);
    if (!existsSync(p)) return null;
    const st = statSync(p);
    return { hash, bytes: st.size };
  }
}

export function casRef(hash) {
  return 'cas://sha256:' + hash;
}

export function parseCasRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('cas://sha256:')) return null;
  return ref.slice('cas://sha256:'.length);
}