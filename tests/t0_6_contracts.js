// T0.6 — ajv contract registration at every boundary. Every registered
// schema compiles, accepts a canonical fixture, and rejects a corrupted one.
import assert from 'node:assert/strict';
import { contractNames, validate, check, structuralCheck, ContractError } from '../harness/contracts/registry.js';
import { stableStringify, uuid } from '../harness/util.js';

const H = 'sha256:' + 'a'.repeat(64);

const fixtures = {
  event_envelope: {
    event_id: uuid(), seq: 1, causal_parent: null, ts_mono: 1, ts_wall: Date.now(),
    project: 'p', node_id: null, kind: 'project.created', payload: {}, refs: [],
    actor_binding_ref: null, checksum: 'a'.repeat(64),
  },
  task_spec: {
    id: 'task_1', parent: 'root_1', goal: 'fix pagination off-by-one',
    raw_intent_ref: 'drop://sha256:' + 'b'.repeat(64),
    constraints: [], assumptions: ['page index is 1-based'], open_questions: [],
    acceptance: [{ id: 'ac_1', kind: 'test', runner_ref: 'drop://sha256:' + 'c'.repeat(64), expected: 'exit 0', threshold: null }],
    budget: { tokens: 100000, tool_calls: 50, wall_ms: 600000, spawn_depth: 2, fanout: 4 },
    required_assets: ['skill://file-edit@sha256:' + 'd'.repeat(64)],
    allowed_tools: ['fs.read', 'run.tests'],
    backend: { class: 'container', target_os: 'linux', image_ref: null, escalation_reason: null, gpu_required: false, exclusive_host: false },
    model_requirements: { capabilities_ref: 'profile://local-small', context_tokens_min: 32000 },
    deliverables: ['patch'], escalation_policy: 'blocked_on_failure', view_spec_ref: 'viewspec://default',
  },
  task_report: {
    id: 'rep_1', task_id: 'task_1', kind: 'report', result: 'fixed',
    evidence_refs: ['drop://sha256:' + 'e'.repeat(64)],
    acceptance_results: [{ acceptance_id: 'ac_1', result: 'pass', receipt_ref: null }],
    deviations_from_spec: [], assumptions_made: [], unresolved_risks: [],
    budget_spent: { tokens: 1234, tool_calls: 7, wall_ms: 45000 },
    transcript_ref: 'drop://sha256:' + 'f'.repeat(64),
  },
  step_output: { variant: 'tool_call', name: 'fs.read', args: { path: 'src/paginate.js' } },
  verify_receipt: {
    receipt_id: uuid(), message_ref: 'event://abc', tier: 'structural', check_id: 'chk.schema.task_report.v1',
    checker: { kind: 'deterministic', binding_ref: null, version: '1' },
    result: 'pass', findings: [], evidence_refs: [], input_hashes: [H],
    counters: { duration_ms: 3, tokens: null },
  },
  acceptance_receipt: {
    acceptance_id: 'ac_1', task_id: 'task_1', kind: 'test',
    runner: { kind: 'deterministic', binding_ref: null, version: '1' },
    executed_by_node: 'verifier_1',
    substrate: { class: 'container', image_hash: H, target_os: 'linux', gpu: 'none', host_receipt_ref: null, exclusive: false },
    result: 'pass', output_ref: 'drop://sha256:' + 'a'.repeat(64), counters: {}, repeats: 1, variance: null,
  },
  context_manifest: {
    step_ref: 'step_1', view_spec_hash: H, graph_snapshot_seq: 42,
    slots: [{ name: 'spec', selector_hash: H, items: [{ ref: 'drop://x', hash: H, tokens: 100 }], cap: 2000, used: 100 }],
    omitted: [{ ref: 'drop://y', reason: 'budget' }], pins: ['spec'], prefix_hash: H,
    token_accounting: { tokenizer_hash: H, basis: 'estimate', estimate_error_bound: 50 },
    cache_counters: { read: null, write: null },
  },
  asset_manifest: {
    asset_id: 'skill://file-edit', version_hash: H, class: 'skill', scope: 'project', precedence: 10,
    purpose: 'safe file edits', triggers: ['file_modification'], required_tools: ['fs.read', 'fs.apply_diff'],
    conflicts_with: [], depends_on: [],
    tiers: { index: { tokens: 80 }, body: { ref: 'drop://sha256:' + 'b'.repeat(64), tokens: 900 }, references: [] },
    tokenizer_hash: H, ablation_ref: null,
    origin: { author: 'Tayste', license: null, source_ref: null },
    status: 'active', supersedes: null,
  },
  model_profile: {
    binding_id: 'bind_1',
    model_identity: { value: 'qwen4-35b-a3b', source: 'shard_header', receipt_ref: 'drop://sha256:' + 'c'.repeat(64) },
    runtime: { name: 'llama.cpp', version: 'b12232', receipt_ref: 'drop://sha256:' + 'd'.repeat(64) },
    hardware: { signature: 'gtx1070', counters_ref: 'drop://sha256:' + 'e'.repeat(64) },
    context_limit: { value: 32768, basis: 'measured', receipt_ref: 'drop://sha256:' + 'f'.repeat(64) },
    tokenizer_hash: H,
    capabilities: { tool_call_validity: 0.99, recall_at_depth: [], edit_reliability: 0.95, planning_depth: 4, task_class_results: [] },
    cost_latency: { measured_refs: [] },
    profile_key: H,
  },
  parent_update: {
    id: 'upd_1', task_id: 'task_1', type: 'status', summary: 'ac_1 passing',
    artifact_refs: [], notes_drop_ref: null, claims: [], verification_receipts: [], counters: {},
  },
  inventory_receipt: {
    receipt_id: 'inv_1', ts_wall: Date.now(),
    host: { hostname: 'h', platform: 'linux', release: 'r', arch: 'x64', cpus: 4, totalmem: 1 << 30 },
    engines: { podman: 'podman 4.x', docker: null, node: 'v26.0.0', git: 'git 2.x' },
    gpus: [{ name: 'GTX 1070', memory_total_mib: 8192, driver: '580.178.04', uuid: 'GPU-xxx' }],
    kvm: true, config_hash: 'a'.repeat(64),
  },
};

export default {
  id: 'T0.6',
  name: 'ajv contract registration at every boundary',
  async run() {
    const names = contractNames();
    // Every schema file is registered under its filename.
    for (const key of Object.keys(fixtures)) {
      assert.ok(names.includes(key), `contract ${key} registered`);
    }

    // Canonical fixtures pass; corrupted ones fail with useful findings.
    for (const [name, doc] of Object.entries(fixtures)) {
      const ok = validate(name, doc); // throws ContractError on failure
      assert.equal(ok, doc, `${name}: validate returns data`);

      const broken = structuredClone(doc);
      const BREAK = {
        task_report: () => delete broken.transcript_ref,        // non-optional by design
        acceptance_receipt: () => delete broken.substrate,      // mandatory
        event_envelope: () => { broken.seq = 0; },              // seq >= 1
        model_profile: () => { broken.model_identity.source = 'vibes'; },
        step_output: () => { broken.name = 'rm.-rf'; },         // not in granted enum
        task_spec: () => { broken.acceptance = []; },           // minItems 1
        verify_receipt: () => { broken.tier = 'vibes'; },
        context_manifest: () => delete broken.prefix_hash,
        asset_manifest: () => delete broken.version_hash,
        parent_update: () => { broken.type = 'do everything'; },
        inventory_receipt: () => delete broken.kvm,
      };
      BREAK[name]();
      const r = check(name, broken);
      assert.ok(!r.ok, `${name}: corrupted fixture rejected`);
      assert.ok(r.errors.length > 0, `${name}: rejection carries findings`);

      const receipt = structuralCheck(name, doc);
      assert.equal(receipt.tier, 'structural');
      assert.equal(receipt.result, 'pass');
      assert.match(receipt.check_id, /^chk\.schema\./);
    }

    // Unknown contract names are loud, not silent.
    assert.throws(() => validate('not_a_contract', {}), /unknown contract/);

    // Canonical form is stable (deterministic serialization underpinning T0.2).
    const a = stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } });
    const b = stableStringify({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 });
    assert.equal(a, b, 'stableStringify sorts keys deterministically');
  },
};