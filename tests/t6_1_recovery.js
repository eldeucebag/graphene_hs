// T6.1 — kill recovery. A node killed mid-task is marked interrupted (not a
// zombie); resuming replays committed side effects from the idempotency index
// (rebuilt from the event log) so zero side effects are duplicated.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ScriptBridge } from '../harness/sandbox/bridge.js';
import { DeterministicRuntime } from '../harness/sandbox/deterministic.js';
import { GrantBroker } from '../harness/broker/grants.js';
import { BudgetLedger } from '../harness/budget.js';
import { recover, committedKeys, noProgress } from '../harness/supervise/recovery.js';
import { seedNode } from './fixtures/context.js';

export default {
  id: 'T6.1',
  name: 'kill recovery: interrupted + zero duplicate side effects',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't61' }).open();
    const grants = new GrantBroker();
    grants.grant('task_1', ['fs.read']);
    const budget = new BudgetLedger(daemon, { tokens: 1_000_000, tool_calls: 100, wall_ms: 1_000_000 });
    seedNode(daemon, { nodeId: 'task_1', spec: null });   // status running, heartbeat = now

    // Shared side-effect ledger across "restarts".
    const sideEffects = [];
    const executor = (tool, args) => { sideEffects.push({ tool, path: args.path }); return { ok: true, tool }; };
    const code = { calls: [{ tool: 'fs.read', args: { path: 'a.js' } }, { tool: 'fs.read', args: { path: 'b.js' } }] };

    // --- pre-kill: two committed side effects ---
    const bridge1 = new ScriptBridge(daemon, { grants, budget, executor, runtime: new DeterministicRuntime(), config: {} });
    const r1 = await bridge1.run({ nodeId: 'task_1', code });
    assert.equal(r1.exit, 'ok');
    assert.equal(sideEffects.length, 2, 'two side effects before kill');
    assert.equal(committedKeys(daemon, 'task_1').length, 2, 'two idempotency keys committed');

    // --- simulate kill: time advances past the heartbeat timeout ---
    const { interrupted } = recover(daemon, { now: Date.now() + 200_000, heartbeatTimeoutMs: 120_000 });
    assert.ok(interrupted.includes('task_1'), 'stale running node marked interrupted');
    assert.equal(daemon.state.nodes.task_1.status, 'interrupted', 'node is interrupted, not a zombie');

    // --- resume with a FRESH bridge: idempotency index rebuilt from the log ---
    const bridge2 = new ScriptBridge(daemon, { grants, budget, executor, runtime: new DeterministicRuntime(), config: {} });
    const r2 = await bridge2.run({ nodeId: 'task_1', code });
    assert.equal(r2.replayed_calls, 2, 'both calls replayed from the index');
    assert.equal(r2.committed_calls, 0, 'nothing re-committed');
    // ZERO duplicate side effects: the executor was not invoked again.
    assert.equal(sideEffects.length, 2, 'no duplicate side effects after recovery+resume');

    // --- a genuinely new script still executes (recovery didn't freeze the node) ---
    const r3 = await bridge2.run({ nodeId: 'task_1', code: { calls: [{ tool: 'fs.read', args: { path: 'c.js' } }] } });
    assert.equal(r3.committed_calls, 1, 'new work still commits');
    assert.equal(sideEffects.length, 3, 'new side effect only for the new call');

    // --- no-progress detection ---
    assert.equal(noProgress(['h1', 'h1', 'h1'], 3), true, 'repeated identical hashes => no progress');
    assert.equal(noProgress(['h1', 'h2', 'h3'], 3), false, 'varied hashes => progress');
    assert.equal(noProgress(['h1'], 3), false, 'window not filled => false');

    daemon.close();
  },
};