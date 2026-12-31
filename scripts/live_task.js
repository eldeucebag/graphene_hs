#!/usr/bin/env node
// Live integration exercise (plan §23.1 worked trace): a real multi-step task
// on PolyStrata through the wired path — TaskLoop.admit -> runTaskLoop
// (generateStep -> tool broker -> non-worker acceptance) with budget.
//
// Usage: node scripts/live_task.js [--project DIR] [--max-steps N]
// Writes its receipt to <project>/runs/live_task_<ts>.json and emits every
// step to the project graph ledger.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

const HS = new URL('..', import.meta.url).pathname;
const { GraphDaemon } = await import(join(HS, 'harness/graph/daemon.js'));
const { TaskLoop } = await import(join(HS, 'harness/nodes/loop.js'));
const { runTaskLoop } = await import(join(HS, 'harness/nodes/dispatch.js'));
const { ToolBroker } = await import(join(HS, 'harness/broker/tools.js'));
const { GrantBroker } = await import(join(HS, 'harness/broker/grants.js'));
const { HostProcBackend } = await import(join(HS, 'harness/backends/host_proc.js'));
const { BudgetLedger } = await import(join(HS, 'harness/budget.js'));
const { ModelRegistry } = await import(join(HS, 'harness/models/registry.js'));
const { Router } = await import(join(HS, 'harness/models/router.js'));
const { loadProfiles } = await import(join(HS, 'harness/models/generate.js'));
const { generateStep } = await import(join(HS, 'harness/models/generate.js'));
const { makeSpec } = await import(join(HS, 'tests/fixtures/spec.js'));

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const projectRoot = join(HS, flag('project', 'project'));
const maxSteps = Number(flag('max-steps', 10));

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

// --- workspace (fresh each run: the exercise is reproducible) -------------
const ws = join(projectRoot, 'workspaces', 'task_live1');
mkdirSync(ws, { recursive: true });
writeFileSync(join(ws, 'sum.py'), BUGGY);
writeFileSync(join(ws, 'test_sum.py'), TEST);
writeFileSync(join(ws, 'NOTE.txt'), 'Workspace for the live integration exercise. Fix total() in sum.py; do not touch test_sum.py.\n');

const daemon = new GraphDaemon(projectRoot).open();
if (!daemon.state.nodes.root_1) {
  daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running', spec: null } });
}

// --- model stack: grounded profiles + router (PolyStrata live tier) -------
const cfg = yaml.load(readFileSync(join(HS, 'config.yaml'), 'utf8'));
const reg = new ModelRegistry(cfg.models);
const profiles = loadProfiles(join(projectRoot, 'profiles'), reg);
const router = new Router({
  registry: reg, profiles,
  config: { escalation_after_failures: 2, parity_threshold: 0.95 },
});

const intent = 'drop://sha256:' + daemon.cas.put(Buffer.from('fix the off-by-one in total() so test_sum.py passes', 'utf8')).hash;
const spec = makeSpec('task_live1', {
  goal: 'Fix the off-by-one in total() in sum.py so that test_sum.py passes. Make the minimal change with fs.apply_diff, then claim a report.',
  raw_intent_ref: intent,
  acceptance: [{ id: 'ac_1', kind: 'test', runner_ref: 'python3 test_sum.py', expected: 'exit 0', threshold: null }],
  allowed_tools: ['fs.read', 'fs.list', 'fs.apply_diff', 'run.tests'],
  required_assets: [], deliverables: [],
  // generous exercise budget: cold PolyStrata calls run minutes; the exercise
  // must not die on wall-clock budget mid-trace
  budget: { tokens: 400_000, tool_calls: 60, wall_ms: 3_600_000, spawn_depth: 2, fanout: 4 },
});

const budget = new BudgetLedger(daemon, spec.budget);
const gb = new GrantBroker();
gb.grant('task_live1', spec.allowed_tools);
const broker = new ToolBroker(daemon, { workspaceRoot: ws, grants: gb, hostProc: new HostProcBackend({ workspaceRoot: ws }) });
const loop = new TaskLoop(daemon, { budget, grants: gb, id: 'task_live1', spec });
loop.admit();

const t0 = Date.now();
const result = await runTaskLoop({
  daemon, loop, broker, spec, budget, maxSteps,
  generate: (a) => generateStep({
    ...a, router, registry: reg, profiles,
    requirements: {}, maxTokens: 256, repairRetries: 2,
  }),
});
const wall = +((Date.now() - t0) / 1000).toFixed(1);

const receipt = {
  ts: new Date().toISOString(),
  kind: 'live_integration',
  plan_ref: '§23.1 worked trace',
  wall_s: wall,
  done: result.done,
  reason: result.reason,
  status: loop.status,
  steps: result.steps.map((s) => (s.kind === 'tool' ? `tool:${s.name}:${s.ok}` : s.kind + (s.acceptance_id ? `:${s.acceptance_id}` : ''))),
  receipts: result.receipts.map((r) => ({ ac: r.acceptance_id, result: r.result, by: r.executed_by_node, out: r.output_ref })),
  spent: budget.spent('task_live1'),
  transcript: result.transcriptRef ?? null,
  sum_py_after: readFileSync(join(ws, 'sum.py'), 'utf8'),
};
mkdirSync(join(projectRoot, 'runs'), { recursive: true });
const outPath = join(projectRoot, 'runs', `live_task_${Date.now()}.json`);
writeFileSync(outPath, JSON.stringify(receipt, null, 2));
console.log(JSON.stringify({ ...receipt, sum_py_after: undefined }, null, 2));
console.log('receipt:', outPath);
daemon.close();