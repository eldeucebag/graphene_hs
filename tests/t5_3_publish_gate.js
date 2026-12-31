// T5.3 — ungated publish impossible (plan M7 exit): no path from proposal to
// active version without a Root curator decision carrying evidence. Review
// nodes produce proposals only; rejection is final; merge supersedes.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore } from '../harness/assets/store.js';
import { Learning } from '../harness/assets/learning.js';
import { seedNode } from './fixtures/context.js';

const drop = (daemon, text) => 'drop://sha256:' + daemon.cas.put(Buffer.from(text, 'utf8')).hash;
const CORE_Y = { asset_id: 'skill://gate-y', class: 'skill', scope: 'project', purpose: 'y' };

export default {
  id: 'T5.3',
  name: 'ungated publish impossible',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p')).open();
    try {
      seedNode(daemon, { nodeId: 'root_1', kind: 'Root', parent: null });
      seedNode(daemon, { nodeId: 'task_1', kind: 'Task', parent: 'root_1' });
      const store = new AssetStore(daemon);
      const learning = new Learning(daemon, { store });
      const transcript = drop(daemon, 't');
      const acceptance = drop(daemon, 'a');
      const { reviewId } = learning.spawnReview({
        rootNode: 'root_1', taskId: 'task_1', transcriptRef: transcript, acceptanceRefs: [acceptance],
      });

      const prop = learning.propose({
        reviewNode: reviewId, kind: 'skill.create',
        payload: { core: CORE_Y, body: 'gate lesson' },
        evidenceRefs: [acceptance],
      });

      // no curation at all → nothing in the graph, not attachable
      assert.equal(daemon.state.assets['skill://gate-y'], undefined);
      assert.throws(() => store.attach('task_1', 'skill://gate-y'), /not registered/);

      // review node cannot curate; task node cannot curate
      assert.throws(
        () => learning.curate({ proposalId: prop.proposal_id, rootId: reviewId, decision: 'publish', evidenceRef: acceptance }),
        /Root/,
      );
      assert.throws(
        () => learning.curate({ proposalId: prop.proposal_id, rootId: 'task_1', decision: 'publish', evidenceRef: acceptance }),
        /Root/,
      );
      // root without evidence / malformed evidence / unresolved evidence → refused
      assert.throws(() => learning.curate({ proposalId: prop.proposal_id, rootId: 'root_1', decision: 'publish' }), /evidence ref/);
      assert.throws(
        () => learning.curate({ proposalId: prop.proposal_id, rootId: 'root_1', decision: 'publish', evidenceRef: 'drop://nope' }),
        /malformed/,
      );
      assert.throws(
        () => learning.curate({ proposalId: prop.proposal_id, rootId: 'root_1', decision: 'publish', evidenceRef: 'drop://sha256:' + 'e'.repeat(64) }),
        /unresolved/,
      );

      // still nothing registered after every refusal; proposal untouched
      assert.equal(daemon.state.assets['skill://gate-y'], undefined);
      assert.equal(daemon.state.proposals[prop.proposal_id].status, 'proposed');

      // reject is final
      learning.curate({ proposalId: prop.proposal_id, rootId: 'root_1', decision: 'reject', reason: 'not useful' });
      assert.equal(daemon.state.proposals[prop.proposal_id].status, 'rejected');
      assert.throws(
        () => learning.curate({ proposalId: prop.proposal_id, rootId: 'root_1', decision: 'publish', evidenceRef: acceptance }),
        /already rejected/,
      );
      assert.equal(daemon.state.assets['skill://gate-y'], undefined, 'rejected proposal never registers');

      // merge supersedes an existing version
      store.register(CORE_Y, 'first');
      const v1 = daemon.state.assets['skill://gate-y'].version_hash;
      const prop2 = learning.propose({
        reviewNode: reviewId, kind: 'skill.patch',
        payload: { core: { ...CORE_Y, purpose: 'y improved' }, body: 'merged lesson' },
        evidenceRefs: [acceptance],
      });
      const m = learning.curate({ proposalId: prop2.proposal_id, rootId: 'root_1', decision: 'merge', evidenceRef: acceptance });
      assert.ok(m.published.asset.version_hash !== v1, 'merge produced a new version');
      assert.equal(daemon.state.assets['skill://gate-y'].manifest.supersedes, v1, 'merge supersedes');
      assert.equal(daemon.state.proposals[prop2.proposal_id].status, 'merged');
    } finally {
      daemon.close();
    }
  },
};