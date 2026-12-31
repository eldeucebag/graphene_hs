// One live generateStep against PolyStrata through the wired path:
// grounded profile → router → client → StepOutput parse → ledger.
// First call pays cold prefill (~minutes); the shared system-prompt prefix is
// cached for subsequent steps (§5.3).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

const HS = new URL('.', import.meta.url).pathname; // repo root, location-independent
const { GraphDaemon } = await import(join(HS, 'harness/graph/daemon.js'));
const { ModelRegistry } = await import(join(HS, 'harness/models/registry.js'));
const { Router } = await import(join(HS, 'harness/models/router.js'));
const { generateStep, loadProfiles } = await import(join(HS, 'harness/models/generate.js'));
const { BudgetLedger } = await import(join(HS, 'harness/budget.js'));

const root = join(HS, 'project');
const cfg = yaml.load(readFileSync(join(HS, 'config.yaml'), 'utf8'));
const reg = new ModelRegistry(cfg.models);
const profiles = loadProfiles(join(root, 'profiles'), reg);
console.log('grounded profiles:', JSON.stringify([...profiles.keys()]));

const daemon = new GraphDaemon(root).open();
daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running' } });
daemon.emit('node.created', { node_id: 'task_demo1', payload: { kind: 'Task', parent: 'root_1', status: 'running' } });
daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_demo1', edge_kind: 'owns' } });

const budget = new BudgetLedger(daemon, { tokens: 100_000, tool_calls: 10, wall_ms: 1_800_000 });
const router = new Router({ registry: reg, profiles, config: { escalation_after_failures: 2, parity_threshold: 0.95 } });

const t0 = Date.now();
const r = await generateStep({
  router, registry: reg, profiles,
  requirements: {},
  nodeId: 'task_demo1',
  view: 'Goal: acknowledge this step. Reply with a claim whose payload is {"status":"ok","note":"<one short sentence>"}',
  daemon, budget,
  maxTokens: 128,
});
console.log(JSON.stringify({
  wall_s: +((Date.now() - t0) / 1000).toFixed(1),
  binding: r.binding_id ?? null,
  chosen_tier: r.decision?.chosen_tier ?? null,
  attempts: r.attempts ?? null,
  latency_ms: r.latency_ms ?? null,
  usage: r.usage ?? null,
  step_output: r.step_output ?? null,
  schema_error: r.schema_error ?? null,
  blocked: r.blocked ?? null,
  spent: budget.spent('task_demo1'),
}, null, 2));
daemon.close();