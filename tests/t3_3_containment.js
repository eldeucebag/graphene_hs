// T3.3 — grant containment. A script cannot call an ungranted tool. On the
// deterministic path the attempt is routed to the bridge and logged as a
// `tool.denied` receipt; on the real QuickJS-WASM path containment is
// structural — ungranted tools are never bound into the VM, and zero Node
// APIs exist inside the sandbox.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ScriptBridge } from '../harness/sandbox/bridge.js';
import { DeterministicRuntime } from '../harness/sandbox/deterministic.js';
import { QuickJsRuntime } from '../harness/sandbox/quickjs.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { BudgetLedger } from '../harness/budget.js';
import { seedNode } from './fixtures/context.js';

export default {
  id: 'T3.3',
  name: 'grant containment: ungranted tools refused + logged',
  async run({ tmp }) {
    // --- deterministic path: attempts logged + rejected ---
    {
      const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't33' }).open();
      const grants = new GrantBroker();
      grants.grant('task_1', ['fs.read']);           // ONLY fs.read is granted
      const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 1000, wall_ms: 1_000_000 });
      seedNode(daemon, { nodeId: 'task_1', spec: null });

      const sideEffects = [];
      const executor = (tool, args) => { sideEffects.push(tool); return { ok: true, tool }; };
      const bridge = new ScriptBridge(daemon, { grants, budget, executor, runtime: new DeterministicRuntime(), config: {} });

      const code = {
        calls: [
          { tool: 'fs.read', args: { path: 'ok.js' } },        // granted
          { tool: 'fs.apply_diff', args: { path: 'x' } },      // NOT granted
          { tool: 'task.spawn', args: {} },                     // NOT granted
        ],
      };
      const res = await bridge.run({ nodeId: 'task_1', code });

      // Only the granted tool executed.
      assert.deepEqual(sideEffects, ['fs.read'], 'only granted tool reached the executor');
      // Both ungranted attempts were denied and logged.
      assert.equal(res.denied_calls, 2);
      const deniedTools = res.summary_inline.denied.map((d) => d.tool).sort();
      assert.deepEqual(deniedTools, ['fs.apply_diff', 'task.spawn']);
      assert.ok(res.summary_inline.denied.every((d) => d.reason === 'not_granted'));

      // tool.denied receipts are in the ledger.
      const deniedEvents = daemon.events(0).filter((e) => e.kind === 'tool.denied');
      assert.equal(deniedEvents.length, 2, 'two tool.denied events logged');
      assert.equal(daemon.state.counters.tool_denied, 2, 'denial counter folded');
      assert.ok(deniedEvents.every((e) => e.payload.reason === 'not_granted'));

      // Denied calls were NOT charged (no side effect, no budget).
      assert.equal(budget.spent('task_1').tool_calls, 1, 'only the granted call charged');
      daemon.close();
    }

    // --- QuickJS structural containment: ungranted tools do not exist in the VM ---
    {
      const daemon = new GraphDaemon(join(tmp, 'q'), { projectName: 't33q' }).open();
      const grants = new GrantBroker();
      grants.grant('task_q', ['fs.read']);
      const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 1000, wall_ms: 1_000_000 });
      seedNode(daemon, { nodeId: 'task_q', spec: null });
      const executor = (tool) => ({ ok: true, tool, content: 'FILE' });

      const rt = await new QuickJsRuntime({ memoryLimitMb: 64 }).instantiate();
      const bridge = new ScriptBridge(daemon, { grants, budget, executor, runtime: rt, config: {} });

      // A script that probes which globals exist. Only the granted tool is bound;
      // the ungranted one is undefined; Node APIs are absent.
      const script = `JSON.stringify({
        granted: typeof fs_read,
        ungranted: typeof fs_apply_diff,
        require: typeof require,
        process: typeof process,
        module: typeof module
      })`;
      // The bridge returns the script's value; but evalCode value extraction is
      // number/string only. Instead, have the script print the probe object.
      const printScript = `print(${script})`;
      const res = await bridge.run({ nodeId: 'task_q', code: printScript, fuelLimit: 100_000 });
      assert.equal(res.exit, 'ok', 'probe script ran: ' + (res.summary_inline.error ?? ''));
      const probeOut = JSON.parse(res.summary_inline.stdout.trim());
      assert.equal(probeOut.granted, 'function', 'granted tool fs_read IS bound');
      assert.equal(probeOut.ungranted, 'undefined', 'ungranted tool fs_apply_diff is NOT bound (structural)');
      assert.equal(probeOut.require, 'undefined', 'no Node require inside sandbox');
      assert.equal(probeOut.process, 'undefined', 'no Node process inside sandbox');
      assert.equal(probeOut.module, 'undefined', 'no Node module inside sandbox');

      // Calling an unbound global throws -> exit 'error' (script cannot escape).
      const escape = await bridge.run({ nodeId: 'task_q', code: 'fs_apply_diff("{}")', fuelLimit: 100_000 });
      assert.equal(escape.exit, 'error', 'calling an unbound (ungranted) global errors');

      // A granted call works and is charged through the ledger.
      const useTool = await bridge.run({ nodeId: 'task_q', code: 'print(fs_read("{\\"path\\":\\"a.js\\"}"))', fuelLimit: 100_000 });
      assert.equal(useTool.exit, 'ok');
      assert.match(useTool.summary_inline.stdout, /"ok":true/, 'granted tool executed in VM');
      assert.ok(budget.spent('task_q').tool_calls >= 1, 'QuickJS inner call charged the ledger');

      rt.dispose();
      daemon.close();
    }
  },
};