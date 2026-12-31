// T1.4 — model-driven dispatch: runTaskLoop drives a scripted StepOutput
// sequence through the broker (real files, real diff, real acceptance via
// spawnSync) and reaches `done` only when a non-worker's acceptance passes.
// Also: critique-retry on acceptance failure, no-progress block, budget block,
// schema-error block, update-claim passthrough, idempotent tool replay, and
// bounded inline results (full payload to CAS).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { TaskLoop } from '../harness/nodes/loop.js';
import { runTaskLoop } from '../harness/nodes/dispatch.js';
import { ToolBroker } from '../harness/broker/tools.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { BudgetLedger } from '../harness/budget.js';
import { makeSpec } from './fixtures/spec.js';

const BUGGY = `def total(xs):
    n = len(xs)
    acc = 0
    for i in range(n - 1):
        acc += xs[i]
    return acc
`;
const TEST = `from sum import total
assert total([1, 2, 3]) == 6, total([1, 2, 3])
assert total([]) == 0
assert total([5]) == 5
print('OK')
`;
// wrong fix first (critique-retry path): bump every element, off-by-one remains
const WRONG_DIFF = `--- a/sum.py
+++ b/sum.py
@@ -4,2 +4,2 @@
-    for i in range(n - 1):
-        acc += xs[i]
+    for i in range(n):
+        acc += xs[i] + 1
`;
const RIGHT_DIFF = `--- a/sum.py
+++ b/sum.py
@@ -4,2 +4,2 @@
-    for i in range(n):
-        acc += xs[i] + 1
+    for i in range(n):
+        acc += xs[i]
`;

function setupWorkspace(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'sum.py'), BUGGY);
  writeFileSync(join(dir, 'test_sum.py'), TEST);
}

function scripted(steps) {
  let i = 0;
  return async ({ nodeId, view, daemon, budget }) => {
    const s = steps[Math.min(i, steps.length - 1)];
    i++;
    if (s.blocked) return { blocked: s.blocked };
    if (s.schema_error) return { schema_error: s.schema_error };
    budget?.charge?.(nodeId, { tokens: s.tokens ?? 20, tool_calls: 1, wall_ms: 1 });
    return { step_output: s.so, binding_id: 'fake-binding', attempts: 1 };
  };
}

const claimReport = { variant: 'claim', claim: { kind: 'report', payload: { done: true } } };
const tool = (name, args) => ({ variant: 'tool_call', name, args });

export default {
  id: 'T1.4',
  name: 'model-driven dispatch: broker + non-worker acceptance + bounded blocks',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p')).open();
    const ws = join(tmp, 'ws');
    setupWorkspace(ws);
    daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running', spec: null } });

    const intent = 'drop://sha256:' + daemon.cas.put(Buffer.from('fix the off-by-one', 'utf8')).hash;
    const spec = makeSpec('task_d1', {
      raw_intent_ref: intent,
      acceptance: [{ id: 'ac_1', kind: 'test', runner_ref: 'python3 test_sum.py', expected: 'exit 0', threshold: null }],
      allowed_tools: ['fs.read', 'fs.apply_diff'],
      required_assets: [], deliverables: [],
    });
    const budget = new BudgetLedger(daemon, spec.budget);
    const gb = new GrantBroker();
    gb.grant('task_d1', spec.allowed_tools);
    const broker = new ToolBroker(daemon, { workspaceRoot: ws, grants: gb });
    const loop = new TaskLoop(daemon, { budget, grants: gb, id: 'task_d1', spec });
    loop.admit();

    // --- happy path with critique-retry: wrong fix -> acceptance fail -> right fix -> done
    const result = await runTaskLoop({
      daemon, loop, broker, spec, budget, maxSteps: 10,
      generate: scripted([
        { so: tool('fs.read', { path: 'sum.py' }) },
        { so: tool('fs.apply_diff', { path: 'sum.py', diff: WRONG_DIFF }) },
        { so: claimReport },
        { so: tool('fs.apply_diff', { path: 'sum.py', diff: RIGHT_DIFF }) },
        { so: claimReport },
      ]),
    });

    assert.equal(result.done, true, 'done after non-worker acceptance passes');
    assert.equal(result.reason, 'acceptance_passed');
    assert.equal(loop.status, 'done');
    assert.equal(result.receipts.length, 1);
    assert.equal(result.receipts[0].result, 'pass');
    assert.notEqual(result.receipts[0].executed_by_node, 'task_d1', 'acceptance re-run by a non-worker');
    assert.ok(result.receipts[0].executed_by_node.startsWith('runner_'));
    assert.equal(result.receipts[0].substrate.class, 'host-proc');
    const out = daemon.cas.get(result.receipts[0].output_ref.replace('drop://sha256:', ''));
    assert.match(String(out.toString('utf8')), /OK/);
    // critique-retry happened: an acceptance_fail observation is in the step log
    assert.ok(result.steps.some((s) => s.kind === 'acceptance_fail'), 'failed receipt fed back as critique');
    // workspace actually fixed
    assert.match(readFileSync(join(ws, 'sum.py'), 'utf8'), /range\(n\):/);
    assert.doesNotMatch(readFileSync(join(ws, 'sum.py'), 'utf8'), /\+ 1/);
    // ledger: claim report + acceptance run + view compiles
    const evs = daemon.log.readAll(0);
    assert.ok(evs.some((e) => e.kind === 'claim.sent' && e.payload.kind === 'report'));
    assert.ok(evs.some((e) => e.kind === 'acceptance.run'));
    assert.ok(evs.filter((e) => e.kind === 'view.compiled').length >= 5);
    // budget charged from the scripted usage
    assert.ok(budget.spent('task_d1').tokens >= 100);

    // --- idempotent replay: same stepId+tool+args -> recorded result, no new side effects
    const before = daemon.log.readAll(0).filter((e) => e.kind === 'step.executed' && e.payload.kind === 'tool').length;
    const replay = await broker.execute('task_d1', { name: 'fs.read', args: { path: 'sum.py' }, stepId: 'task_d1-s1' });
    assert.equal(replay.replayed, true, 'committed tool result replays');
    const after = daemon.log.readAll(0).filter((e) => e.kind === 'step.executed' && e.payload.kind === 'tool').length;
    assert.equal(after, before, 'replay adds no new tool event');

    // --- bounded inline: huge file -> truncated inline, full payload in CAS
    const big = 'x'.repeat(50_000);
    writeFileSync(join(ws, 'big.txt'), big);
    const rb = new ToolBroker(daemon, { workspaceRoot: ws });
    const res = await rb.execute('task_d1', { name: 'fs.read', args: { path: 'big.txt' } });
    assert.ok(res.inline.length < 2000, 'inline bounded');
    assert.match(res.inline, /truncated/);
    const full = daemon.cas.get(res.ref.replace('drop://sha256:', ''));
    assert.equal(JSON.parse(full.toString('utf8')).result.content.length, 50_000, 'full payload in CAS');

    // --- no-progress: identical calls -> critique then block
    const ws2 = join(tmp, 'ws2');
    setupWorkspace(ws2);
    const gb2 = new GrantBroker();
    gb2.grant('task_d2', ['fs.list']);
    const broker2 = new ToolBroker(daemon, { workspaceRoot: ws2, grants: gb2 });
    const loop2 = new TaskLoop(daemon, { id: 'task_d2', spec: makeSpec('task_d2', { acceptance: spec.acceptance, allowed_tools: ['fs.list'], required_assets: [], deliverables: [] }) });
    loop2.admit();
    const r2 = await runTaskLoop({
      daemon, loop: loop2, broker: broker2, spec: loop2.spec, maxSteps: 8,
      generate: scripted(Array.from({ length: 6 }, () => ({ so: tool('fs.list', { path: '.' }) }))),
    });
    assert.equal(r2.reason, 'no_progress');
    assert.equal(loop2.status, 'blocked');
    assert.ok(r2.steps.some((s) => s.kind === 'no_progress_critique'));

    // --- budget exhaustion blocks rather than loops
    const gb3 = new GrantBroker();
    gb3.grant('task_d3', ['fs.list']);
    const broker3 = new ToolBroker(daemon, { workspaceRoot: ws2, grants: gb3 });
    const spec3 = makeSpec('task_d3', { acceptance: spec.acceptance, allowed_tools: ['fs.list'], required_assets: [], deliverables: [] });
    const budget3 = new BudgetLedger(daemon, { ...spec3.budget, tokens: 30 });
    const loop3 = new TaskLoop(daemon, { budget: budget3, id: 'task_d3', spec: spec3 });
    loop3.admit();
    const r3 = await runTaskLoop({
      daemon, loop: loop3, broker: broker3, spec: spec3, budget: budget3, maxSteps: 8,
      generate: scripted(Array.from({ length: 6 }, () => ({ so: tool('fs.list', { path: '.' }), tokens: 20 }))),
    });
    assert.equal(r3.reason, 'budget_exhausted');
    assert.equal(loop3.status, 'blocked');

    // --- schema-error budget: three malformed outputs block, never loop
    const gb4 = new GrantBroker();
    gb4.grant('task_d4', ['fs.list']);
    const broker4 = new ToolBroker(daemon, { workspaceRoot: ws2, grants: gb4 });
    const loop4 = new TaskLoop(daemon, { id: 'task_d4', spec: makeSpec('task_d4', { acceptance: spec.acceptance, allowed_tools: ['fs.list'], required_assets: [], deliverables: [] }) });
    loop4.admit();
    const r4 = await runTaskLoop({
      daemon, loop: loop4, broker: broker4, spec: loop4.spec, maxSteps: 8,
      generate: scripted([{ schema_error: 'bad json' }, { schema_error: 'bad json' }, { schema_error: 'bad json' }]),
    });
    assert.equal(r4.reason, 'schema_error_budget');
    assert.equal(loop4.status, 'blocked');

    // --- update claim passes through without completing
    // (acceptance here is trivially-true so the subtest isolates the
    // update-claim semantics from workspace state)
    const trivialAcc = [{ id: 'ac_1', kind: 'test', runner_ref: 'true', expected: 'exit 0', threshold: null }];
    const gb5 = new GrantBroker();
    gb5.grant('task_d5', ['fs.list']);
    const broker5 = new ToolBroker(daemon, { workspaceRoot: ws2, grants: gb5 });
    const loop5 = new TaskLoop(daemon, { id: 'task_d5', spec: makeSpec('task_d5', { acceptance: trivialAcc, allowed_tools: ['fs.list'], required_assets: [], deliverables: [] }) });
    loop5.admit();
    const r5 = await runTaskLoop({
      daemon, loop: loop5, broker: broker5, spec: loop5.spec, maxSteps: 6,
      generate: scripted([
        { so: { variant: 'claim', claim: { kind: 'update', payload: { progress: 'started' } } } },
        { so: tool('fs.list', { path: '.' }) },
        { so: claimReport },
      ]),
    });
    assert.equal(r5.done, true, 'update claim did not complete; report did');
    assert.ok(r5.steps.some((s) => s.kind === 'model_step'));

    // --- grants are the only door: ungranted tool refused
    const refused = await broker5.execute('task_d5', { name: 'fs.read', args: { path: 'sum.py' }, stepId: 'x' })
      .catch((e) => e);
    assert.ok(refused instanceof Error && /not granted/.test(refused.message));

    daemon.close();
  },
};