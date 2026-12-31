// T4.3 — inbox delivery is receipt-gated and turn-boundary surfaced.
// Every message that enters an inbox carries a resolvable receipt set;
// `fail` and `needs_review` are both exercised; a message with no receipts is
// refused; parents consume at turn boundaries (consumed items drop out).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { submitMessage, beginTurn, consumeItem, inboxItemReceipted } from '../harness/graph/inbox.js';
import { validate } from '../harness/contracts/registry.js';
import { seedNode } from './fixtures/context.js';
import { makeReport, reportRefs } from './fixtures/report.js';

function seedOrg(daemon) {
  daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running' } });
  daemon.emit('node.created', { node_id: 'task_1', payload: { kind: 'Task', parent: 'root_1', status: 'running' } });
  daemon.emit('node.created', { node_id: 'task_2', payload: { kind: 'Task', parent: 'root_1', status: 'running' } });
  daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_1', edge_kind: 'owns' } });
  daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_2', edge_kind: 'owns' } });
}

const SPEC = { acceptance: [{ id: 'ac_1', kind: 'test', runner_ref: 'drop://x', expected: 'exit 0', threshold: null }], backend: { class: 'container', target_os: 'linux' } };

export default {
  id: 'T4.3',
  name: 'inbox delivery receipt-gated; fail/needs_review exercised',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't43' }).open();
    seedOrg(daemon);
    const refs = reportRefs(daemon);

    // --- msg1: honest pass ---
    const m1 = submitMessage(daemon, {
      from: 'task_1', to: 'root_1', kind: 'report',
      payload: makeReport('task_1', { transcript_ref: refs.transcript_ref, evidence_refs: [refs.evidence_ref], acceptance_results: [{ acceptance_id: 'ac_1', result: 'pass' }] }),
      spec: SPEC, verifierNode: 'verifier_1', runner: () => ({ pass: true }), samplingRate: 0.0,
    });
    assert.equal(m1.result, 'pass');

    // --- msg2: falsified -> fail ---
    const m2 = submitMessage(daemon, {
      from: 'task_1', to: 'root_1', kind: 'report',
      payload: makeReport('task_1', { transcript_ref: refs.transcript_ref, evidence_refs: [refs.evidence_ref], acceptance_results: [{ acceptance_id: 'ac_1', result: 'pass' }] }),
      spec: SPEC, verifierNode: 'verifier_1', runner: () => ({ pass: false }), samplingRate: 0.0,
    });
    assert.equal(m2.result, 'fail');

    // --- msg3: semantic needs_review (sampled) ---
    const m3 = submitMessage(daemon, {
      from: 'task_1', to: 'root_1', kind: 'report',
      payload: makeReport('task_1', { transcript_ref: refs.transcript_ref, evidence_refs: [refs.evidence_ref] }),
      verifierNode: 'verifier_1', samplingRate: 1.0,
      semanticVerifier: () => ({ verdict: 'needs_review' }),
    });
    assert.equal(m3.result, 'needs_review');

    // --- msg4/msg5: conflicting claims from task_2 -> needs_review (duplicates) ---
    const m4 = submitMessage(daemon, {
      from: 'task_2', to: 'root_1', kind: 'report',
      payload: makeReport('task_2', { transcript_ref: refs.transcript_ref, evidence_refs: [refs.evidence_ref], acceptance_results: [{ acceptance_id: 'ac_1', result: 'pass' }] }),
      spec: SPEC, verifierNode: 'verifier_1', runner: () => ({ pass: true }), samplingRate: 0.0,
    });
    assert.equal(m4.result, 'pass');
    const m5 = submitMessage(daemon, {
      from: 'task_2', to: 'root_1', kind: 'report',
      payload: makeReport('task_2', { transcript_ref: refs.transcript_ref, evidence_refs: [refs.evidence_ref], acceptance_results: [{ acceptance_id: 'ac_1', result: 'fail' }], deviations_from_spec: ['ac_1 regressed'] }),
      spec: SPEC, verifierNode: 'verifier_1', runner: () => ({ pass: false }), samplingRate: 0.0,
    });
    assert.equal(m5.result, 'needs_review', 'conflicting claims route to needs_review, not auto-decided');

    // --- every inbox item is receipted and resolvable ---
    const inbox = daemon.state.nodes.root_1.inbox;
    assert.equal(inbox.length, 5, 'all five messages delivered to root inbox');
    for (const item of inbox) {
      const r = inboxItemReceipted(daemon, item);
      assert.ok(r.ok, `inbox item ${item.id} receipted: ${r.reason}`);
      assert.ok(r.count >= 1);
      // each receipt payload validates against the VerifyReceipt contract
      for (const rec of item.receipts) {
        const ev = daemon.log.readAll(0).find((e) => e.event_id === rec.event_ref.replace(/^event:\/\//, ''));
        validate('verify_receipt', ev.payload);
      }
    }

    // --- result coverage + actionability ---
    const byId = Object.fromEntries(inbox.map((i) => [i.id, i]));
    const results = new Set(inbox.map((i) => i.result));
    assert.ok(results.has('pass') && results.has('fail') && results.has('needs_review'),
      'pass/fail/needs_review all exercised: ' + [...results].join(','));
    assert.equal(byId[m2.msgId].actionable, false, 'fail is not actionable');
    assert.equal(byId[m1.msgId].actionable, true);
    assert.equal(byId[m3.msgId].actionable, true, 'needs_review stays actionable (routed, not auto-decided)');

    // --- turn boundary + consumption ---
    let open = beginTurn(daemon, 'root_1');
    assert.equal(open.length, 5, 'all unconsumed at turn start');
    consumeItem(daemon, 'root_1', m3.msgId);
    open = beginTurn(daemon, 'root_1');
    assert.equal(open.length, 4, 'consumed item drops out');
    assert.ok(!open.some((i) => i.id === m3.msgId));
    // consumed item no longer surfaces in the compiler inbox slot
    assert.throws(() => consumeItem(daemon, 'root_1', m3.msgId), /already consumed|not found/);

    // --- refusal: no receipts => no inbox entry ---
    const refused = submitMessage(daemon, {
      from: 'task_1', to: 'root_1', kind: 'report',
      payload: makeReport('task_1', { ...refs }),
      verifierNode: 'verifier_1', tiers: [],   // no checks run => no receipts
    });
    assert.equal(refused.delivered, false, 'message with no receipts is refused');
    assert.ok(refused.refused, 'refusal reason recorded');
    assert.equal(daemon.state.nodes.root_1.inbox.length, 5, 'refused message did not enter inbox');

    daemon.close();
  },
};