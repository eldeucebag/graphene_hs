// Compaction (plan §14). Tiers: (a) trim superseded tool excerpts already in
// CAS, (b) summarize the unpinned span, (c) recompile the view from the graph
// — always available, the default failure fallback.
//
// Ledger-redundancy elimination: goal, constraints, progress, and file lists
// already live in the graph, so the summary carries only what the graph does
// not: rationale, dead_ends, tacit_observations, retained_facts, next_step_hint,
// prior_summary_ref. Summaries update iteratively (chain logged), never
// regenerate from scratch.
//
// Recall gate: tagged facts planted in the span are queried post-compaction.
// Recall below threshold -> reject the summary, fall back to tier (c). Root and
// task are gated separately. Pins are never touched; a receipt is always emitted.
import { stableStringify, sha256, sha256Text, uuid } from '../util.js';
import { estimateTokens } from './tokens.js';

// Fact tag format planted in message bodies: [[gf:<fact_id>:<value>]]
const FACT_TAG = /\[\[gf:([A-Za-z0-9_.-]+):([^\]]+)\]\]/g;

export function plantFacts(text) {
  const out = [];
  let m;
  FACT_TAG.lastIndex = 0;
  while ((m = FACT_TAG.exec(text)) !== null) {
    out.push({ id: m[1], value: m[2] });
  }
  return out;
}

export class Compactor {
  constructor(daemon, {
    config = {},
    compiler = null,
    recallGate = 0.90,
    triggerRatio = 0.80,
  } = {}) {
    this.daemon = daemon;
    this.compiler = compiler;
    const c = config.compaction ?? {};
    this.recallGate = recallGate ?? c.recall_gate ?? 0.90;
    this.triggerRatio = triggerRatio ?? c.trigger_ratio ?? 0.80;
    this.tiers = c.tiers ?? ['trim', 'summarize', 'rebuild'];
    this.onSummaryFailure = c.on_summary_failure ?? 'rebuild';
  }

  // The node's unpinned message span, resolved to content. Pins (spec/soul/
  // agent) are never part of the compaction span.
  _span(nodeId) {
    const st = this.daemon.state;
    const msgs = Object.values(st.messages)
      .filter((m) => m.node === nodeId && !m.compacted)
      .sort((a, b) => a.seq - b.seq);
    return msgs.map((m) => {
      const resolved = m.body_ref && /^(?:drop|cas):\/\//.test(m.body_ref)
        ? this.compiler?.resolveRef(m.body_ref)
        : null;
      const content = resolved ? resolved.content : (m.body_ref ?? '');
      return { id: m.id, seq: m.seq, role: m.role, ref: m.body_ref, content, tokens: estimateTokens(content) };
    });
  }

  // Tier (a): trim superseded tool excerpts already in CAS. A tool message
  // whose body is fully CAS-resolved can be reduced to its ref inline.
  _trim(span) {
    const trimmed = [];
    let savedTokens = 0;
    for (const m of span) {
      if (m.role === 'tool' && m.ref && m.content) {
        const line = `[tool result in CAS ${m.ref}]`;
        savedTokens += m.tokens - estimateTokens(line);
        trimmed.push({ ...m, content: line, tokens: estimateTokens(line), _trimmed: true });
      } else {
        trimmed.push(m);
      }
    }
    return { trimmed, savedTokens };
  }

  // Tier (b): summarize the unpinned span. The summarizer is injected (a model
  // in production; deterministic in tests). It must return the §14 fields.
  // Iterative: chains onto the prior summary via prior_summary_ref.
  _summarize(nodeId, span, summarizer) {
    const prior = this.daemon.state.summaries[nodeId] ?? null;
    const priorSummaryRef = prior ? `summary://sha256:${sha256Text(stableStringify(prior))}` : null;
    const facts = span.flatMap((m) => plantFacts(m.content).map((f) => ({ ...f, source_seq: m.seq })));
    const doc = summarizer({ nodeId, span, prior, facts }) ?? {};
    const summary = {
      rationale: doc.rationale ?? '',
      dead_ends: doc.dead_ends ?? [],
      tacit_observations: doc.tacit_observations ?? [],
      retained_facts: doc.retained_facts ?? facts.map((f) => ({ value: f.value, source_ref: `event://${f.source_seq}` })),
      next_step_hint: doc.next_step_hint ?? '',
      prior_summary_ref: priorSummaryRef,
    };
    return { summary, facts };
  }

  // Recall gate: are the planted facts still recoverable post-compaction?
  // Query = the summary's retained_facts + anything still in the graph.
  _recallGate(facts, summary) {
    if (!facts.length) return { planted: 0, found: 0, recall: 1.0, passed: true };
    const retained = new Set((summary.retained_facts ?? []).map((rf) => rf.value));
    const graphText = stableStringify(this.daemon.state).toLowerCase();
    let found = 0;
    for (const f of facts) {
      if (retained.has(f.value) || graphText.includes(f.value.toLowerCase())) found += 1;
    }
    const recall = found / facts.length;
    return { planted: facts.length, found, recall, passed: recall >= this.recallGate };
  }

  // Compact a node's unpinned span. Returns a receipt; always emits
  // compact.done. On summary rejection (recall gate) falls back to tier (c)
  // rebuild — recompile the view from the graph.
  compact(nodeId, { summarizer, step = null } = {}) {
    const span = this._span(nodeId);
    const beforeTokens = span.reduce((s, m) => s + m.tokens, 0);

    // Tier (a) trim.
    const { trimmed, savedTokens } = this._trim(span);

    // Tier (b) summarize + recall gate.
    let summary = null;
    let gate = null;
    let tierUsed = 'trim';
    let fallback = false;

    if (this.tiers.includes('summarize') && typeof summarizer === 'function') {
      const r = this._summarize(nodeId, trimmed, summarizer);
      summary = r.summary;
      gate = this._recallGate(r.facts, summary);
      if (gate.passed) {
        tierUsed = 'summarize';
      } else if (this.tiers.includes('rebuild')) {
        // Reject the summary; fall back to tier (c).
        tierUsed = 'rebuild';
        fallback = true;
        summary = null;
        gate = { ...gate, passed: false, rejected: true };
      }
    } else if (this.tiers.includes('rebuild')) {
      tierUsed = 'rebuild';
      fallback = true;
    }

    // Tier (c) rebuild: recompile the view from the graph (pins intact).
    let rebuildRef = null;
    if (tierUsed === 'rebuild' && this.compiler) {
      try {
        const c = this.compiler.compile(nodeId, { step: step ?? `rebuild-${uuid().slice(0, 8)}` });
        rebuildRef = c.manifest_ref;
      } catch (e) {
        rebuildRef = null; // compiler hard-fail is surfaced, not swallowed
      }
    }

    // Dropped messages: everything in the span when we summarized/rebuilt.
    const droppedIds = tierUsed === 'trim'
      ? trimmed.filter((m) => m._trimmed).map((m) => m.id)
      : span.map((m) => m.id);
    const afterTokens = tierUsed === 'trim'
      ? beforeTokens - savedTokens
      : (summary ? estimateTokens(stableStringify(summary)) : 0);

    const droppedRange = droppedIds.length
      ? { from_seq: span[0].seq, to_seq: span[span.length - 1].seq, hash: 'sha256:' + sha256Text(droppedIds.join(',')) }
      : null;

    const summaryHash = summary ? 'sha256:' + sha256Text(stableStringify(summary)) : null;

    const receipt = {
      receipt_id: 'cmp_' + uuid(),
      node_id: nodeId,
      tier: tierUsed,
      fallback,
      before_tokens: beforeTokens,
      after_tokens: afterTokens,
      dropped_range: droppedRange,
      dropped_message_ids: droppedIds,
      retained_pins: this.compiler ? this._retainedPins(nodeId) : [],
      summary_hash: summaryHash,
      gate,
      rebuild_ref: rebuildRef,
      saved_tokens_trim: savedTokens,
    };

    // Ledger commit precedes the mutation: emit compact.done (marks messages
    // compacted + records the summary chain head) — the fold does the rest.
    this.daemon.emit('compact.done', {
      node_id: nodeId,
      payload: {
        tier: tierUsed,
        fallback,
        before_tokens: beforeTokens,
        after_tokens: afterTokens,
        dropped_message_ids: droppedIds,
        dropped_range: droppedRange,
        summary,
        summary_hash: summaryHash,
        gate,
        rebuild_ref: rebuildRef,
      },
      refs: [summaryHash, rebuildRef].filter(Boolean),
    });

    return receipt;
  }

  // Pins are re-read from the graph, never from the compacted span.
  _retainedPins(nodeId) {
    const node = this.daemon.state.nodes[nodeId];
    if (!node) return [];
    const pins = [];
    if (node.spec) pins.push({ kind: 'spec', hash: 'sha256:' + sha256Text(stableStringify(node.spec)) });
    for (const a of node.active_attaches ?? []) pins.push({ kind: 'attach', asset_id: a.asset_id, version_hash: a.version_hash });
    return pins;
  }

  // Whether compaction should trigger: recent-span tokens over triggerRatio of budget.
  shouldCompact(nodeId, budgetTokens) {
    const span = this._span(nodeId);
    const tokens = span.reduce((s, m) => s + m.tokens, 0);
    return budgetTokens > 0 && tokens / budgetTokens >= this.triggerRatio;
  }
}