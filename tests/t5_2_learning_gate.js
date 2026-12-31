// T5.2 — learning gate (plan §15/§21, M7 exit): a proposal without evidence
// cannot reach an attachable version. Unverified lessons are tagged and
// barred; verified proposals publish only through root curation carrying an
// evidence ref. Memory lessons stay pending until the same gated promotion.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore } from '../harness/assets/store.js';
import { Learning } from '../harness/assets/learning.js';
import { MemoryStore } from '../harness/memory/entries.js';
import { seedNode } from './fixtures/context.js';

const drop = (daemon, text) => 'drop://sha256:' + daemon.cas.put(Buffer.from(text, 'utf8')).hash;

export default {
  id: 'T5.2',
  name: 'learning gate: no evidence, no attachable version',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p')).open();
    try {
      seedNode(daemon, { nodeId: 'root_1', kind: 'Root', parent: null });
      seedNode(daemon, { nodeId: 'task_1', kind: 'Task', parent: 'root_1' });
      const store = new AssetStore(daemon);
      const mem = new MemoryStore(daemon);
      const learning = new Learning(daemon, { store, memory: mem });

      const transcript = drop(daemon, 'transcript: fixed the parser');
      const acceptance = drop(daemon, 'acceptance: parser test passed 12/12');

      // review spawn: Root-only, inputs must resolve in CAS
      const { reviewId } = learning.spawnReview({
        rootNode: 'root_1', taskId: 'task_1',
        transcriptRef: transcript, acceptanceRefs: [acceptance],
      });
      assert.equal(daemon.state.nodes[reviewId].kind, 'Review');
      assert.throws(
        () => learning.spawnReview({ rootNode: 'root_1', transcriptRef: 'drop://sha256:' + 'f'.repeat(64) }),
        /unresolved/,
      );
      assert.throws(() => learning.spawnReview({ rootNode: 'task_1', transcriptRef: transcript }), /Root/);

      // unverified proposal: tagged + barred, nothing registers, not attachable
      const unverified = learning.propose({
        reviewNode: reviewId, kind: 'skill.create',
        payload: {
          core: { asset_id: 'skill://lesson-x', class: 'skill', scope: 'project', purpose: 'x' },
          body: 'lesson',
        },
        evidenceRefs: [],
      });
      assert.equal(unverified.unverified_lesson, true);
      assert.equal(unverified.status, 'proposed_unverified');
      assert.equal(daemon.state.assets['skill://lesson-x'], undefined, 'no version registered');
      assert.throws(() => store.attach('task_1', 'skill://lesson-x'), /not registered/);
      assert.throws(
        () => learning.curate({ proposalId: unverified.proposal_id, rootId: 'root_1', decision: 'publish', evidenceRef: acceptance }),
        /unverified_lesson/,
      );

      // verified proposal: publishes only via root curation with evidence
      const verified = learning.propose({
        reviewNode: reviewId, kind: 'skill.create',
        payload: {
          core: { asset_id: 'skill://lesson-y', class: 'skill', scope: 'project', purpose: 'y', triggers: ['file_modification'], required_tools: [] },
          body: 'verified lesson',
          origin: { author: 'review', license: 'MIT', source_ref: transcript },
        },
        evidenceRefs: [acceptance],
      });
      assert.equal(verified.verified, true);
      assert.equal(daemon.state.proposals[verified.proposal_id].status, 'proposed');
      // no evidence on the decision → refused
      assert.throws(() => learning.curate({ proposalId: verified.proposal_id, rootId: 'root_1', decision: 'publish' }), /evidence ref/);
      // non-Root curator → refused
      assert.throws(
        () => learning.curate({ proposalId: verified.proposal_id, rootId: reviewId, decision: 'publish', evidenceRef: acceptance }),
        /Root/,
      );
      // proper curation → immutable active version with origin recorded
      const res = learning.curate({
        proposalId: verified.proposal_id, rootId: 'root_1', decision: 'publish',
        evidenceRef: acceptance, reason: 'evidenced lesson',
      });
      assert.equal(res.published.kind, 'asset');
      const rec = daemon.state.assets['skill://lesson-y'];
      assert.ok(rec, 'published version registered');
      assert.equal(rec.manifest.status, 'active');
      assert.equal(rec.manifest.origin.license, 'MIT');
      assert.equal(rec.manifest.origin.source_ref, transcript);
      assert.equal(daemon.state.proposals[verified.proposal_id].status, 'published');

      // memory.propose path: pending until root promotion with evidence
      const memProp = learning.propose({
        reviewNode: reviewId, kind: 'memory.propose',
        payload: { value: 'the parser fix landed in step 3', key: 'parser-fix' },
        evidenceRefs: [acceptance],
      });
      assert.ok(memProp.memory_id);
      assert.equal(daemon.state.memory[memProp.memory_id]._pending, true, 'memory proposal pending');
      const memRes = learning.curate({ proposalId: memProp.proposal_id, rootId: 'root_1', decision: 'publish', evidenceRef: acceptance });
      assert.equal(memRes.published.kind, 'memory');
      assert.equal(daemon.state.memory[memProp.memory_id].ns, 'project', 'promoted to project memory');
    } finally {
      daemon.close();
    }
  },
};