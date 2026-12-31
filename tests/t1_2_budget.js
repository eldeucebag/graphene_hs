// T1.2 — budget exhaustion blocks rather than loops, and projection counters
// equal measured spend (the ledger charges through budget.spent, the fold
// accumulates, and spent() reads back exactly what was charged).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { BudgetLedger } from '../harness/budget.js';
import { TaskLoop } from '../harness/nodes/loop.js';
import { makeSpec } from './fixtures/spec.js';

export default {
  id: 'T1.2',
  name: 'budget exhaustion blocks; counters equal measured spend',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't12' }).open();
    const budget = new BudgetLedger(daemon, { tokens: 1000, tool_calls: 50, wall_ms: 600000 });
    const spec = makeSpec('task_b');
    const loop = new TaskLoop(daemon, { id: 'task_b', spec, budget });
    loop.admit(); // node must exist before spend is charged

    // --- charge below threshold ---
    budget.charge('task_b', { tokens: 600, tool_calls: 10, wall_ms: 1000 });
    assert.deepEqual(budget.spent('task_b'), { tokens: 600, tool_calls: 10, wall_ms: 1000 });
    assert.equal(budget.exhausted('task_b'), false, 'not exhausted at 60%');
    assert.equal(budget.pressureNote('task_b'), null, 'no pressure note below 70%');

    // --- pressure note appears past the soft threshold ---
    budget.charge('task_b', { tokens: 150 }); // -> 750 = 75%
    const note = budget.pressureNote('task_b');
    assert.ok(note && /tokens at 75%/.test(note), 'pressure note at 75%: ' + note);
    assert.equal(budget.exhausted('task_b'), false, 'still not exhausted at 75%');

    // --- charge past the hard limit ---
    budget.charge('task_b', { tokens: 500, tool_calls: 40 }); // tokens 1250, tool_calls 50
    assert.equal(budget.spent('task_b').tokens, 1250, 'spent reads back measured total');
    assert.equal(budget.exhausted('task_b'), true, 'exhausted once an axis hits its limit');

    // --- projection counters equal measured spend (the T1.2 invariant) ---
    const counters = daemon.state.nodes.task_b.counters;
    assert.equal(counters.tokens, 1250, 'projection tokens == sum of charges');
    assert.equal(counters.tool_calls, 50, 'projection tool_calls == sum of charges');
    assert.equal(counters.wall_ms, 1000, 'projection wall_ms == sum of charges');

    // --- exhausted node blocks instead of looping, even with passing acceptance ---
    const res = loop.finish({
      acceptance: spec.acceptance,
      runner: () => ({ pass: true, kind: 'deterministic' }),
      executedBy: 'verifier_b',
    });
    assert.equal(res.done, false, 'exhausted node is not done');
    assert.equal(res.reason, 'budget_exhausted');
    assert.equal(loop.status, 'blocked', 'terminal state is blocked, not done');
    assert.equal(daemon.state.nodes.task_b.status, 'blocked');
    daemon.close();

    // --- charge hygiene: empty/unknown spend is a no-op ---
    const d2 = new GraphDaemon(join(tmp, 'p2'), { projectName: 't12b' }).open();
    const b2 = new BudgetLedger(d2, { tokens: 100 });
    const loop2 = new TaskLoop(d2, { id: 'n' });
    loop2.admit();
    assert.equal(b2.charge('n', {}), null, 'empty spend returns null');
    assert.equal(b2.charge('n', { tokens: -5, bogus: 3 }), null, 'negative/unknown spend ignored');
    assert.equal(b2.spent('n').tokens, 0);
    b2.charge('n', { tokens: 100 });
    assert.equal(b2.exhausted('n'), true, 'hits limit exactly at 100/100');
    d2.close();
  },
};