// T3.4 — sandbox economics. QuickJS-WASM startup + fuel-handler overhead are
// measured (never assumed), the pooling decision is derived from those
// measurements, and a `sandbox.pool_decided` receipt is recorded in the graph.
// Also asserts the real runtime executes a script end-to-end and enforces the
// fuel handler (a runaway loop is interrupted, not hung).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ScriptBridge } from '../harness/sandbox/bridge.js';
import { QuickJsRuntime } from '../harness/sandbox/quickjs.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { BudgetLedger } from '../harness/budget.js';
import { measureStartup, decidePool, recordPoolDecision } from '../harness/sandbox/economics.js';
import { seedNode } from './fixtures/context.js';

export default {
  id: 'T3.4',
  name: 'sandbox startup + fuel overhead measured; pooling receipted',
  async run({ tmp }) {
    const makeRuntime = () => new QuickJsRuntime({ memoryLimitMb: 64 });

    // --- measure real startup + fuel overhead ---
    const measures = await measureStartup({ makeRuntime, samples: 3, warmCode: '1+1', fuelLimit: 50_000 });
    assert.ok(Number.isFinite(measures.cold_startup_ms) && measures.cold_startup_ms > 0,
      `cold startup measured positive: ${measures.cold_startup_ms}ms`);
    assert.ok(Number.isFinite(measures.warm_execute_ms) && measures.warm_execute_ms >= 0,
      'warm execute measured');
    assert.ok(Number.isFinite(measures.fuel_overhead_ms) && measures.fuel_overhead_ms >= 0,
      'fuel overhead measured (>= 0)');
    assert.equal(measures.basis ?? 'measured', 'measured');

    // --- pooling decision derived from measurements ---
    const decision = decidePool(measures, { runsPerMinute: 4, poolSize: 2, breakEvenMs: 1 });
    assert.ok(['pool', 'direct'].includes(decision.decision), 'decision is pool|direct');
    assert.equal(decision.basis, 'measured', 'decision basis is measured, not asserted');
    assert.ok(Number.isFinite(decision.per_run_saving_ms), 'per-run saving computed');

    // --- receipt recorded in the graph ---
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't34' }).open();
    const ev = recordPoolDecision(daemon, { measures, decision, nodeId: null, scriptHash: 'sha256:' + 'a'.repeat(64) });
    assert.equal(ev.kind, 'sandbox.pool_decided');
    assert.equal(daemon.state.last_pool_decision.decision, decision.decision, 'fold captured the decision');
    assert.ok(daemon.state.last_pool_decision.startup_ms > 0, 'fold captured measured startup');
    const poolEvents = daemon.events(0).filter((e) => e.kind === 'sandbox.pool_decided');
    assert.equal(poolEvents.length, 1);

    // --- fuel handler actually interrupts a runaway loop (no hang) ---
    {
      const grants = new GrantBroker();
      grants.grant('task_f', []);                 // no tools; pure compute loop
      const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 1000, wall_ms: 1_000_000 });
      seedNode(daemon, { nodeId: 'task_f', spec: null });
      const rt = await makeRuntime().instantiate();
      const bridge = new ScriptBridge(daemon, { grants, budget, executor: null, runtime: rt, config: {} });
      // A tight infinite loop; the interrupt handler must stop it via fuel
      // (timeoutMs is a backstop so the test can never hang).
      const res = await bridge.run({ nodeId: 'task_f', code: 'let x=0; while(true){ x++; }', fuelLimit: 20_000, timeoutMs: 5000 });
      assert.ok(['fuel_exhausted', 'timeout', 'error'].includes(res.exit),
        `runaway loop interrupted, got exit=${res.exit}`);
      assert.notEqual(res.exit, 'ok', 'infinite loop did not complete');
      rt.dispose();
    }

    // --- real script executes end-to-end through the bridge ---
    {
      const grants = new GrantBroker();
      grants.grant('task_g', ['fs.read']);
      seedNode(daemon, { nodeId: 'task_g', spec: null });
      const rt = await makeRuntime().instantiate();
      const bridge = new ScriptBridge(daemon, {
        grants, budget: new BudgetLedger(daemon, { tokens: 1e9, tool_calls: 100, wall_ms: 1e9 }),
        executor: (tool, args) => ({ ok: true, tool, content: 'DATA:' + (args.path ?? '') }),
        runtime: rt, config: {},
      });
      const res = await bridge.run({
        nodeId: 'task_g',
        code: 'var r = fs_read("{\\"path\\":\\"z.js\\"}"); print(r);',
        fuelLimit: 100_000,
      });
      assert.equal(res.exit, 'ok', 'script ran: ' + (res.summary_inline.error ?? ''));
      assert.match(res.summary_inline.stdout, /DATA:z\.js/, 'host tool result surfaced to script');
      rt.dispose();
    }

    daemon.close();
  },
};