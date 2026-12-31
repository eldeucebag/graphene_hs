// T3.1 — script budget equality (no laundering). N inner calls charge N
// tool_calls to the node ledger through the same BudgetLedger as direct calls;
// the projection counters equal the measured inner-call count. Exhaustion
// denies further inner calls instead of laundering past the ledger.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ScriptBridge } from '../harness/sandbox/bridge.js';
import { DeterministicRuntime } from '../harness/sandbox/deterministic.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { BudgetLedger } from '../harness/budget.js';
import { seedNode } from './fixtures/context.js';

function makeExecutor(counter) {
  return (tool, args) => {
    counter.calls += 1;
    counter.tools.push(tool);
    return { ok: true, tool, echo: args };
  };
}

export default {
  id: 'T3.1',
  name: 'script inner calls charge the node budget (no laundering)',
  async run({ tmp }) {
    // --- N inner calls => N charges ---
    {
      const daemon = new GraphDaemon(join(tmp, 'eq'), { projectName: 't31' }).open();
      const grants = new GrantBroker();
      grants.grant('task_1', ['fs.read', 'fs.list', 'graph.query']);
      const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 1000, wall_ms: 1_000_000 });
      seedNode(daemon, { nodeId: 'task_1', spec: null });

      const counter = { calls: 0, tools: [] };
      const bridge = new ScriptBridge(daemon, {
        grants, budget, executor: makeExecutor(counter),
        runtime: new DeterministicRuntime(), config: {},
      });

      const N = 7;
      const code = { calls: Array.from({ length: N }, (_, i) => ({ tool: 'fs.read', args: { path: `f${i}.js` } })) };
      const res = await bridge.run({ nodeId: 'task_1', code });

      assert.equal(res.exit, 'ok');
      assert.equal(res.inner_calls, N, `${N} inner calls reported`);
      assert.equal(res.committed_calls, N);
      assert.equal(counter.calls, N, 'executor ran exactly N times');
      // The ledger (and projection) charged exactly N tool_calls — not 1 for
      // the script, not 0. This is the anti-laundering invariant.
      assert.equal(budget.spent('task_1').tool_calls, N, 'ledger tool_calls == inner calls');
      assert.equal(daemon.state.nodes.task_1.counters.tool_calls, N, 'projection counters == inner calls');
      // tokens were charged per call too
      assert.ok(budget.spent('task_1').tokens > 0, 'tokens charged per inner call');
      daemon.close();
    }

    // --- exhaustion denies instead of laundering ---
    {
      const daemon = new GraphDaemon(join(tmp, 'exh'), { projectName: 't31b' }).open();
      const grants = new GrantBroker();
      grants.grant('task_2', ['fs.read']);
      const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 3, wall_ms: 1_000_000 });
      seedNode(daemon, { nodeId: 'task_2', spec: null });

      const counter = { calls: 0, tools: [] };
      const bridge = new ScriptBridge(daemon, {
        grants, budget, executor: makeExecutor(counter),
        runtime: new DeterministicRuntime(), config: {},
      });

      const code = { calls: Array.from({ length: 8 }, (_, i) => ({ tool: 'fs.read', args: { path: `g${i}` } })) };
      const res = await bridge.run({ nodeId: 'task_2', code });

      assert.equal(res.exit, 'ok', 'script completes but later calls are denied');
      assert.equal(counter.calls, 3, 'executor ran only up to the budget limit');
      assert.equal(budget.spent('task_2').tool_calls, 3, 'ledger capped at limit');
      assert.equal(daemon.state.nodes.task_2.counters.tool_calls, 3, 'projection capped at limit');
      // 5 calls were denied for budget_exhausted
      assert.equal(res.denied_calls, 5, 'calls past the cap denied, not laundered');
      assert.ok(res.summary_inline.denied.every((d) => d.reason === 'budget_exhausted'), 'denial reason is budget_exhausted');
      daemon.close();
    }

    // --- inner-call cap (config limit) enforced independently of budget ---
    {
      const daemon = new GraphDaemon(join(tmp, 'cap'), { projectName: 't31c' }).open();
      const grants = new GrantBroker();
      grants.grant('task_3', ['fs.read']);
      const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 1000, wall_ms: 1_000_000 });
      seedNode(daemon, { nodeId: 'task_3', spec: null });
      const counter = { calls: 0, tools: [] };
      const bridge = new ScriptBridge(daemon, {
        grants, budget, executor: makeExecutor(counter),
        runtime: new DeterministicRuntime(),
        config: { limits: { script_inner_call_cap: 4 } },
      });
      const code = { calls: Array.from({ length: 10 }, (_, i) => ({ tool: 'fs.read', args: { path: `h${i}` } })) };
      const res = await bridge.run({ nodeId: 'task_3', code });
      assert.equal(counter.calls, 4, 'inner-call cap enforced');
      assert.equal(res.denied_calls, 6);
      assert.ok(res.summary_inline.denied.some((d) => d.reason === 'inner_call_cap'), 'cap denial logged');
      daemon.close();
    }
  },
};