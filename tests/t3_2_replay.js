// T3.2 — script replay idempotency. Re-executing the same script (same
// script_hash, same call sequence) hits the idempotency index and returns
// recorded CAS results: zero duplicate side effects, zero duplicate charges.
// The index is rebuilt from the event log, so it survives a bridge restart.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ScriptBridge, IdempotencyStore } from '../harness/sandbox/bridge.js';
import { DeterministicRuntime } from '../harness/sandbox/deterministic.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { BudgetLedger } from '../harness/budget.js';
import { seedNode } from './fixtures/context.js';

export default {
  id: 'T3.2',
  name: 'script replay produces zero duplicate side effects',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't32' }).open();
    const grants = new GrantBroker();
    grants.grant('task_1', ['fs.read', 'run.tests']);
    const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 1000, wall_ms: 1_000_000 });
    seedNode(daemon, { nodeId: 'task_1', spec: null });

    // Shared side-effect ledger: the executor records every real invocation.
    const sideEffects = [];
    const executor = (tool, args) => {
      sideEffects.push({ tool, args });
      return { ok: true, tool, result: `ran-${sideEffects.length}` };
    };
    const runtime = new DeterministicRuntime();
    const config = {};

    const code = {
      calls: [
        { tool: 'fs.read', args: { path: 'a.js' } },
        { tool: 'run.tests', args: { suite: 'unit' } },
        { tool: 'fs.read', args: { path: 'b.js' } },
      ],
    };

    // --- first execution: 3 real side effects ---
    const bridge1 = new ScriptBridge(daemon, { grants, budget, executor, runtime, config });
    const r1 = await bridge1.run({ nodeId: 'task_1', code });
    assert.equal(r1.exit, 'ok');
    assert.equal(r1.committed_calls, 3);
    assert.equal(sideEffects.length, 3, 'first run produced 3 side effects');
    const chargesAfterFirst = budget.spent('task_1').tool_calls;
    assert.equal(chargesAfterFirst, 3);

    // --- replay with a FRESH bridge (simulates restart): index rebuilt from log ---
    const bridge2 = new ScriptBridge(daemon, { grants, budget, executor, runtime, config });
    // Prove the store was rebuilt from the event log, not carried in memory.
    const store2 = new IdempotencyStore(daemon);
    assert.ok(store2.byKey.size >= 3, 'idempotency index rebuilt from event log');

    const r2 = await bridge2.run({ nodeId: 'task_1', code });
    assert.equal(r2.exit, 'ok');
    assert.equal(r2.replayed_calls, 3, 'all three calls replayed from the index');
    assert.equal(r2.committed_calls, 0, 'nothing re-committed on replay');
    // ZERO duplicate side effects: the executor was not invoked again.
    assert.equal(sideEffects.length, 3, 'no duplicate side effects on replay');
    // ZERO duplicate charges: budget did not move.
    assert.equal(budget.spent('task_1').tool_calls, chargesAfterFirst, 'no duplicate budget charges on replay');

    // Replay returns the recorded result payload (from CAS), identical shape.
    const replayedValue = r2.summary_inline;
    assert.equal(replayedValue.exit, 'ok');
    // The calls_ref log marks each call replayed.
    const callsLog = daemon.cas.getJSON(r2.calls_ref.replace('cas://sha256:', ''));
    assert.equal(callsLog.length, 3);
    assert.ok(callsLog.every((c) => c.replayed === true), 'every call logged as replayed');

    // --- a DIFFERENT script (new call_index/args) is NOT replayed ---
    const code2 = { calls: [{ tool: 'fs.read', args: { path: 'c.js' } }] };
    const r3 = await bridge2.run({ nodeId: 'task_1', code: code2 });
    assert.equal(r3.committed_calls, 1, 'distinct script commits fresh');
    assert.equal(sideEffects.length, 4, 'new script produced exactly one new side effect');
    assert.equal(budget.spent('task_1').tool_calls, 4, 'new script charged once more');

    daemon.close();
  },
};