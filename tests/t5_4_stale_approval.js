// T5.4 — stale-approval hash guard rejects (plan §9 staged-write TOCTOU,
// M7 exit): an approval records the target hash at staging; applying refuses
// if the target changed since. Unchanged targets apply cleanly; refusals are
// ledgered and the approval is marked rejected_stale (not re-appliable).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore } from '../harness/assets/store.js';
import { AssetLifecycle, StaleApprovalError } from '../harness/assets/lifecycle.js';
import { sha256 } from '../harness/util.js';
import { seedNode } from './fixtures/context.js';

const AID = 'skill://guarded';
const CORE = { asset_id: AID, class: 'skill', scope: 'project', purpose: 'g' };
const h = (s) => 'sha256:' + sha256(Buffer.from(s, 'utf8'));

export default {
  id: 'T5.4',
  name: 'stale-approval hash guard rejects changed targets',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p')).open();
    try {
      seedNode(daemon, { nodeId: 'root_1', kind: 'Root', parent: null });
      const store = new AssetStore(daemon);
      const lc = new AssetLifecycle(daemon, { store });

      const v1 = store.register(CORE, 'base body\n');
      const vh1 = v1.version_hash;

      // stage against the current target hash (recorded at staging, §9)
      const appr = lc.stageMutation({ assetId: AID, stagedBy: 'root_1', note: 'planned edit' });
      assert.equal(appr.status, 'staged');
      assert.equal(appr.target_hash, h('base body\n'), 'target hash = full-body hash at staging');
      assert.equal(daemon.state.approvals[appr.approval_id].status, 'staged');

      // unchanged target → applies cleanly through the guarded path
      lc.applyStaged({ approvalId: appr.approval_id, core: CORE, body: 'base body\nedited\n' });
      assert.equal(daemon.state.approvals[appr.approval_id].status, 'applied');
      const v2 = lc.current(AID).version_hash;
      assert.notEqual(v2, vh1);

      // stage again, then change the target out-of-band (bypassing the guard)
      const appr2 = lc.stageMutation({ assetId: AID });
      store.register(CORE, 'out of band change\n', { supersedes: v2 });
      assert.throws(
        () => lc.applyStaged({ approvalId: appr2.approval_id, core: CORE, body: 'would have been fine\n' }),
        (e) => e instanceof StaleApprovalError && /changed since staging/.test(e.message),
      );
      assert.equal(daemon.state.approvals[appr2.approval_id].status, 'rejected_stale');
      const rej = daemon.log.readAll(0)
        .filter((e) => e.kind === 'mutation.committed' && e.payload.type === 'approval_rejected_stale');
      assert.equal(rej.length, 1, 'refusal ledgered');
      assert.equal(rej[0].payload.staged_hash, appr2.target_hash);
      assert.equal(rej[0].payload.current_hash, h('out of band change\n'));

      // rejected approvals are not re-appliable; nothing else registered
      const before = lc.current(AID).version_hash;
      assert.throws(() => lc.applyStaged({ approvalId: appr2.approval_id, core: CORE, body: 'x\n' }), /rejected_stale/);
      assert.equal(lc.current(AID).version_hash, before, 'no mutation from the refused apply');

      // re-staging against the new target works
      const appr3 = lc.stageMutation({ assetId: AID });
      assert.equal(appr3.target_hash, h('out of band change\n'));
      lc.applyStaged({ approvalId: appr3.approval_id, core: CORE, body: 're-staged apply\n' });
      assert.equal(daemon.state.approvals[appr3.approval_id].status, 'applied');
    } finally {
      daemon.close();
    }
  },
};