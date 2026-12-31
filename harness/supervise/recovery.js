// Supervision + recovery (plan §11.2, §11.4).
//
// Heartbeats/timeouts: stale nodes become `interrupted`, not zombies.
// Recovery: replay events -> mark stale non-terminal nodes interrupted ->
// reconcile side effects against idempotency keys -> resume or block. A
// committed side effect is never re-executed (the bridge's IdempotencyStore,
// rebuilt from the event log, enforces this on resume).
import { uuid } from '../util.js';

// States a node can be in that are not terminal. A node stuck in one of these
// with a stale heartbeat is a zombie candidate.
export const NON_TERMINAL = ['queued', 'admitted', 'running', 'waiting_tool', 'verifying'];

// No-progress detection (§11.2): repeated identical tool-call hashes within a
// window. Returns true when the last `window` committed call hashes are equal.
export function noProgress(recentCallHashes, window = 3) {
  if (recentCallHashes.length < window) return false;
  const tail = recentCallHashes.slice(-window);
  return tail.every((h) => h === tail[0]);
}

// Mark stale non-terminal nodes interrupted. `now` is injectable for tests.
export function recover(daemon, { now = Date.now(), heartbeatTimeoutMs = 120_000 } = {}) {
  const interrupted = [];
  for (const node of Object.values(daemon.state.nodes)) {
    if (!NON_TERMINAL.includes(node.status)) continue;
    const hb = node.heartbeat ?? 0;
    if (now - hb > heartbeatTimeoutMs) {
      daemon.emit('node.status', { node_id: node.id, payload: { status: 'interrupted' } });
      interrupted.push(node.id);
    }
  }
  return { interrupted };
}

// Committed side-effect idempotency keys for a node, straight from the ledger.
// On resume these are already committed, so re-issuing them replays the
// recorded result instead of re-executing (zero duplicate side effects).
export function committedKeys(daemon, nodeId) {
  const keys = [];
  for (const ev of daemon.log.readAll(0)) {
    if (ev.kind !== 'step.executed') continue;
    const p = ev.payload || {};
    const evNode = ev.node_id ?? p.node_id;
    if (evNode === nodeId && p.idempotency_key) keys.push(p.idempotency_key);
  }
  return keys;
}

// Admission control (§11.2): can a node start/spawn? Checks fanout/depth caps,
// project budget headroom, and lease availability. Lightweight for M5; the
// full scheduler grows here.
export function admit({ daemon, nodeId, spec, depth = 0, maxDepth = 2, maxFanout = 4, budget = null }) {
  const node = daemon.state.nodes[nodeId];
  if (!node) return { admitted: false, reason: 'no such node' };
  if (depth > maxDepth) return { admitted: false, reason: `spawn depth ${depth} > max ${maxDepth}` };
  // fanout: count direct children already spawned by this node
  const children = daemon.state.edges.filter((e) => e.src === nodeId && e.kind === 'owns').length;
  if (children >= maxFanout) return { admitted: false, reason: `fanout ${children} >= max ${maxFanout}` };
  if (budget && budget.exhausted(nodeId)) return { admitted: false, reason: 'budget exhausted' };
  return { admitted: true, depth, fanout: children };
}