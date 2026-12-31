// Model router (plan §12.2, T7.1). Filter bindings whose *measured* profiles
// satisfy the task's model_requirements; among those minimize measured cost;
// stay sticky per task to preserve prefix cache; escalate only on a capability
// gap or repeated acceptance failure, with the failing receipt as the trigger.
// Every decision logs chosen binding + alternatives + reason. Parity is an
// acceptance criterion, not an assumption: a tier that cannot pass after the
// configured retries/decomposition escalates or reports blocked — it never
// lowers the bar.
import { sha256Text, stableStringify, uuid } from '../util.js';

export class RouterError extends Error {}

const TIER_COST = { deterministic: 0, local_small: 1, local_large: 2, external_api: 3 };

export class Router {
  // registry: ModelRegistry; profiles: Map<bindingId, ModelProfile>;
  // config: {escalation_after_failures, parity_threshold, tier_order}
  constructor({ registry, profiles = new Map(), config = {}, onDecision = null } = {}) {
    this.registry = registry;
    this.profiles = profiles;
    this.config = config;
    this.escalationAfter = config.escalation_after_failures ?? 2;
    this.tierOrder = config.tier_order ?? registry.tierOrder;
    this.onDecision = onDecision;
    this._failures = new Map();   // bindingId -> consecutive failure count
    this._sticky = new Map();     // taskId -> bindingId
    this.decisions = [];
  }

  _cost(binding) {
    const t = binding.tier;
    return TIER_COST[t] ?? this.tierOrder.length;
  }

  // Does a binding's grounded profile satisfy the requirements?
  _qualifies(binding, req) {
    const p = this.profiles.get(binding.id);
    if (!p) return false;                       // ungrounded bindings never qualify
    const caps = p.capabilities ?? {};
    if (req.min_context_tokens != null && (p.context_limit?.value ?? 0) < req.min_context_tokens) return false;
    if (req.min_tool_call_validity != null && (caps.tool_call_validity ?? 0) < req.min_tool_call_validity) return false;
    if (req.min_edit_reliability != null && (caps.edit_reliability ?? 0) < req.min_edit_reliability) return false;
    if (req.required_task_class) {
      const r = (caps.task_class_results ?? []).find((t) => t.class === req.required_task_class);
      if (!r) return false;
      if (req.min_pass_rate != null && (r.pass_rate ?? 0) < req.min_pass_rate) return false;
    }
    return true;
  }

  // Route a task. Returns {binding, reason, escalated, alternatives, decision_id}.
  route({ requirements = {}, taskId = null } = {}) {
    const ordered = this.registry.ordered();   // cheapest sufficient tier first
    // sticky: keep the task's prior binding if it still qualifies (prefix cache)
    if (taskId && this._sticky.has(taskId)) {
      const prior = this.registry.get(this._sticky.get(taskId));
      if (prior && this._qualifies(prior, requirements)) {
        return this._decide({ taskId, chosen: prior, reason: 'sticky', escalated: false, alternatives: ordered.filter((b) => b.id !== prior.id) });
      }
    }
    const qualifying = ordered.filter((b) => this._qualifies(b, requirements));
    if (!qualifying.length) {
      const d = this._decide({ taskId, chosen: null, reason: 'no_qualifying_binding', escalated: false, alternatives: [] });
      return d;
    }
    // minimize measured cost among qualifiers
    qualifying.sort((a, b) => this._cost(a) - this._cost(b));
    const chosen = qualifying[0];
    return this._decide({ taskId, chosen, reason: 'cheapest_qualifying', escalated: false, alternatives: qualifying.slice(1) });
  }

  _decide({ taskId, chosen, reason, escalated, alternatives }) {
    const decision = {
      decision_id: 'route_' + uuid(),
      ts: Date.now(),
      task_id: taskId,
      chosen: chosen?.id ?? null,
      chosen_tier: chosen?.tier ?? null,
      reason,
      escalated,
      alternatives: alternatives.map((b) => b.id),
    };
    this.decisions.push(decision);
    if (chosen && taskId) this._sticky.set(taskId, chosen.id);
    this.onDecision?.(decision);
    return decision;
  }

  // Record an acceptance failure for a binding. After `escalationAfter`
  // consecutive failures, mark the binding for escalation (the failing receipt
  // is the trigger). Returns whether this failure crossed the threshold.
  recordFailure({ bindingId, receipt_ref = null }) {
    const n = (this._failures.get(bindingId) ?? 0) + 1;
    this._failures.set(bindingId, n);
    const crossed = n >= this.escalationAfter;
    if (crossed) {
      // drop stickiness for any task pinned to the failing binding
      for (const [taskId, bid] of [...this._sticky]) if (bid === bindingId) this._sticky.delete(taskId);
    }
    return { bindingId, consecutive_failures: n, escalate: crossed, receipt_ref };
  }

  // Escalate a task to the next heavier qualifying binding after a failure.
  escalate({ requirements = {}, taskId = null, fromBindingId, receipt_ref = null }) {
    const ordered = this.registry.ordered().filter((b) => this._qualifies(b, requirements));
    const fromIdx = ordered.findIndex((b) => b.id === fromBindingId);
    const next = fromIdx >= 0 && fromIdx + 1 < ordered.length ? ordered[fromIdx + 1] : null;
    const decision = this._decide({
      taskId, chosen: next, reason: next ? 'escalate_after_failure' : 'escalation_exhausted',
      escalated: Boolean(next), alternatives: ordered.filter((b) => b.id !== fromBindingId),
    });
    decision.trigger_receipt = receipt_ref;
    decision.from_binding = fromBindingId;
    return { ...decision, next_binding: next?.id ?? null };
  }

  // Parity measurement (T7.1): acceptance pass rate per tier over a batch of
  // results [{tier, passed}]. Returns {by_tier, meets_threshold}.
  parity(results = []) {
    const byTier = {};
    for (const r of results) {
      byTier[r.tier] ??= { total: 0, passed: 0 };
      byTier[r.tier].total++;
      if (r.passed) byTier[r.tier].passed++;
    }
    for (const t of Object.keys(byTier)) byTier[t].rate = byTier[t].passed / byTier[t].total;
    const threshold = this.config.parity_threshold ?? 0.95;
    // parity = every tier that is expected to carry load meets the threshold
    const rates = Object.values(byTier).map((x) => x.rate);
    const meets = rates.length > 0 && rates.every((rate) => rate >= threshold);
    return { by_tier: byTier, threshold, meets_threshold: meets };
  }
}