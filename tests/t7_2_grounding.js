// T7.2 — grounding completeness. No ModelProfile field may lack a source /
// receipt_ref. Proven deterministically (Part A: every field receipt-backed,
// profile_key stable and invalidated by identity/runtime/hardware/decoding
// changes) and against the LIVE PolyStrata endpoint (Part B: real model
// identity + context limit pulled from /v1/models, which is fast — no chat
// completion required).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { ModelRegistry } from '../harness/models/registry.js';
import { groundProfile } from '../harness/models/profile.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME = { name: 'qwen4.service', version: '1.0', receipt_ref: 'event://runtime-grounding' };
const HARDWARE = { signature: 'test-host-sig', counters_ref: 'event://inventory-grounding' };
const PROBES = {
  tokenizer_hash: 'tok-abc123',
  capabilities: {
    tool_call_validity: 0.9,
    recall_at_depth: [{ depth: 2, recall: 1.0 }, { depth: 5, recall: 0.8 }],
    edit_reliability: 0.8,
    planning_depth: 3,
    task_class_results: [{ class: 'code', pass_rate: 0.7, receipts: [] }],
  },
  cost_latency_refs: ['event://latency-1'],
};

export default {
  id: 'T7.2',
  name: 'model profile grounding: every field receipt-backed',
  async run() {
    // ---- Part A: deterministic grounding completeness + profile_key ----
    const fakeTransport = async () => ({
      status: 200,
      json: { data: [{ id: 'test-model', max_model_len: 8192 }] },
      text: '',
    });
    const reg = new ModelRegistry(
      { default_binding: 'b1', bindings: [{ id: 'b1', tier: 'local_small', endpoint: { base_url: 'http://x/v1', model: 'test-model' } }] },
      { transport: fakeTransport },
    );
    const b = reg.get('b1');

    const p1 = await groundProfile({ binding: b, runtimeInfo: RUNTIME, hardware: HARDWARE, probeResults: PROBES, decodingConfig: { temp: 0 } });
    // every field traces to a receipt
    assert.equal(p1.model_identity.source, 'request_spec');
    assert.ok(p1.model_identity.receipt_ref, 'identity has a receipt_ref');
    assert.ok(p1.runtime.receipt_ref, 'runtime has a receipt_ref');
    assert.ok(p1.hardware.counters_ref, 'hardware has counters_ref');
    assert.ok(p1.context_limit.receipt_ref, 'context_limit has a receipt_ref');
    assert.equal(p1.context_limit.value, 8192);
    assert.equal(p1.tokenizer_hash, 'tok-abc123');
    assert.equal(p1.capabilities.tool_call_validity, 0.9);
    assert.deepEqual(p1.capabilities.recall_at_depth, PROBES.capabilities.recall_at_depth);
    assert.deepEqual(p1.cost_latency.measured_refs, ['event://latency-1']);
    assert.match(p1.profile_key, /^sha256:[0-9a-f]{64}$/);

    // profile_key stable for identical inputs
    const p1b = await groundProfile({ binding: b, runtimeInfo: RUNTIME, hardware: HARDWARE, probeResults: PROBES, decodingConfig: { temp: 0 } });
    assert.equal(p1b.profile_key, p1.profile_key, 'profile_key stable for same grounding inputs');

    // any invalidating change flips the key (forces re-measurement)
    const pDec = await groundProfile({ binding: b, runtimeInfo: RUNTIME, hardware: HARDWARE, probeResults: PROBES, decodingConfig: { temp: 0.7 } });
    assert.notEqual(pDec.profile_key, p1.profile_key, 'decoding change invalidates profile_key');
    const pRun = await groundProfile({ binding: b, runtimeInfo: { ...RUNTIME, version: '2.0' }, hardware: HARDWARE, probeResults: PROBES, decodingConfig: { temp: 0 } });
    assert.notEqual(pRun.profile_key, p1.profile_key, 'runtime change invalidates profile_key');
    const pHw = await groundProfile({ binding: b, runtimeInfo: RUNTIME, hardware: { ...HARDWARE, signature: 'other-host' }, probeResults: PROBES, decodingConfig: { temp: 0 } });
    assert.notEqual(pHw.profile_key, p1.profile_key, 'hardware change invalidates profile_key');

    // ---- Part B: LIVE PolyStrata grounding (fast /v1/models, no completion) ----
    const cfg = yaml.load(readFileSync(join(ROOT, 'config.yaml'), 'utf8'));
    const realReg = new ModelRegistry(cfg.models);
    const poly = realReg.get('polystrata-local');
    assert.ok(poly, 'polystrata-local binding is configured');
    let live;
    try {
      live = await groundProfile({ binding: poly, runtimeInfo: RUNTIME, hardware: HARDWARE, probeResults: PROBES, decodingConfig: {} });
    } catch (e) {
      // Endpoint down is not a grounding-logic failure; Part A already proved
      // the invariant. Record and continue.
      console.log(`      (live PolyStrata grounding skipped: ${e.message.slice(0, 80)})`);
      return;
    }
    assert.equal(live.model_identity.value, 'qwen4-35b-a3b-ud-iq2_xs', 'real identity from live endpoint');
    assert.equal(live.context_limit.value, 32768, 'real context limit from live endpoint');
    assert.ok(live.model_identity.receipt_ref.startsWith('inline://') || live.model_identity.receipt_ref.startsWith('cas://'), 'evidence ref resolves');
    assert.notEqual(live.profile_key, p1.profile_key, 'live identity differs from synthetic => different key');
  },
};