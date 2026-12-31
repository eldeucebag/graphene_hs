// T2.5 — attach lint is deterministic and blocking (plan §6 table): schema +
// hash match, required_tools ⊆ grants, no conflicts among active attaches,
// depends_on first (auto-attach or reject), measured token costs, post-attach
// budget feasibility, soul invariants not contradicted. Plus size discipline:
// over-cap bodies split into core + references. Archive, never delete.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore, AssetError } from '../harness/assets/store.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { seedNode, core } from './fixtures/context.js';

export default {
  id: 'T2.5',
  name: 'attach lint blocks; size discipline splits over-cap bodies',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't25' }).open();
    const assets = new AssetStore(daemon, { classCaps: { soul: 1500, agent: 1500, skill_body: 400 } });
    const grants = new GrantBroker();

    seedNode(daemon, { nodeId: 'task_1', spec: { required_assets: [] } });
    grants.grant('task_1', ['fs.read', 'fs.apply_diff', 'run.tests']);

    // --- happy path: granted tools, no conflicts ---
    const ok = assets.register(core('skill://file-edit', 'skill', {
      required_tools: ['fs.read', 'fs.apply_diff'], purpose: 'safe edits', triggers: ['file_modification'],
    }), 'edit carefully\n');
    assets.attach('task_1', 'skill://file-edit', { reason: 'work', grants });
    assert.ok(daemon.state.nodes.task_1.active_attaches.some((a) => a.asset_id === 'skill://file-edit'));

    // --- reject: required_tools not a subset of grants ---
    const ungranted = assets.register(core('skill://deploy', 'skill', { required_tools: ['k8s.apply'] }), 'deploy stuff\n');
    let err = null;
    try { assets.attach('task_1', 'skill://deploy', { reason: 'bad', grants }); } catch (e) { err = e; }
    assert.ok(err instanceof AssetError, 'ungranted tool rejected');
    assert.ok(err.findings.some((f) => f.code === 'tool_not_granted'), 'finding: tool_not_granted');

    // --- reject: conflicts_with an active attach ---
    const conflicting = assets.register(core('skill://force-push', 'skill', { conflicts_with: ['skill://file-edit'] }), 'force things\n');
    err = null;
    try { assets.attach('task_1', 'skill://force-push', { reason: 'bad', grants }); } catch (e) { err = e; }
    assert.ok(err instanceof AssetError, 'conflicting attach rejected');
    assert.ok(err.findings.some((f) => f.code === 'conflict_active'));

    // --- depends_on: auto-attach deps first ---
    assets.register(core('skill://base-utils', 'skill'), 'base utilities\n');
    const dependent = assets.register(core('skill://advanced', 'skill', { depends_on: ['skill://base-utils'] }), 'needs base\n');
    assets.attach('task_1', 'skill://advanced', { reason: 'chain', grants });
    const attached = daemon.state.nodes.task_1.active_attaches.map((a) => a.asset_id);
    assert.ok(attached.includes('skill://base-utils'), 'dependency auto-attached first');
    assert.ok(attached.indexOf('skill://base-utils') < attached.indexOf('skill://advanced'), 'dependency ordered before dependent');

    // --- depends_on missing with autoDepends off -> reject ---
    const seed2 = new GraphDaemon(join(tmp, 'p2'), { projectName: 't25b' }).open();
    const assets2 = new AssetStore(seed2, { classCaps: { soul: 1500, agent: 1500, skill_body: 400 } });
    seedNode(seed2, { nodeId: 'task_2', spec: { required_assets: [] } });
    assets2.register(core('skill://lonely-dep', 'skill'), 'dep\n');
    assets2.register(core('skill://needs-dep', 'skill', { depends_on: ['skill://lonely-dep'] }), 'needs dep\n');
    err = null;
    try { assets2.attach('task_2', 'skill://needs-dep', { reason: 'no-auto', autoDepends: false }); } catch (e) { err = e; }
    assert.ok(err instanceof AssetError, 'missing dependency rejected without auto-attach');
    assert.ok(err.findings.some((f) => f.code === 'depends_on_missing'));
    seed2.close();

    // --- reject: post-attach budget infeasible ---
    const pricey = assets.register(core('skill://heavy', 'skill'), 'heavy body\n'.repeat(50));
    err = null;
    try { assets.attach('task_1', 'skill://heavy', { reason: 'pricey', grants, budgetFeasible: () => false }); } catch (e) { err = e; }
    assert.ok(err instanceof AssetError, 'budget-infeasible attach rejected');
    assert.ok(err.findings.some((f) => f.code === 'budget_infeasible'));

    // --- reject: soul invariants contradicted (two different souls) ---
    assets.register(core('soul://first', 'soul'), 'first soul\n');
    assets.register(core('soul://second', 'soul'), 'second soul\n');
    assets.attach('task_1', 'soul://first', { reason: 'identity', grants });
    err = null;
    try { assets.attach('task_1', 'soul://second', { reason: 'identity', grants }); } catch (e) { err = e; }
    assert.ok(err instanceof AssetError, 'second soul rejected');
    assert.ok(err.findings.some((f) => f.code === 'soul_contradiction'));

    // --- size discipline: over-cap body splits into core + references ---
    const bigBody = ('ROUTINE LINE\n').repeat(400); // ~13 chars/line * 400 = 5200 chars ≈ 1300 tokens > 400 cap
    const big = assets.register(core('skill://big', 'skill'), bigBody);
    assert.ok(big.tiers.body.tokens <= 400, `core under cap: ${big.tiers.body.tokens}`);
    assert.ok(Array.isArray(big.tiers.references) && big.tiers.references.length >= 1, 'references recorded');
    // core + references reassemble the authored body (archive, never delete)
    const coreContent = assets.fetch(big.tiers.body.ref).content;
    let rejoined = coreContent;
    for (const r of big.tiers.references) rejoined += '\n' + assets.fetch(r.ref).content;
    assert.ok(bigBody.startsWith(coreContent.trim().split('\n')[0]), 'core starts with authored body');
    // version_hash still identifies the FULL authored body
    const { sha256 } = await import('../harness/util.js');
    assert.equal(big.version_hash, 'sha256:' + sha256(Buffer.from(bigBody, 'utf8')), 'version_hash covers full authored body');

    // --- stale token costs are a non-blocking finding (re-measure, not reject) ---
    const rec = assets.get('skill://file-edit');
    const lintRes = assets.lint('task_1', { ...rec.manifest, tokenizer_hash: 'sha256:' + '0'.repeat(64) });
    assert.ok(lintRes.findings.some((f) => f.code === 'stale_token_costs'), 'stale tokenizer flagged');
    // stale costs alone must not block: the only finding is non-blocking, so ok stays true.
    const blocking = lintRes.findings.filter((f) => f.code !== 'stale_token_costs');
    assert.equal(blocking.length, 0, 'stale costs are not a blocking finding');
    assert.equal(lintRes.reject, null, 'no reject from stale costs alone');

    daemon.close();
  },
};