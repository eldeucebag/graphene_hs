// Budget ledger (plan §7.4, §11.2). Per-node {limits, spend}. Spend is
// charged through the ledger so the projection counters equal measured spend
// (T1.2). Soft thresholds surface pressure as text; hard exhaustion makes the
// node block rather than loop.
import { uuid } from './util.js';

export const SPEND_KEYS = ['tokens', 'tool_calls', 'wall_ms'];

export class BudgetLedger {
  constructor(daemon, limits = {}) {
    this.daemon = daemon;
    this.limits = {
      tokens: limits.tokens ?? 1_000_000,
      tool_calls: limits.tool_calls ?? 200,
      wall_ms: limits.wall_ms ?? 900_000,
      spawn_depth: limits.spawn_depth ?? 2,
      fanout: limits.fanout ?? 4,
    };
    this.softThresholds = limits.soft_thresholds ?? [0.70, 0.90];
  }

  // Charge a node for measured spend. Emits budget.spent so the fold updates
  // projection counters; returns the event.
  charge(nodeId, spend = {}) {
    const clean = {};
    for (const k of SPEND_KEYS) {
      const v = spend[k];
      if (typeof v === 'number' && v >= 0) clean[k] = Math.round(v);
    }
    if (!Object.keys(clean).length) return null;
    return this.daemon.emit('budget.spent', {
      node_id: nodeId,
      payload: { spend: clean },
    });
  }

  // Current measured spend for a node, straight from the projection.
  spent(nodeId) {
    const n = this.daemon.state.nodes[nodeId];
    const out = { tokens: 0, tool_calls: 0, wall_ms: 0 };
    if (n) for (const k of SPEND_KEYS) out[k] = n.counters[k] || 0;
    return out;
  }

  // Fraction of the binding limit consumed, per axis.
  usage(nodeId) {
    const s = this.spent(nodeId);
    return {
      tokens: s.tokens / this.limits.tokens,
      tool_calls: s.tool_calls / this.limits.tool_calls,
      wall_ms: s.wall_ms / this.limits.wall_ms,
    };
  }

  // True when any axis has reached its hard limit.
  exhausted(nodeId) {
    const u = this.usage(nodeId);
    return u.tokens >= 1 || u.tool_calls >= 1 || u.wall_ms >= 1;
  }

  // Which axis is closest to (or over) the soft threshold — used to append a
  // pressure warning into a tool result rather than a new message (§7.4),
  // preserving the pinned prefix. Returns null below the lowest threshold.
  pressureNote(nodeId) {
    const u = this.usage(nodeId);
    let worst = null;
    for (const [axis, frac] of Object.entries(u)) {
      for (const t of this.softThresholds) {
        if (frac >= t && (worst === null || frac > worst.frac)) worst = { axis, frac, t };
      }
    }
    if (!worst) return null;
    const pct = Math.round(worst.frac * 100);
    return `[budget pressure] ${worst.axis} at ${pct}% of limit (threshold ${Math.round(worst.t * 100)}%). Conserve remaining budget.`;
  }

  // Headroom remaining on the tightest axis, for admission decisions.
  headroom(nodeId) {
    const u = this.usage(nodeId);
    return 1 - Math.max(u.tokens, u.tool_calls, u.wall_ms);
  }
}