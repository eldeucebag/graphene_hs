// T7.1 — lean parity. The router picks the cheapest binding whose *measured*
// profile satisfies the requirements; a tier that cannot pass escalates (with
// the failing receipt as trigger) rather than lowering the bar; every decision
// is logged; parity is measured per tier against the threshold. Also exercises
// the probe suite mechanism (runProbes -> valid capability fields).
import assert from 'node:assert/strict';
import { ModelRegistry } from '../harness/models/registry.js';
import { groundProfile } from '../harness/models/profile.js';
import { Router } from '../harness/models/router.js';
import { runProbes } from '../harness/models/probes.js';
import { ModelClient } from '../harness/models/client.js';

const RUNTIME = { name: 'rt', version: '1', receipt_ref: 'event://runtime' };
const HARDWARE = { signature: 'sig', counters_ref: 'event://inv' };

// transport that serves /v1/models for grounding
const groundingTransport = async (url) => {
  if (String(url).endsWith('/models')) return { status: 200, json: { data: [{ id: 'm', max_model_len: 8192 }] }, text: '' };
  return { status: 200, json: { choices: [{ message: { content: 'ok' } }] }, text: '' };
};

async function profileFor(reg, id, caps) {
  return groundProfile({
    binding: reg.get(id), runtimeInfo: RUNTIME, hardware: HARDWARE,
    probeResults: { tokenizer_hash: 'tok', capabilities: caps, cost_latency_refs: [] }, decodingConfig: {},
  });
}

export default {
  id: 'T7.1',
  name: 'lean parity: routing, escalation, logging, probe mechanism',
  async run() {
    const reg = new ModelRegistry({
      default_binding: 'lean',
      tier_order: ['deterministic', 'local_small', 'local_large', 'external_api'],
      bindings: [
        { id: 'lean', tier: 'local_small', endpoint: { base_url: 'http://lean/v1', model: 'm' } },
        { id: 'heavy', tier: 'local_large', endpoint: { base_url: 'http://heavy/v1', model: 'm' } },
        { id: 'ext', tier: 'external_api', endpoint: { base_url: 'http://ext/v1', model: 'm' } },
      ],
    }, { transport: groundingTransport });

    const profiles = new Map();
    profiles.set('lean', await profileFor(reg, 'lean', { tool_call_validity: 0.50, edit_reliability: 0.40, recall_at_depth: [], planning_depth: 1, task_class_results: [{ class: 'code', pass_rate: 0.5, receipts: [] }] }));
    profiles.set('heavy', await profileFor(reg, 'heavy', { tool_call_validity: 0.95, edit_reliability: 0.90, recall_at_depth: [], planning_depth: 4, task_class_results: [{ class: 'code', pass_rate: 0.95, receipts: [] }] }));
    profiles.set('ext', await profileFor(reg, 'ext', { tool_call_validity: 0.99, edit_reliability: 0.95, recall_at_depth: [], planning_depth: 6, task_class_results: [{ class: 'code', pass_rate: 0.99, receipts: [] }] }));

    const decisions = [];
    const router = new Router({ registry: reg, profiles, config: { escalation_after_failures: 2, parity_threshold: 0.95 }, onDecision: (d) => decisions.push(d) });

    // --- routing: cheap binding that qualifies ---
    const easy = router.route({ requirements: { min_tool_call_validity: 0.4 }, taskId: 't_easy' });
    assert.equal(easy.chosen, 'lean', 'cheapest qualifying binding chosen');
    assert.equal(easy.reason, 'cheapest_qualifying');

    // --- routing: capability gap skips the lean tier ---
    const hard = router.route({ requirements: { min_tool_call_validity: 0.9 }, taskId: 't_hard' });
    assert.equal(hard.chosen, 'heavy', 'lean fails 0.9 validity => heavy chosen');
    assert.notEqual(hard.chosen, 'lean');

    // --- sticky: same task keeps its binding while it qualifies ---
    const again = router.route({ requirements: { min_tool_call_validity: 0.4 }, taskId: 't_easy' });
    assert.equal(again.chosen, 'lean', 'sticky keeps prior binding');
    assert.equal(again.reason, 'sticky');

    // --- no qualifying binding => blocked, not a lowered bar ---
    const none = router.route({ requirements: { min_tool_call_validity: 0.999 }, taskId: 't_none' });
    assert.equal(none.chosen, null, 'no binding meets an impossible requirement');
    assert.equal(none.reason, 'no_qualifying_binding');

    // --- escalation after repeated failure, with the receipt as trigger ---
    const f1 = router.recordFailure({ bindingId: 'lean', receipt_ref: 'event://fail-1' });
    assert.equal(f1.escalate, false, 'first failure below threshold');
    const f2 = router.recordFailure({ bindingId: 'lean', receipt_ref: 'event://fail-2' });
    assert.equal(f2.escalate, true, 'second failure crosses threshold');
    const esc = router.escalate({ requirements: { min_tool_call_validity: 0.4 }, taskId: 't_easy', fromBindingId: 'lean', receipt_ref: 'event://fail-2' });
    assert.equal(esc.next_binding, 'heavy', 'escalates to the next heavier qualifying tier');
    assert.equal(esc.escalated, true);
    assert.equal(esc.trigger_receipt, 'event://fail-2', 'failing receipt is the escalation trigger');
    assert.ok(decisions.some((d) => d.reason === 'escalate_after_failure'), 'escalation decision logged');
    assert.ok(decisions.every((d) => d.decision_id && d.chosen !== undefined), 'every decision carries id + chosen');

    // --- parity measurement ---
    const parity = router.parity([
      { tier: 'local_small', passed: true }, { tier: 'local_small', passed: true }, { tier: 'local_small', passed: true },
      { tier: 'local_large', passed: true }, { tier: 'local_large', passed: false },
    ]);
    assert.equal(parity.by_tier.local_small.rate, 1.0);
    assert.equal(parity.by_tier.local_large.rate, 0.5, '1 of 2 local_large results passed');
    assert.equal(parity.meets_threshold, false, 'local_large below 0.95 => parity not met');

    // --- probe suite mechanism: runProbes -> valid capability fields ---
    const chatTransport = async (url, opts) => {
      const body = JSON.parse(opts.body);
      const last = body.messages[body.messages.length - 1].content;
      // tool-call probe
      if (body.tools) return { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: 'read_file', arguments: JSON.stringify({ path: 'a' }) } }] } }] }, text: '' };
      // recall probe: echo the planted fact
      if (last.includes('RECALL')) return { status: 200, json: { choices: [{ message: { content: 'the fact is BLUE-7' } }] }, text: '' };
      return { status: 200, json: { choices: [{ message: { content: 'ok' } }] }, text: '' };
    };
    const client = new ModelClient({ base_url: 'http://x/v1', model: 'm', transport: chatTransport });
    const probeResults = await runProbes(client, {
      config: { recall_depths: [2] },
      fixtures: {
        tokenizer_hash: 'tok-probe',
        tool_call: { cases: [{ messages: [{ role: 'user', content: 'read a' }], tools: [{ type: 'function' }], expected_tool: { name: 'read_file' }, expected_args: { path: 'a' } }] },
        recall: { depths: [2], by_depth: { 2: [{ messages: [{ role: 'user', content: 'RECALL the fact' }], expected_facts: ['BLUE-7'] }] } },
        edit: { cases: [{ messages: [{ role: 'user', content: 'fix' }], expected_contains: ['ok'] }] },
        planning: { depth: 3 },
      },
    });
    assert.equal(probeResults.tokenizer_hash, 'tok-probe');
    assert.equal(probeResults.capabilities.tool_call_validity, 1.0, 'valid tool call scored');
    assert.equal(probeResults.capabilities.recall_at_depth[0].recall, 1.0, 'recall at depth scored');
    assert.equal(probeResults.capabilities.edit_reliability, 1.0);
    assert.equal(probeResults.capabilities.planning_depth, 3);
    assert.ok(probeResults.cost_latency_refs.length >= 1, 'latency evidence recorded');
  },
};