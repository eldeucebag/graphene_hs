// T6.3 — integration gate. A task passing in isolation is NOT project-done if
// the post-merge regression fails. Auto-merge allowlist vs human approval.
// Post-merge acceptance is re-run by a non-worker.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { integrate, IntegrationError } from '../harness/nodes/integration.js';
import { seedNode } from './fixtures/context.js';

function seedOrg(daemon) {
  daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running' } });
  daemon.emit('node.created', { node_id: 'task_1', payload: { kind: 'Task', parent: 'root_1', status: 'verifying' } });
  daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_1', edge_kind: 'owns' } });
}

const passRunner = () => ({ pass: true });
const failRunner = () => ({ pass: false });

export default {
  id: 'T6.3',
  name: 'integration gate: post-merge regression + approval',
  async run({ tmp }) {
    // --- T6.3 core: isolation pass, post-merge regression FAIL => not done ---
    {
      const daemon = new GraphDaemon(join(tmp, 'a'), { projectName: 't63a' }).open();
      seedOrg(daemon);
      const res = await integrate({
        daemon, rootNode: 'root_1', taskId: 'task_1', workspace: '/tmp/ws', taskClass: 'code',
        acceptanceIds: ['ac_1'], acceptanceRunner: passRunner,   // passes in isolation
        regressionRunner: failRunner,                             // fails post-merge
        verifierNode: 'verifier_1',
      });
      assert.equal(res.acceptancePass, true, 'acceptance passes post-merge');
      assert.equal(res.regressionPass, false, 'regression fails post-merge');
      assert.equal(res.checksPass, false, 'checks fail');
      assert.equal(res.projectDone, false, 'T6.3: isolation pass + regression fail is NOT project-done');
      assert.equal(daemon.state.nodes.task_1.status, 'verifying', 'task not marked done');
      daemon.close();
    }

    // --- allowlisted class auto-merges on post-merge pass ---
    {
      const daemon = new GraphDaemon(join(tmp, 'b'), { projectName: 't63b' }).open();
      seedOrg(daemon);
      const res = await integrate({
        daemon, rootNode: 'root_1', taskId: 'task_1', workspace: '/tmp/ws', taskClass: 'tests',
        acceptanceIds: ['ac_1'], acceptanceRunner: passRunner, regressionRunner: passRunner,
        verifierNode: 'verifier_1',
      });
      assert.equal(res.projectDone, true, 'allowlisted + pass => project done');
      assert.equal(res.approvalKind, 'auto', 'auto-merged');
      assert.equal(daemon.state.nodes.task_1.status, 'done', 'task marked done');
      daemon.close();
    }

    // --- non-allowlisted needs human approval; denied => not done ---
    {
      const daemon = new GraphDaemon(join(tmp, 'c'), { projectName: 't63c' }).open();
      seedOrg(daemon);
      const denied = await integrate({
        daemon, rootNode: 'root_1', taskId: 'task_1', workspace: '/tmp/ws', taskClass: 'code',
        acceptanceIds: ['ac_1'], acceptanceRunner: passRunner, regressionRunner: passRunner,
        verifierNode: 'verifier_1', humanApproval: () => false,
      });
      assert.equal(denied.projectDone, false, 'human approval denied => not done');
      assert.equal(denied.approvalKind, 'pending');

      const approved = await integrate({
        daemon, rootNode: 'root_1', taskId: 'task_2x', workspace: '/tmp/ws', taskClass: 'code',
        acceptanceIds: ['ac_1'], acceptanceRunner: passRunner, regressionRunner: passRunner,
        verifierNode: 'verifier_1', humanApproval: () => true,
      });
      assert.equal(approved.projectDone, true, 'human approval granted => done');
      assert.equal(approved.approvalKind, 'human');
      daemon.close();
    }

    // --- post-merge acceptance re-run by the worker itself is refused ---
    {
      const daemon = new GraphDaemon(join(tmp, 'd'), { projectName: 't63d' }).open();
      seedOrg(daemon);
      await assert.rejects(
        () => integrate({
          daemon, rootNode: 'root_1', taskId: 'task_1', workspace: '/tmp/ws',
          acceptanceIds: ['ac_1'], acceptanceRunner: passRunner, regressionRunner: passRunner,
          verifierNode: 'task_1',   // the worker verifying itself
        }),
        IntegrationError,
        'worker self post-merge verification refused',
      );
      daemon.close();
    }

    // --- gate + merge are ledgered ---
    {
      const daemon = new GraphDaemon(join(tmp, 'e'), { projectName: 't63e' }).open();
      seedOrg(daemon);
      const res = await integrate({
        daemon, rootNode: 'root_1', taskId: 'task_1', workspace: '/tmp/ws', taskClass: 'lint',
        acceptanceIds: ['ac_1'], acceptanceRunner: passRunner, regressionRunner: passRunner,
        verifierNode: 'verifier_1',
      });
      const gateEvents = daemon.events(0).filter((e) => e.kind === 'mutation.committed' && e.payload.type === 'integration.gate');
      const mergeEvents = daemon.events(0).filter((e) => e.kind === 'mutation.committed' && e.payload.type === 'integration.merge');
      assert.equal(gateEvents.length, 1, 'gate event ledgered');
      assert.equal(mergeEvents.length, 1, 'merge event ledgered');
      assert.equal(gateEvents[0].payload.project_done, true);
      daemon.close();
    }
  },
};