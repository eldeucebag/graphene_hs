// T5.5 — corpus distillation (plan §15, M7 scope): a corpus enters as a
// PROPOSAL through the learning gate — lean skill + index + per-topic
// references, distilled not reproduced; origin/license/hash recorded; no
// direct publish path.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore } from '../harness/assets/store.js';
import { Learning } from '../harness/assets/learning.js';
import { CorpusIngest, distillSections } from '../harness/assets/corpus.js';
import { estimateTokens } from '../harness/context/tokens.js';
import { seedNode } from './fixtures/context.js';

const CORPUS = [
  '# Graph substrate',
  '',
  'The graph is the durable state; context is a rebuildable cache.',
  '- events are append-only',
  '- projections are pure folds',
  '',
  '# Verification',
  '',
  'Cheap-first tiers short-circuit on fail; receipts are mandatory.',
  '- structural, evidence, consistency, semantic',
  '',
].join('\n');

export default {
  id: 'T5.5',
  name: 'corpus distillation enters as a proposal through the gate',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p')).open();
    try {
      seedNode(daemon, { nodeId: 'root_1', kind: 'Root', parent: null });
      seedNode(daemon, { nodeId: 'task_1', kind: 'Task', parent: 'root_1' });
      const store = new AssetStore(daemon);
      const learning = new Learning(daemon, { store });
      const corpus = new CorpusIngest(daemon, { learning });

      const transcript = 'drop://sha256:' + daemon.cas.put(Buffer.from('t', 'utf8')).hash;
      const { reviewId } = learning.spawnReview({
        rootNode: 'root_1', taskId: 'task_1', transcriptRef: transcript, acceptanceRefs: [],
      });

      const corpusRef = 'drop://sha256:' + daemon.cas.put(Buffer.from(CORPUS, 'utf8')).hash;
      const out = corpus.ingest({
        reviewNode: reviewId,
        assetId: 'skill://graphene-digest',
        corpusRef,
        origin: { author: 'Tayste', license: 'MIT', source_ref: corpusRef },
      });

      // distillation is structural + lean: excerpts shorter than the raw text
      assert.equal(out.topics.length, 2);
      assert.equal(out.topics[0].title, 'Graph substrate');
      assert.ok(out.refs.every((r) => /^drop:\/\/sha256:/.test(r.ref)), 'per-topic reference drops');
      const distilledTokens = out.refs.reduce((s, r) => s + r.tokens, 0);
      assert.ok(distilledTokens < estimateTokens(CORPUS), 'distilled corpus is leaner than raw');
      assert.ok(!out.body.includes('append-only'), 'body is the index, not the reproduction');
      assert.ok(out.refs.every((r) => !CORPUS.includes(r.ref)), 'references are new drops');

      // enters as a proposal — nothing registers yet
      assert.equal(out.proposal.kind, 'skill.create');
      assert.equal(out.proposal.verified, true, 'corpus drop cited as evidence');
      assert.equal(daemon.state.assets['skill://graphene-digest'], undefined, 'no direct publish');

      // root curation with evidence publishes: origin/license/hash recorded
      const evidence = 'drop://sha256:' + daemon.cas.put(Buffer.from('acceptance: digest reviewed', 'utf8')).hash;
      learning.curate({
        proposalId: out.proposal.proposal_id, rootId: 'root_1', decision: 'publish', evidenceRef: evidence,
      });
      const rec = daemon.state.assets['skill://graphene-digest'];
      assert.ok(rec, 'published via curation');
      assert.equal(rec.manifest.origin.author, 'Tayste');
      assert.equal(rec.manifest.origin.license, 'MIT');
      assert.equal(rec.manifest.origin.source_ref, corpusRef, 'corpus hash recorded');
      assert.equal(rec.manifest.tiers.references.length, 2, 'per-topic references on the manifest');
      assert.ok(rec.manifest.tiers.index.tokens < estimateTokens(CORPUS), 'index tier lean');

      // unverified ingest variant is barred from publish
      const rawProp = learning.propose({
        reviewNode: reviewId, kind: 'skill.create',
        payload: { core: { asset_id: 'skill://no-evidence', class: 'skill', scope: 'project', purpose: 'n' }, body: 'x' },
        evidenceRefs: [],
      });
      assert.equal(rawProp.unverified_lesson, true);
      assert.throws(
        () => learning.curate({ proposalId: rawProp.proposal_id, rootId: 'root_1', decision: 'publish', evidenceRef: evidence }),
        /unverified_lesson/,
      );

      // distillSections is deterministic
      assert.deepEqual(
        distillSections(CORPUS).map((t) => t.title),
        distillSections(CORPUS).map((t) => t.title),
      );
    } finally {
      daemon.close();
    }
  },
};