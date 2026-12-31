// T4.5 — progressive local context (§5.5). A path-bearing tool call discovers
// workspace-local rules, attaches them as a task-scoped skill with the trigger
// path logged, and appends bounded material to the result. The pinned prefix
// does not churn; a second call in the same subtree dedupes; an over-cap body
// becomes a reload pointer; path escapes are rejected.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore } from '../harness/assets/store.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { ContextCompiler } from '../harness/context/compiler.js';
import { discoverLocalRules, wrapToolResult } from '../harness/context/progressive.js';
import { seedNode } from './fixtures/context.js';

export default {
  id: 'T4.5',
  name: 'progressive local context: discover, attach, dedup, pointer',
  async run({ tmp }) {
    // Build a real workspace with local rules.
    const ws = join(tmp, 'ws');
    mkdirSync(join(ws, '.graphene'), { recursive: true });
    mkdirSync(join(ws, 'src'), { recursive: true });
    const rulesBody = 'RULE: use tabs for indentation.\nRULE: never force-push to main.\nRULE: run tests before commit.\n';
    writeFileSync(join(ws, '.graphene', 'rules.md'), rulesBody);
    writeFileSync(join(ws, 'src', 'app.js'), 'console.log(1)\n');

    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't45' }).open();
    const assets = new AssetStore(daemon);
    const grants = new GrantBroker();
    grants.grant('task_1', ['fs.read', 'fs.apply_diff']);
    seedNode(daemon, { nodeId: 'task_1', spec: { required_assets: [] } });
    const compiler = new ContextCompiler(daemon, { assets, grants, contextLimit: 32768 });

    const prefixBefore = compiler.compile('task_1', { step: 1 }).prefix_hash;

    // --- first tool call in src/ discovers the root rules ---
    const d1 = discoverLocalRules(daemon, assets, { workspaceRoot: ws, toolPath: 'src/app.js', nodeId: 'task_1', step: 1, grants });
    assert.ok(d1, 'rules discovered');
    assert.equal(d1.deduped, false);
    assert.equal(d1.asset_id, 'skill://local/root');
    assert.equal(d1.trigger_path, 'src/app.js', 'trigger path logged');
    assert.ok(d1.content.includes('use tabs'), 'rules content read');

    // attached as a task-scoped skill with the trigger path in the reason
    const attachEv = daemon.events(0).find((e) => e.kind === 'asset.attached' && e.payload.asset_id === 'skill://local/root');
    assert.ok(attachEv, 'asset.attached emitted');
    assert.match(attachEv.payload.reason, /progressive-local-context:src\/app\.js/, 'reason carries trigger path');
    assert.ok(attachEv.payload.manifest_hash, 'manifest hash attached');
    assert.ok(daemon.state.nodes.task_1.active_attaches.some((a) => a.asset_id === 'skill://local/root'));

    // --- second call in the same subtree dedupes (no re-attach) ---
    const before = daemon.state.nodes.task_1.active_attaches.length;
    const d2 = discoverLocalRules(daemon, assets, { workspaceRoot: ws, toolPath: 'src/other.js', nodeId: 'task_1', step: 2, grants });
    assert.equal(d2.deduped, true, 'second discovery dedupes');
    assert.equal(daemon.state.nodes.task_1.active_attaches.length, before, 'no duplicate attach');

    // --- pinned prefix does not churn from a skill attach ---
    const prefixAfter = compiler.compile('task_1', { step: 3 }).prefix_hash;
    assert.equal(prefixAfter, prefixBefore, 'prefix_hash stable across progressive attach (skill slot is non-pinned)');

    // --- material appended to the tool result ---
    const wrapped = wrapToolResult('FILE CONTENT', d1);
    assert.match(wrapped, /FILE CONTENT/);
    assert.match(wrapped, /\[local rules attached: skill:\/\/local\/root/);
    assert.match(wrapped, /use tabs/);

    // --- over-cap body becomes a reload pointer that round-trips ---
    const ptrWrapped = wrapToolResult('FILE', d1, { inlineCap: 10 });
    assert.match(ptrWrapped, /ctx:\/\/fetch\//, 'over-cap body replaced by reload pointer');
    const pointerMatch = /ctx:\/\/fetch\/[^\s\]]+/.exec(ptrWrapped);
    const restored = assets.fetch(pointerMatch[0]);
    assert.equal(restored.hash, d1.version_hash, 'reloaded body hash identical');
    assert.equal(restored.content, rulesBody, 'reloaded content byte-identical');

    // --- a nested rules dir wins over the root for its subtree ---
    mkdirSync(join(ws, 'src', 'deep', '.graphene'), { recursive: true });
    writeFileSync(join(ws, 'src', 'deep', '.graphene', 'rules.md'), 'DEEP RULE: specific to deep.\n');
    const d3 = discoverLocalRules(daemon, assets, { workspaceRoot: ws, toolPath: 'src/deep/x.js', nodeId: 'task_1', step: 4, grants });
    assert.equal(d3.deduped, false, 'nested rules are a distinct asset');
    assert.notEqual(d3.asset_id, 'skill://local/root', 'nested rules get their own asset id');
    assert.ok(d3.content.includes('specific to deep'));

    // --- path escapes are rejected ---
    assert.throws(() => discoverLocalRules(daemon, assets, { workspaceRoot: ws, toolPath: '/etc/passwd', nodeId: 'task_1' }),
      undefined, 'absolute path rejected');
    assert.throws(() => discoverLocalRules(daemon, assets, { workspaceRoot: ws, toolPath: '../../etc', nodeId: 'task_1' }),
      undefined, 'parent escape rejected');

    daemon.close();
  },
};