// T4.2 — evidence re-execution. A worker's report claims an acceptance check
// passed; the evidence tier RE-EXECUTES the acceptance runner as a non-worker
// and catches the falsified claim. Worker self-verification is refused.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { submitMessage } from '../harness/graph/inbox.js';
import { seedNode } from './fixtures/context.js';
import { makeReport, reportRefs } from './fixtures/report.js';

function seedOrg(daemon) {
  daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running' } });
  daemon.emit('node.created', { node_id: 'task_1', payload: { kind: 'Task', parent: 'root_1', status: 'running' } });
  daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_1', edge_kind: 'owns' } });
}

export default {
  id: 'T4.2',
  name: 'falsified acceptance claim caught by non-worker re-run',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't42' }).open();
    seedOrg(daemon);
    const refs = reportRefs(daemon);

    const spec = {
      acceptance: [{ id: 'ac_1', kind: 'test', runner_ref: 'drop://x', expected: 'exit 0', threshold: null }],
      backend: { class: 'container', target_os: 'linux' },
    };

    // The worker claims ac_1 passed.
    const lyingReport = makeReport('task_1', {
      transcript_ref: refs.transcript_ref, evidence_refs: [refs.evidence_ref],
      acceptance_results: [{ acceptance_id: 'ac_1', result: 'pass', receipt_ref: null }],
    });

    // The truth: a non-worker re-run says ac_1 FAILS.
    const truthRunner = (acId) => (acId === 'ac_1' ? { pass: false, output_ref: null } : { pass: true });

    const res = submitMessage(daemon, {
      from: 'task_1', to: 'root_1', kind: 'report',
      payload: lyingReport, spec,
      verifierNode: 'verifier_1',          // non-worker
      runner: truthRunner,
      tiers: ['structural', 'evidence'],
    });

    assert.equal(res.result, 'fail', 'falsified claim caught');
    const rerun = res.receipts.find((r) => r.receipt.check_id === 'chk.evidence.acceptance_rerun.v1');
    assert.ok(rerun, 'acceptance re-run receipt present');
    assert.equal(rerun.receipt.result, 'fail');
    const falsified = rerun.receipt.findings.find((f) => f.code === 'falsified_acceptance_claim');
    assert.ok(falsified, 'falsified_acceptance_claim finding present: ' + JSON.stringify(rerun.receipt.findings));
    assert.match(falsified.detail, /claimed pass.*re-run.*fail/i, 'finding explains claimed-vs-actual');

    // The claim is delivered (auditable) but not actionable.
    const item = daemon.state.nodes.root_1.inbox.at(-1);
    assert.equal(item.actionable, false);
    assert.equal(item.result, 'fail');

    // message_ref on every receipt points at the claim event.
    for (const r of res.receipts) {
      assert.equal(r.receipt.message_ref, `event://${res.messageEvent.event_id}`);
    }

    // --- worker self-verification is refused ---
    const selfVerify = submitMessage(daemon, {
      from: 'task_1', to: 'root_1', kind: 'report',
      payload: makeReport('task_1', { transcript_ref: refs.transcript_ref, evidence_refs: [refs.evidence_ref], acceptance_results: [{ acceptance_id: 'ac_1', result: 'pass' }] }),
      verifierNode: 'task_1',             // the worker verifying itself
      runner: () => ({ pass: true }),
      tiers: ['structural', 'evidence'],
    });
    const selfReceipt = selfVerify.receipts.find((r) => r.receipt.check_id === 'chk.evidence.acceptance_rerun.v1');
    assert.ok(selfReceipt, 'self-verification produced a receipt');
    assert.equal(selfReceipt.receipt.result, 'fail');
    assert.ok(selfReceipt.receipt.findings.some((f) => f.code === 'worker_self_verification'),
      'worker_self_verification finding present');

    daemon.close();
  },
};