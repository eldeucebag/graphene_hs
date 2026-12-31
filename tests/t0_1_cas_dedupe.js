// T0.1 — CAS: content addressing, dedupe, atomic write protocol, ref round-trip.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CAS, casRef, parseCasRef } from '../harness/graph/cas.js';
import { sha256 } from '../harness/util.js';

export default {
  id: 'T0.1',
  name: 'CAS write, dedupe and ref round-trip',
  async run({ tmp }) {
    const cas = new CAS(join(tmp, 'blobs'));

    // put -> hash matches sha256, path layout ab/cd/<hash>
    const buf = Buffer.from('graphene harness — durability layer\n');
    const first = cas.put(buf);
    assert.equal(first.hash, sha256(buf));
    assert.equal(first.deduped, false);
    const p = cas.pathFor(first.hash);
    assert.ok(existsSync(p), 'blob exists at hash path');
    assert.ok(p.includes(join(tmp, 'blobs', first.hash.slice(0, 2), first.hash.slice(2, 4))), 'ab/cd layout');

    // dedupe: identical bytes -> no-op, single file on disk
    const before = statSync(p).mtimeMs;
    const second = cas.put(Buffer.from(buf));
    assert.equal(second.hash, first.hash);
    assert.equal(second.deduped, true);
    assert.equal(statSync(p).mtimeMs, before, 'existing hash is a no-op (mtime unchanged)');

    // distinct bytes -> distinct blobs
    const third = cas.put(Buffer.from('different bytes\n'));
    assert.notEqual(third.hash, first.hash);
    assert.equal(third.deduped, false);

    // round-trip
    assert.deepEqual(cas.get(first.hash), buf);
    assert.equal(cas.getText(first.hash), buf.toString('utf8'));
    assert.equal(cas.get('0'.repeat(64)), null);

    // ref round-trip
    const ref = casRef(first.hash);
    assert.ok(ref.startsWith('cas://sha256:'));
    assert.equal(parseCasRef(ref), first.hash);
    assert.equal(parseCasRef('drop://not-cas'), null);

    // no temp files left behind (atomic rename completed)
    const dirs = [join(tmp, 'blobs', first.hash.slice(0, 2), first.hash.slice(2, 4))];
    for (const d of dirs) {
      assert.ok(!readdirSync(d).some((f) => f.includes('.tmp-')), 'no leftover temp files');
    }
  },
};