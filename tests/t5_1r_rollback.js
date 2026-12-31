// T5.1r — rollback fidelity (plan §6/§21, M7 exit): single-mutation rollback
// restores the exact prior manifest and body hash; snapshot rollback replays
// the log to a seq. Archive, never delete: rolled-back versions and their CAS
// bodies all remain in the graph, and rollbacks are themselves ledgered.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore } from '../harness/assets/store.js';
import { AssetLifecycle } from '../harness/assets/lifecycle.js';
import { stableStringify, sha256 } from '../harness/util.js';
import { seedNode } from './fixtures/context.js';

const AID = 'skill://file-edit';
const CORE = {
  asset_id: AID, class: 'skill', scope: 'project',
  purpose: 'edit files safely', triggers: ['file_modification'], required_tools: ['fs.read'],
};
const BODY1 = 'line one\nline two\nline three\n';
const BODY2 = 'line one\nCHANGED\nline three\nline four\n';
const BODY3 = 'line one\nCHANGED AGAIN\nline three\nline four\nline five\n';

export default {
  id: 'T5.1r',
  name: 'rollback fidelity: single-mutation + snapshot restore exact prior state',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p')).open();
    try {
      seedNode(daemon, { nodeId: 'root_1', kind: 'Root', parent: null });
      const store = new AssetStore(daemon);
      const lc = new AssetLifecycle(daemon, { store });

      const v1 = store.register(CORE, BODY1);
      const vh1 = v1.version_hash;
      const m1 = stableStringify(v1);
      const mh1 = 'sha256:' + sha256(Buffer.from(m1, 'utf8'));

      // mutate → v2; the audit carries before/after manifests + per-file hashes
      const mut = lc.mutate({ assetId: AID, core: CORE, body: BODY2, reason: 'off-by-one fix' });
      assert.notEqual(lc.current(AID).version_hash, vh1, 'mutation produced a new version');
      const mutEv = daemon.log.readAll(0).find((e) => e.event_id === mut.event_id);
      assert.equal(mutEv.payload.type, 'asset_mutate');
      assert.equal(mutEv.payload.before.version_hash, vh1);
      assert.equal(mutEv.payload.before.manifest_hash, mh1, 'before manifest hash exact');
      assert.ok(mutEv.payload.before.files.length >= 1, 'per-file hashes present (before)');
      assert.ok(mutEv.payload.after.files.length >= 1, 'per-file hashes present (after)');

      // single-mutation rollback → exact prior manifest + body hash
      lc.rollback({ assetId: AID, mutationEventId: mut.event_id, reason: 'test rollback' });
      const cur = lc.current(AID);
      assert.equal(cur.version_hash, vh1, 'rolled back to v1');
      assert.equal(stableStringify(cur.manifest), m1, 'manifest byte-identical after rollback');
      const fetched = store.fetch(cur.full_body_ref);
      assert.equal(fetched.hash, vh1, 'body hash exact after rollback');
      assert.equal(fetched.content, BODY1, 'body content exact after rollback');

      // history keeps every version; archive, never delete
      const hist = lc.history(AID);
      assert.equal(hist.length, 2, 'v1 + v2 in history (rollback re-registration dedupes)');
      assert.ok(daemon.cas.get(vh1.slice('sha256:'.length)) !== null, 'v1 body still in CAS');

      // snapshot rollback: replay to the seq of the v1 registration
      const v1seq = hist[0].seq;
      lc.mutate({ assetId: AID, core: CORE, body: BODY3, reason: 'second fix' });
      assert.notEqual(lc.current(AID).version_hash, vh1);
      lc.rollbackToSnapshot({ assetId: AID, seq: v1seq, reason: 'snapshot rollback' });
      assert.equal(lc.current(AID).version_hash, vh1, 'snapshot rollback restores v1');
      assert.equal(stableStringify(lc.current(AID).manifest), m1, 'manifest byte-identical after snapshot rollback');

      const rollbacks = daemon.log.readAll(0)
        .filter((e) => e.kind === 'mutation.committed' && e.payload.type === 'asset_rollback');
      assert.equal(rollbacks.length, 2, 'both rollbacks ledgered');
      assert.equal(rollbacks[1].payload.snapshot_seq, v1seq);

      // archived assets refuse mutation until unarchived (overlay lifecycle)
      lc.archive({ assetId: AID, reason: 'superseded' });
      assert.equal(lc.current(AID).status, 'archived');
      assert.throws(() => lc.mutate({ assetId: AID, core: CORE, body: BODY2 }), /archived/);
      lc.unarchive({ assetId: AID, reason: 'needed again' });
      assert.equal(lc.current(AID).status, 'active');
    } finally {
      daemon.close();
    }
  },
};