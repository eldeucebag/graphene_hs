// Capability probes (plan §12.1). Each probe measures one ModelProfile field
// against the bound client. Probes are fixture-driven: every case carries the
// request and what a correct response looks like, so the suite is deterministic
// under an injected transport and runs for real against a live endpoint (slow
// on cold local tiers — run on demand via `graphene probe`, not every boot).
import { ModelClientError } from './client.js';

// --- scorers (deterministic; interpret a chat response against a case) ---
function scoreToolCall(res, c) {
  const tcs = res.tool_calls;
  if (!Array.isArray(tcs) || !tcs.length) return false;
  const fn = tcs[0].function ?? {};
  if (c.expected_tool && fn.name !== c.expected_tool.name) return false;
  if (c.expected_args) {
    let args = {};
    try { args = JSON.parse(fn.arguments ?? '{}'); } catch { return false; }
    for (const [k, v] of Object.entries(c.expected_args)) if (args[k] !== v) return false;
  }
  return true;
}
function scoreRecall(res, c) {
  const content = (res.content ?? '').toLowerCase();
  return (c.expected_facts ?? []).every((f) => content.includes(String(f).toLowerCase()));
}
function scoreEdit(res, c) {
  const content = res.content ?? '';
  return (c.expected_contains ?? []).every((s) => content.includes(s));
}

export async function runProbes(client, { config = {}, fixtures = {} } = {}) {
  if (typeof client?.chat !== 'function') {
    throw new ModelClientError('runProbes requires a model client with .chat()');
  }
  const out = {
    tokenizer_hash: fixtures.tokenizer_hash ?? 'unknown',
    capabilities: { tool_call_validity: null, recall_at_depth: [], edit_reliability: null, planning_depth: null, task_class_results: [] },
    cost_latency_refs: [],
    // Per-case transport/timeout errors, kept visible: a call that threw is
    // scored invalid, but the reason must not vanish into a bare 0. A client
    // timeout on a cold, degraded tier once measured a *working* tool-call
    // model as tool_call_validity 0 (the server was mid-tool-call at 0.2
    // tok/s when the 300s budget expired).
    failures: [],
  };
  const latencies = [];
  const recordFailure = (probe, e) => { out.failures.push({ probe, error: String(e?.message ?? e).slice(0, 200) }); };
  const call = async (opts) => {
    const t0 = Date.now();
    const res = await client.chat(opts);
    latencies.push(Date.now() - t0);
    return res;
  };

  // tool_call_validity
  const tcCases = fixtures.tool_call?.cases ?? [];
  if (tcCases.length) {
    let ok = 0;
    for (const c of tcCases) {
      let res = null;
      try { res = await call({ messages: c.messages, tools: c.tools, max_tokens: c.max_tokens ?? 64, temperature: 0 }); }
      catch (e) { recordFailure('tool_call', e); /* scored invalid; reason kept visible */ }
      if (res && scoreToolCall(res, c)) ok++;
    }
    out.capabilities.tool_call_validity = ok / tcCases.length;
  }

  // recall_at_depth
  const depths = fixtures.recall?.depths ?? config.recall_depths ?? [];
  for (const d of depths) {
    const cases = fixtures.recall?.by_depth?.[String(d)] ?? fixtures.recall?.by_depth?.[d] ?? [];
    let ok = 0;
    for (const c of cases) {
      let res = null;
      try { res = await call({ messages: c.messages, max_tokens: c.max_tokens ?? 32, temperature: 0 }); }
      catch (e) { recordFailure('recall', e); /* scored incorrect; reason kept visible */ }
      if (res && scoreRecall(res, c)) ok++;
    }
    out.capabilities.recall_at_depth.push({ depth: d, recall: cases.length ? ok / cases.length : null, n: cases.length });
  }

  // edit_reliability
  const editCases = fixtures.edit?.cases ?? [];
  if (editCases.length) {
    let ok = 0;
    for (const c of editCases) {
      let res = null;
      try { res = await call({ messages: c.messages, max_tokens: c.max_tokens ?? 128, temperature: 0 }); }
      catch (e) { recordFailure('edit', e); /* scored incorrect; reason kept visible */ }
      if (res && scoreEdit(res, c)) ok++;
    }
    out.capabilities.edit_reliability = ok / editCases.length;
  }

  // planning_depth (measured, not probed here when fixtures supply it)
  if (fixtures.planning?.depth != null) out.capabilities.planning_depth = fixtures.planning.depth;

  // task_class_results
  out.capabilities.task_class_results = fixtures.task_class?.results ?? [];

  // cost/latency evidence
  if (latencies.length) {
    const avg = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);
    out.cost_latency_refs.push(`measured://latency?n=${latencies.length}&avg_ms=${avg}`);
    out.cost_latency_refs.push(`measured://calls?n=${latencies.length}`);
  }
  return out;
}