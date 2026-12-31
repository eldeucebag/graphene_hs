// T7.4 — generation wiring: router → client → StepOutput (§4.2, §7.1, §12.2).
// Deterministic under an injected transport: valid parse, the bounded repair
// loop with the parse error as the next observation, schema_error past the
// retry budget (never an infinite retry), routing integration, ledgered
// events, and budget charged from server-reported usage — measured, not
// estimated.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ModelRegistry } from '../harness/models/registry.js';
import { Router } from '../harness/models/router.js';
import { generateStep, extractJson } from '../harness/models/generate.js';
import { groundProfile } from '../harness/models/profile.js';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { BudgetLedger } from '../harness/budget.js';
import { seedNode } from './fixtures/context.js';

const RUNTIME = { name: 'fake-rt', version: '1', receipt_ref: 'event://rt' };
const HARDWARE = { signature: 'sig', counters_ref: 'event://inv' };
const GOOD_CLAIM = '{"variant":"claim","claim":{"kind":"report","payload":{"ok":true}}}';

function makeTransport(scripted) {
  let i = 0;
  const calls = [];
  const transport = async (url, opts) => {
    if (String(url).endsWith('/models')) {
      return { status: 200, json: { data: [{ id: 'fake-model', max_model_len: 4096 }] }, text: '' };
    }
    const body = JSON.parse(opts.body);
    calls.push(body);
    const reply = scripted[Math.min(i, scripted.length - 1)];
    i++;
    return {
      status: 200,
      json: {
        id: 'chatcmpl-test', model: body.model,
        choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
      text: '',
    };
  };
  return { transport, calls };
}

async function stack(bindings, caps, scripted) {
  const { transport, calls } = makeTransport(scripted);
  const reg = new ModelRegistry(
    { default_binding: bindings[0].id, tier_order: ['local_small', 'local_large', 'external_api'], bindings },
    { transport },
  );
  const profiles = new Map();
  for (const b of bindings) {
    profiles.set(b.id, await groundProfile({
      binding: reg.get(b.id), runtimeInfo: RUNTIME, hardware: HARDWARE,
      probeResults: { tokenizer_hash: 'tok', capabilities: caps[b.id], cost_latency_refs: [] },
      decodingConfig: {},
    }));
  }
  const router = new Router({ registry: reg, profiles, config: { escalation_after_failures: 2, parity_threshold: 0.95 } });
  return { reg, registry: reg, profiles, router, calls };
}

const B_FAST = { id: 'fast', tier: 'local_small', endpoint: { base_url: 'http://fake/v1', model: 'fake-model' } };
const B_STRONG = { id: 'strong', tier: 'local_large', endpoint: { base_url: 'http://fake2/v1', model: 'fake-model' } };
const CAPS_HI = { tool_call_validity: 0.95, edit_reliability: 0.9, recall_at_depth: [], planning_depth: 4, task_class_results: [] };
const CAPS_LO = { tool_call_validity: 0.5, edit_reliability: 0.4, recall_at_depth: [], planning_depth: 1, task_class_results: [] };

export default {
  id: 'T7.4',
  name: 'generation wiring: router → client → StepOutput with bounded repair',
  async run({ tmp }) {
    // --- extractJson unit ---
    assert.deepEqual(extractJson('{"variant":"claim","claim":{}}'), { variant: 'claim', claim: {} });
    assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(extractJson('Sure! {"a":{"b":2}} hope that helps'), { a: { b: 2 } });
    assert.deepEqual(extractJson('{"s":"{ } }"}'), { s: '{ } }' }, 'braces inside strings do not unbalance');
    assert.throws(() => extractJson('no json here'));
    assert.throws(() => extractJson('{"a": '));
    assert.throws(() => extractJson(''));

    // --- valid tool_call step ---
    {
      const s = await stack([B_FAST], { fast: CAPS_HI }, ['{"variant":"tool_call","name":"fs.read","args":{"path":"a.txt"}}']);
      const r = await generateStep({ ...s, requirements: { min_tool_call_validity: 0.9 }, nodeId: 'task_g1', view: 'Goal: read a.txt' });
      assert.equal(r.step_output.variant, 'tool_call');
      assert.equal(r.step_output.name, 'fs.read');
      assert.equal(r.binding_id, 'fast');
      assert.equal(r.attempts, 1);
      assert.equal(r.usage.total_tokens, 15);
      // the system prompt is the stable shared prefix across steps (§5.3)
      assert.match(s.calls[0].messages[0].content, /ONLY one JSON object/);
    }

    // --- bounded repair loop: prose → fenced valid claim ---
    {
      const s = await stack([B_FAST], { fast: CAPS_HI }, ['Sorry, I cannot do that.', '```json\n' + GOOD_CLAIM + '\n```']);
      const r = await generateStep({ ...s, requirements: {}, nodeId: 'task_g2', view: 'Goal: report' });
      assert.equal(r.step_output.variant, 'claim');
      assert.equal(r.attempts, 2, 'repaired on attempt 2');
      const repairObs = s.calls[1].messages.find((m) => m.role === 'user' && /not a valid StepOutput/.test(m.content));
      assert.ok(repairObs, 'parse error fed back as the next observation (§4.2)');
    }

    // --- schema_error after the retry budget (persistent garbage) ---
    {
      const s = await stack([B_FAST], { fast: CAPS_HI }, ['total garbage']);
      const r = await generateStep({ ...s, requirements: {}, nodeId: 'task_g3', view: 'Goal: x', repairRetries: 2 });
      assert.equal(r.step_output, null);
      assert.ok(r.schema_error, 'schema_error reported, not an infinite retry');
      assert.equal(r.attempts, 3, 'initial + 2 repairs');
      assert.equal(s.calls.length, 3);
    }

    // --- schema violation (tool name outside the grammar enum) ---
    {
      const s = await stack([B_FAST], { fast: CAPS_HI }, ['{"variant":"tool_call","name":"rm.-rf","args":{}}']);
      const r = await generateStep({ ...s, requirements: {}, nodeId: 'task_g4', view: 'Goal: x' });
      assert.equal(r.step_output, null);
      assert.ok(r.schema_error);
    }

    // --- routing integration: capability gap picks the stronger tier ---
    {
      const s = await stack([B_FAST, B_STRONG], { fast: CAPS_LO, strong: CAPS_HI }, [GOOD_CLAIM]);
      const r = await generateStep({ ...s, requirements: { min_tool_call_validity: 0.9 }, nodeId: 'task_g5', view: 'Goal: y' });
      assert.equal(r.decision.chosen, 'strong');
      assert.equal(r.binding_id, 'strong');
    }

    // --- no qualifying binding: blocked without spending a call ---
    {
      const s = await stack([B_FAST], { fast: CAPS_LO }, [GOOD_CLAIM]);
      const r = await generateStep({ ...s, requirements: { min_tool_call_validity: 0.999 }, nodeId: 'task_g6', view: 'Goal: z' });
      assert.equal(r.blocked, 'no_qualifying_binding');
      assert.equal(r.step_output, null);
      assert.equal(s.calls.length, 0, 'no chat call spent on an unroutable step');
    }

    // --- ledger + budget: measured usage charged from server counters ---
    {
      const daemon = new GraphDaemon(join(tmp, 'p')).open();
      try {
        seedNode(daemon, { nodeId: 'task_g7', spec: null });
        const budget = new BudgetLedger(daemon, { tokens: 1000, tool_calls: 10, wall_ms: 100_000 });
        const s = await stack([B_FAST], { fast: CAPS_HI }, [GOOD_CLAIM]);
        const r = await generateStep({ ...s, requirements: {}, nodeId: 'task_g7', view: 'Goal: ledger', daemon, budget });
        assert.equal(r.step_output.variant, 'claim');
        const kinds = daemon.events(0).map((e) => e.kind);
        assert.ok(kinds.includes('route.decided'), 'route.decided ledgered');
        assert.ok(kinds.includes('step.executed'), 'step.executed ledgered');
        assert.ok(kinds.includes('budget.spent'), 'budget.spent ledgered');
        const spent = budget.spent('task_g7');
        assert.equal(spent.tokens, 15, 'tokens charged from server-reported usage');
        assert.equal(spent.tool_calls, 1);
        const stepEv = daemon.events(0).find((e) => e.kind === 'step.executed');
        assert.equal(stepEv.payload.variant, 'claim');
        assert.equal(stepEv.payload.binding_id, 'fast');
      } finally { daemon.close(); }
    }

    // --- binding extra_body reaches the wire (thinking-off for slow tiers) ---
    {
      const bExtra = { id: 'slow', tier: 'local_small', endpoint: { base_url: 'http://fake/v1', model: 'fake-model' }, extra_body: { reasoning_effort: 'off' } };
      const s = await stack([bExtra], { slow: CAPS_HI }, [GOOD_CLAIM]);
      await generateStep({ ...s, requirements: {}, nodeId: 'task_g8', view: 'Goal: w' });
      assert.equal(s.calls[0].reasoning_effort, 'off', 'binding-level extra_body merged into the request');
    }
  },
};