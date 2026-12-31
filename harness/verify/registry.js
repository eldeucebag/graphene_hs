// Verification layers (plan §9). Cheap-first, short-circuit on `fail`.
//
// Checks are versioned code in a registry — not prose — so results are
// comparable across runs. A message enters an inbox only with its receipt set
// attached (enforced by graph/inbox.js, not here).
//
//   structural  — schema, refs resolve, authority direction, budget arithmetic
//   evidence    — cited artifacts exist + hash-match; acceptance RE-EXECUTED by
//                 a non-worker; test output parses
//   consistency — claims vs spec, deviations declared, IDs match, substrate
//                 matches, duplicates/conflicts flagged, memory provenance
//   semantic    — narrow verifier, enum verdict + refs only, sampled
//
// Verification ≠ arbitration: `needs_review` and conflicts route to an
// explicit root policy hook; this layer never silently decides.
import { validate } from '../contracts/registry.js';
import { uuid, sha256Text } from '../util.js';

export const TIERS = ['structural', 'evidence', 'consistency', 'semantic'];

// Instruction verbs a `claims` message must never carry (§2.2: a claims edge
// never grants instruction rights regardless of payload).
const INSTRUCTION_KEYS = ['instruction', 'instructions', 'directive', 'directives', 'command', 'commands', 'instructs', 'override', 'overrides'];

// ---- check implementations -------------------------------------------------
// Each check: (ctx) -> {result: 'pass'|'fail'|'needs_review', findings: [], skipped?: bool}
// ctx = {daemon, msgId, from, to, kind, payload, spec, messageEvent, verifierNode, runner, semanticVerifier, samplingRate}

function structuralSchema(ctx) {
  const { kind, payload } = ctx;
  if (kind === 'update') {
    try { validate('parent_update', payload); return { result: 'pass', findings: [] }; }
    catch (e) { return { result: 'fail', findings: [{ code: 'schema_violation', field: 'payload', detail: String(e.message) }] }; }
  }
  try { validate('task_report', payload); return { result: 'pass', findings: [] }; }
  catch (e) { return { result: 'fail', findings: [{ code: 'schema_violation', field: 'payload', detail: String(e.message) }] }; }
}

function structuralRefs(ctx) {
  const { daemon, payload } = ctx;
  const findings = [];
  const refs = [];
  const collect = (r) => { if (typeof r === 'string' && /^(?:drop|cas):\/\/sha256:/.test(r)) refs.push(r); };
  for (const r of payload.evidence_refs ?? []) collect(r);
  collect(payload.transcript_ref);
  collect(payload.notes_drop_ref);
  for (const ar of payload.acceptance_results ?? []) { collect(ar.receipt_ref); collect(ar.output_ref); }
  for (const ref of refs) {
    const hash = ref.replace(/^(?:drop|cas):\/\/sha256:/, '');
    if (daemon.cas.get(hash) === null) {
      findings.push({ code: 'unresolved_ref', field: ref, detail: 'CAS miss' });
    }
  }
  return { result: findings.length ? 'fail' : 'pass', findings };
}

// T4.1 — authority direction: claims go child→owner and never carry
// instruction payloads.
function structuralAuthority(ctx) {
  const { daemon, from, to, payload } = ctx;
  const findings = [];

  // (a) direction: `to` must be an ancestor of `from` via the owns chain, or
  // hold a direct owns edge to `from`. Upward escalation is blocked (§2.2).
  const node = daemon.state.nodes[from];
  let owner = false;
  if (node) {
    let cur = node;
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      if (cur.id === to) { owner = true; break; }
      cur = cur.parent ? daemon.state.nodes[cur.parent] : null;
    }
  }
  if (!owner) {
    const edge = daemon.state.edges.some((e) => e.kind === 'owns' && e.src === to && e.dst === from);
    owner = edge;
  }
  if (!owner) findings.push({ code: 'authority_direction', field: 'to', detail: `claims from ${from} to ${to}: ${to} is not an owner/ancestor` });

  // (b) a claims payload never carries instruction rights.
  for (const k of INSTRUCTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(payload, k) && payload[k] != null) {
      findings.push({ code: 'instruction_in_claim', field: k, detail: `claims payload carries '${k}' — instruction rights require an owns*+policy instructs edge` });
    }
  }
  if (payload.type && ['instruct', 'command', 'directive'].includes(payload.type)) {
    findings.push({ code: 'instruction_in_claim', field: 'type', detail: `claims message type '${payload.type}' is an instruction verb` });
  }

  return { result: findings.length ? 'fail' : 'pass', findings };
}

function evidenceArtifacts(ctx) {
  const { daemon, payload } = ctx;
  const findings = [];
  const refs = [...(payload.evidence_refs ?? [])];
  if (payload.transcript_ref) refs.push(payload.transcript_ref);
  for (const ref of refs) {
    const m = /^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/.exec(ref);
    if (!m) { findings.push({ code: 'malformed_evidence_ref', field: ref, detail: 'not a sha256 drop/cas ref' }); continue; }
    const buf = daemon.cas.get(m[1]);
    if (buf === null) findings.push({ code: 'missing_evidence', field: ref, detail: 'artifact absent from CAS' });
  }
  return { result: findings.length ? 'fail' : 'pass', findings };
}

// T4.2 — acceptance re-execution by a non-worker. The claimed result is
// compared against a fresh run; a mismatch is a falsified claim.
function evidenceAcceptanceRerun(ctx) {
  const { payload, runner, verifierNode, from } = ctx;
  const results = payload.acceptance_results ?? [];
  if (!results.length) return { result: 'pass', findings: [], skipped: true };
  if (!runner) {
    return { result: 'needs_review', findings: [{ code: 'rerun_unavailable', field: 'acceptance_results', detail: 'no runner injected — acceptance not re-executed' }] };
  }
  if (verifierNode === from) {
    return { result: 'fail', findings: [{ code: 'worker_self_verification', field: 'verifierNode', detail: 'acceptance re-executed by the worker itself' }] };
  }
  const findings = [];
  for (const ar of results) {
    let actual;
    try { actual = runner(ar.acceptance_id) || {}; }
    catch (e) { actual = { pass: false, error: String(e.message) }; }
    if (Boolean(actual.pass) !== Boolean(ar.result === 'pass')) {
      findings.push({
        code: 'falsified_acceptance_claim',
        field: ar.acceptance_id,
        detail: `claimed ${ar.result}, non-worker re-run by ${verifierNode} says ${actual.pass ? 'pass' : 'fail'}`,
      });
    }
  }
  return { result: findings.length ? 'fail' : 'pass', findings };
}

function consistencyAcceptanceIds(ctx) {
  const { payload, spec } = ctx;
  if (!spec || !Array.isArray(spec.acceptance)) return { result: 'pass', findings: [], skipped: true };
  const specIds = new Set(spec.acceptance.map((a) => a.id));
  const findings = [];
  for (const ar of payload.acceptance_results ?? []) {
    if (!specIds.has(ar.acceptance_id)) {
      findings.push({ code: 'unknown_acceptance_id', field: ar.acceptance_id, detail: 'not in spec acceptance set' });
    }
  }
  for (const id of specIds) {
    if (!(payload.acceptance_results ?? []).some((ar) => ar.acceptance_id === id)) {
      findings.push({ code: 'missing_acceptance_result', field: id, detail: 'spec acceptance has no result in the report' });
    }
  }
  return { result: findings.length ? 'fail' : 'pass', findings };
}

function consistencyDeviations(ctx) {
  const { payload } = ctx;
  const results = payload.acceptance_results ?? [];
  const anyFail = results.some((r) => r.result !== 'pass');
  const declared = (payload.deviations_from_spec ?? []).length > 0;
  if (anyFail && !declared) {
    return { result: 'fail', findings: [{ code: 'undeclared_deviation', field: 'deviations_from_spec', detail: 'failed/blocked results with no declared deviations' }] };
  }
  return { result: 'pass', findings: [] };
}

function consistencySubstrate(ctx) {
  const { payload, spec } = ctx;
  if (!spec || !spec.backend) return { result: 'pass', findings: [], skipped: true };
  const findings = [];
  for (const ar of payload.acceptance_receipts ?? []) {
    const sub = ar.substrate;
    if (sub && sub.class && sub.class !== spec.backend.class) {
      findings.push({ code: 'substrate_mismatch', field: 'substrate.class', detail: `receipt ran on ${sub.class}, spec backend is ${spec.backend.class}` });
    }
  }
  return { result: findings.length ? 'fail' : 'pass', findings };
}

// Duplicate/conflicting claims from the same task route to needs_review.
function consistencyDuplicates(ctx) {
  const { daemon, from, payload } = ctx;
  const taskId = payload.task_id;
  const findings = [];
  for (const ev of daemon.log.readAll(0)) {
    if (ev.kind !== 'claim.sent') continue;
    const p = ev.payload || {};
    if (p.from !== from || (taskId && p.task_id !== taskId)) continue;
    if (p.id === ctx.msgId) continue;
    for (const ar of payload.acceptance_results ?? []) {
      const prior = (p.acceptance_results ?? []).find((x) => x.acceptance_id === ar.acceptance_id);
      if (prior && prior.result !== ar.result) {
        findings.push({
          code: 'conflicting_claims', field: ar.acceptance_id,
          detail: `claim ${p.id} says ${prior.result}, this claim says ${ar.result} — needs root arbitration`,
        });
      }
    }
  }
  return { result: findings.length ? 'needs_review' : 'pass', findings };
}

function semanticVerdict(ctx) {
  const { msgId, semanticVerifier, samplingRate } = ctx;
  // Deterministic sampling: hash(msgId) fraction vs rate.
  const frac = parseInt(sha256Text(msgId).slice(0, 8), 16) / 0x100000000;
  if (frac >= (samplingRate ?? 0.10)) return { result: 'pass', findings: [], skipped: true };
  if (typeof semanticVerifier !== 'function') {
    return { result: 'needs_review', findings: [{ code: 'verifier_unavailable', field: 'semantic', detail: 'sampled but no semantic verifier injected' }] };
  }
  const v = semanticVerifier(ctx) || {};
  const verdict = ['pass', 'fail', 'needs_review'].includes(v.verdict) ? v.verdict : 'needs_review';
  return {
    result: verdict,
    findings: [{ code: 'semantic_verdict', field: 'verdict', detail: v.verdict ?? 'none', detail_ref: v.ref ?? null }],
  };
}

// ---- the registry ----------------------------------------------------------

export const CHECKS = [
  { check_id: 'chk.structural.schema.v1', tier: 'structural', version: '1', fn: structuralSchema },
  { check_id: 'chk.structural.refs.v1', tier: 'structural', version: '1', fn: structuralRefs },
  { check_id: 'chk.structural.authority.v1', tier: 'structural', version: '1', fn: structuralAuthority },
  { check_id: 'chk.evidence.artifacts.v1', tier: 'evidence', version: '1', fn: evidenceArtifacts },
  { check_id: 'chk.evidence.acceptance_rerun.v1', tier: 'evidence', version: '1', fn: evidenceAcceptanceRerun },
  { check_id: 'chk.consistency.acceptance_ids.v1', tier: 'consistency', version: '1', fn: consistencyAcceptanceIds },
  { check_id: 'chk.consistency.deviations.v1', tier: 'consistency', version: '1', fn: consistencyDeviations },
  { check_id: 'chk.consistency.substrate.v1', tier: 'consistency', version: '1', fn: consistencySubstrate },
  { check_id: 'chk.consistency.duplicates.v1', tier: 'consistency', version: '1', fn: consistencyDuplicates },
  { check_id: 'chk.semantic.verdict.v1', tier: 'semantic', version: '1', fn: semanticVerdict },
];

export function checksFor(tier) {
  return CHECKS.filter((c) => c.tier === tier);
}

// Run the tier ladder over one message. Emits a verify.result event per
// executed check (schema-validated VerifyReceipt), short-circuits on fail.
export function verifyMessage(daemon, {
  messageEvent, msgId, from, to, kind = 'report', payload, spec = null,
  verifierNode, runner = null, semanticVerifier = null,
  tiers = TIERS, samplingRate = 0.10,
}) {
  if (!verifierNode) throw new Error('verifyMessage requires a verifierNode (non-worker)');
  const ctx = { daemon, msgId, from, to, kind, payload, spec, messageEvent, verifierNode, runner, semanticVerifier, samplingRate };
  const receipts = [];
  let overall = 'pass';

  for (const tier of tiers) {
    for (const check of checksFor(tier)) {
      const t0 = Date.now();
      let out;
      try {
        out = check.fn(ctx) || { result: 'pass', findings: [] };
      } catch (e) {
        out = { result: 'fail', findings: [{ code: 'checker_error', field: check.check_id, detail: String((e && e.message) || e) }] };
      }
      if (out.skipped) continue;

      const receipt = {
        receipt_id: uuid(),
        message_ref: `event://${messageEvent.event_id}`,
        tier,
        check_id: check.check_id,
        checker: { kind: 'deterministic', binding_ref: null, version: check.version },
        result: out.result,
        findings: (out.findings ?? []).map((f) => ({ code: f.code, field: f.field ?? null, detail: f.detail ?? null, detail_ref: f.detail_ref ?? null })),
        evidence_refs: [],
        input_hashes: [`sha256:${messageEvent.checksum}`],
        counters: { duration_ms: Date.now() - t0, tokens: null },
      };
      validate('verify_receipt', receipt);
      const ev = daemon.emit('verify.result', { node_id: verifierNode, payload: receipt });
      receipts.push({ receipt, event_id: ev.event_id });
    }
    // Short-circuit BETWEEN tiers (cheap-first): once a tier produced a fail,
    // stop before the more expensive tiers. Within a tier all checks run, so a
    // structural authority finding surfaces even when the schema also flags.
    if (receipts.some((r) => r.receipt.result === 'fail')) break;
  }

  if (receipts.some((r) => r.receipt.result === 'fail')) overall = 'fail';
  else if (receipts.some((r) => r.receipt.result === 'needs_review')) overall = 'needs_review';
  return { receipts, result: overall };
}

// Verification ≠ arbitration (§9): conflicts and needs_review route to an
// explicit root policy. This hook records the decision; it never auto-decides.
export function arbitrate(daemon, { rootNode, messageIds, policy, decision }) {
  if (!decision || !['accept', 'reject', 'retest'].includes(decision)) {
    throw new Error('arbitration requires an explicit decision: accept|reject|retest');
  }
  const node = daemon.state.nodes[rootNode];
  if (!node || node.kind !== 'Root') throw new Error('arbitration requires a Root node');
  return daemon.emit('mutation.committed', {
    node_id: rootNode,
    payload: { type: 'arbitration', message_ids: messageIds, policy: policy ?? 'evidence_weight_then_recency', decision },
  });
}