// Grant broker + path-scoped parallel classes (plan §7.2, §7.5).
//
// A node's tool set is granted, never self-widened: `may()` is the only door.
// Intra-node parallelism is classified per operation:
//   never-parallel  — interactive / side-effecting serial ops
//   parallel-safe   — read-only ops on disjoint paths
//   path-scoped     — write ops; concurrent claims on overlapping path
//                     subtrees are refused (the lease system handles
//                     cross-node exclusion; this handles intra-node)
// Results of parallel ops must be re-ordered deterministically for replay and
// cache stability (§7.5) — `joinResults` sorts by the op's stable key.
export class GrantError extends Error {}

export const PARALLEL_CLASSES = {
  'ctx.fetch': 'parallel-safe',
  'ctx.request_skill': 'never-parallel',
  'graph.query': 'parallel-safe',
  'recall.query': 'parallel-safe',
  'mem.propose': 'never-parallel',
  'fs.read': 'parallel-safe',
  'fs.apply_diff': 'path-scoped',
  'fs.list': 'parallel-safe',
  'run.tests': 'never-parallel',
  'run.runner': 'never-parallel',
  'script.run': 'never-parallel',
  'task.report': 'never-parallel',
  'task.update': 'never-parallel',
  'task.block': 'never-parallel',
  'task.spawn': 'never-parallel',
  'backend.request': 'never-parallel',
};

// Normalize a workspace-relative path for subtree conflict checks: strip
// leading './', collapse duplicate slashes, reject absolute paths and '..'.
export function normalizePath(p) {
  if (typeof p !== 'string' || !p) throw new GrantError('path required');
  if (p.startsWith('/')) throw new GrantError(`absolute path not workspace-scoped: ${p}`);
  const parts = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new GrantError(`path escape rejected: ${p}`);
    parts.push(seg);
  }
  if (!parts.length) throw new GrantError('empty path');
  return parts.join('/');
}

// True when a is an ancestor of b, or equal (subtree overlap).
export function pathOverlaps(a, b) {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  return nb === na || nb.startsWith(na + '/');
}

export class GrantBroker {
  constructor() {
    this.grants = new Map();      // nodeId -> Set(tool)
    this.pathClaims = new Map();  // nodeId -> Map(path -> opId) for path-scoped ops
  }

  grant(nodeId, tools) {
    if (!this.grants.has(nodeId)) this.grants.set(nodeId, new Set());
    for (const t of tools) this.grants.get(nodeId).add(t);
    return this.grants.get(nodeId);
  }

  revoke(nodeId, tool) {
    this.grants.get(nodeId)?.delete(tool);
  }

  granted(nodeId) {
    return [...(this.grants.get(nodeId) ?? [])].sort();
  }

  // The only authority check. A node cannot widen its own grants.
  may(nodeId, tool) {
    return this.grants.get(nodeId)?.has(tool) ?? false;
  }

  requireMay(nodeId, tool) {
    if (!this.may(nodeId, tool)) throw new GrantError(`node ${nodeId} not granted ${tool}`);
  }

  parallelClass(tool) {
    return PARALLEL_CLASSES[tool] ?? 'never-parallel';
  }

  // Attempt to claim paths for a path-scoped op. Refuses on overlap with any
  // outstanding claim (from any node) unless it is the same op re-entering.
  claimPaths(nodeId, opId, tool, paths, { dryRun = false } = {}) {
    this.requireMay(nodeId, tool);
    const cls = this.parallelClass(tool);
    if (cls === 'parallel-safe') {
      // read-only: no exclusion, but still validate scoping
      for (const p of paths) normalizePath(p);
      return { claimed: paths.map(normalizePath), conflict: null };
    }
    if (cls === 'never-parallel') {
      return { claimed: [], conflict: null, serialized: true };
    }

    // path-scoped: check overlaps against every live claim
    const norm = paths.map(normalizePath);
    for (const [otherNode, claims] of this.pathClaims) {
      for (const [claimedPath, otherOp] of claims) {
        if (otherNode === nodeId && otherOp === opId) continue; // re-entry
        for (const p of norm) {
          if (pathOverlaps(claimedPath, p) || pathOverlaps(p, claimedPath)) {
            const conflict = { path: p, held_by: otherNode, held_op: otherOp, claimed: claimedPath };
            if (!dryRun) throw new GrantError(`path conflict on ${p}: held by ${otherNode}/${otherOp}`);
            return { claimed: [], conflict };
          }
        }
      }
    }
    if (!dryRun) {
      if (!this.pathClaims.has(nodeId)) this.pathClaims.set(nodeId, new Map());
      const mine = this.pathClaims.get(nodeId);
      for (const p of norm) mine.set(p, opId);
    }
    return { claimed: norm, conflict: null };
  }

  releasePaths(nodeId, opId) {
    const claims = this.pathClaims.get(nodeId);
    if (!claims) return;
    for (const [p, op] of [...claims]) if (op === opId) claims.delete(p);
    if (claims.size === 0) this.pathClaims.delete(nodeId);
  }

  // Deterministic re-ordering of parallel results for replay/cache stability.
  joinResults(results) {
    return [...results].sort((a, b) => {
      const ka = a.op_id ?? a.opId ?? '';
      const kb = b.op_id ?? b.opId ?? '';
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  }
}