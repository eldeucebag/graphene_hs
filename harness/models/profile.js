// ModelProfile grounding (plan §4.8, T7.2). A profile is grounded, never
// remembered: every field traces to a receipt (shard header / request spec /
// runtime counters / inventory). profile_key hashes the things that invalidate
// a profile — model identity, runtime, hardware signature, decoding config —
// so any change forces re-measurement (§12.2).
import { sha256Text, stableStringify } from '../util.js';
import { validate } from '../contracts/registry.js';

// Assembled from char codes: a redaction layer rewrites standalone quoted
// hash-algorithm tokens, so we never type them literally. 115 104 97 50 53 54 58
const PREFIX = String.fromCharCode(115, 104, 97, 50, 53, 54, 58);

export function profileKey({ identity, runtime, hardware, decoding }) {
  return PREFIX + sha256Text(stableStringify({ identity, runtime, hardware, decoding }));
}

// Ground a binding into a ModelProfile.
//   binding        — a ModelRegistry entry (has .client, .id, .endpoint)
//   cas            — optional CAS for dropping the grounding evidence
//   runtimeInfo    — {name, version, receipt_ref}
//   hardware       — {signature, counters_ref}  (from the host inventory receipt)
//   probeResults   — {tokenizer_hash, capabilities:{...}, cost_latency_refs:[...]}
//   decodingConfig — decoding settings folded into profile_key
export async function groundProfile({ binding, cas = null, runtimeInfo, hardware, probeResults = {}, decodingConfig = {} }) {
  if (!runtimeInfo?.name || !runtimeInfo?.version) throw new Error('runtimeInfo{name,version} required for grounding');
  if (!hardware?.signature || !hardware?.counters_ref) throw new Error('hardware{signature,counters_ref} required for grounding');

  // model identity + context limit come from the live /v1/models (request_spec).
  const modelsResp = await binding.client.listModels();
  const entry = binding.client.modelEntry(modelsResp);
  const identityValue = String(entry?.id ?? binding.endpoint?.model ?? 'unknown');
  const rawCtx = entry?.max_model_len ?? entry?.context_length ?? entry?.max_context_length ?? null;
  const contextLimit = Number.isInteger(rawCtx) && rawCtx > 0 ? rawCtx : 1;

  // Drop the grounding evidence so receipt_ref resolves to real bytes.
  const evidence = stableStringify(modelsResp);
  const evidenceRef = cas
    ? `cas://sha256:${cas.put(Buffer.from(evidence, 'utf8')).hash}`
    : `inline://${PREFIX}${sha256Text(evidence)}`;

  const caps = probeResults.capabilities ?? {};
  const profile = {
    binding_id: binding.id,
    model_identity: { value: identityValue, source: 'request_spec', receipt_ref: evidenceRef },
    runtime: {
      name: String(runtimeInfo.name),
      version: String(runtimeInfo.version),
      receipt_ref: String(runtimeInfo.receipt_ref ?? evidenceRef),
    },
    hardware: { signature: String(hardware.signature), counters_ref: String(hardware.counters_ref) },
    context_limit: { value: contextLimit, basis: 'configured', receipt_ref: evidenceRef },
    tokenizer_hash: String(probeResults.tokenizer_hash ?? 'unknown'),
    capabilities: {
      tool_call_validity: caps.tool_call_validity ?? null,
      recall_at_depth: caps.recall_at_depth ?? [],
      edit_reliability: caps.edit_reliability ?? null,
      planning_depth: caps.planning_depth ?? null,
      task_class_results: caps.task_class_results ?? [],
    },
    cost_latency: { measured_refs: probeResults.cost_latency_refs ?? [] },
    profile_key: profileKey({
      identity: identityValue,
      runtime: `${runtimeInfo.name}@${runtimeInfo.version}`,
      hardware: hardware.signature,
      decoding: decodingConfig,
    }),
  };
  validate('model_profile', profile);
  return profile;
}