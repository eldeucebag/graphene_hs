// T1.1 — unsatisfiable acceptance never reaches `done`. A task whose
// acceptance fails (or is only self-reported by the worker) must terminate in
// blocked/failed, with the failed receipt fed back — never a false done.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { TaskLoop } from '../harness/nodes/loop.js';
import { makeSpec } from './fixtures/spec.js';

export default {
  id: 'T1.1',
  name: 'unsatisfiable acceptance never done',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't11' }).open();
    const spec = makeSpec('task_1');

    // --- runner that always fails (unsatisfiable acceptance) ---
    const failingRunner = (ac) => ({ pass: false, kind: 'deterministic', output_ref: null });

    const loop = new TaskLoop(daemon, { id: 'task_1', spec });
    loop.admit();
    assert.equal(loop.status, 'admitted');

    const res = loop.finish({ acceptance: spec.acceptance, runner: failingRunner, executedBy: 'verifier_1' });
    assert.equal(res.done, false, 'failing acceptance is not done');
    assert.equal(loop.status, 'blocked', 'terminal state is blocked, not done');
    assert.equal(res.reason, 'acceptance_failed');
    assert.ok(res.receipts.every((r) => r.result === 'fail'), 'every receipt records fail');
    assert.ok(daemon.state.nodes.task_1, 'node exists in projection');
    assert.equal(daemon.state.nodes.task_1.status, 'blocked');
    daemon.close();

    // --- worker self-report is refused even when the runner "passes" ---
    const d2 = new GraphDaemon(join(tmp, 'p2'), { projectName: 't11b' }).open();
    const spec2 = makeSpec('task_2');
    const passingRunner = (ac) => ({ pass: true, kind: 'deterministic' });
    const loop2 = new TaskLoop(d2, { id: 'task_2', spec: spec2 });
    loop2.admit();
    // executedBy === worker id must throw (non-worker re-execution invariant)
    assert.throws(
      () => loop2.finish({ acceptance: spec2.acceptance, runner: passingRunner, executedBy: 'task_2' }),
      /non-worker/,
      'self-reported acceptance refused',
    );
    assert.notEqual(loop2.status, 'done', 'never done via self-report');
    d2.close();

    // --- honest path: non-worker, all pass -> done (control) ---
    const d3 = new GraphDaemon(join(tmp, 'p3'), { projectName: 't11c' }).open();
    const spec3 = makeSpec('task_3');
    const loop3 = new TaskLoop(d3, { id: 'task_3', spec: spec3 });
    loop3.admit();
    const ok = loop3.finish({ acceptance: spec3.acceptance, runner: passingRunner, executedBy: 'verifier_3' });
    assert.equal(ok.done, true, 'passing non-worker acceptance is done');
    assert.equal(loop3.status, 'done');
    assert.equal(d3.state.nodes.task_3.status, 'done');
    d3.close();

    // --- empty acceptance set is refused (nothing can verify done) ---
    const d4 = new GraphDaemon(join(tmp, 'p4'), { projectName: 't11d' }).open();
    const loop4 = new TaskLoop(d4, { id: 'task_4' });
    loop4.admit();
    assert.throws(
      () => loop4.finish({ acceptance: [], runner: passingRunner, executedBy: 'v' }),
      /empty/,
      'empty acceptance refused',
    );
    d4.close();
  },
};