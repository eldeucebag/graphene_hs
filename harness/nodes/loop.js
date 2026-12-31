// Node loop + state machine (plan §7.1, §11.1) and the completion predicate
// (§10.1): `done` requires every acceptance check to pass with receipts
// produced by a node that is NOT the worker. Self-report is never sufficient.
import { uuid } from '../util.js';
import { validate } from '../contracts/registry.js';

// §11.1 states. Transitions are enforced; anything else throws.
export const STATES = ['queued', 'admitted', 'running', 'waiting_tool', 'verifying', 'done', 'blocked', 'failed', 'cancelled', 'interrupted'];

const TRANSITIONS = {
  queued: ['admitted', 'cancelled'],
  admitted: ['running', 'cancelled', 'blocked'],
  running: ['waiting_tool', 'verifying', 'blocked', 'failed', 'cancelled', 'interrupted'],
  waiting_tool: ['running', 'blocked', 'failed', 'cancelled', 'interrupted'],
  verifying: ['done', 'running', 'blocked', 'failed', 'cancelled', 'interrupted'],
  done: [],
  blocked: ['running', 'cancelled', 'failed'],   // critique-retry feeds back as next step
  failed: [],
  cancelled: [],
  interrupted: ['running', 'blocked', 'cancelled'],
};

export class LoopError extends Error {}

export class TaskLoop {
  constructor(daemon, { budget = null, grants = null, id = 'task_1', spec = null } = {}) {
    this.daemon = daemon;
    this.budget = budget;
    this.grants = grants;
    this.id = id;
    this.spec = spec;
    this.status = 'queued';
  }

  setState(next) {
    if (!STATES.includes(next)) throw new LoopError(`unknown state: ${next}`);
    const allowed = TRANSITIONS[this.status] || [];
    if (!allowed.includes(next)) {
      throw new LoopError(`illegal transition ${this.status} -> ${next}`);
    }
    this.status = next;
    this.daemon.emit('node.status', { node_id: this.id, payload: { status: next } });
    return next;
  }

  admit() {
    if (!this.daemon.state.nodes[this.id]) {
      this.daemon.emit('node.created', {
        node_id: this.id,
        payload: { kind: 'Task', parent: this.spec?.parent ?? 'root_1', status: 'queued', spec: this.spec },
      });
      this.daemon.emit('edge.created', {
        payload: { src: this.spec?.parent ?? 'root_1', dst: this.id, edge_kind: 'owns' },
      });
      if (this.spec) {
        validate('task_spec', this.spec);
        this.daemon.emit('spec.issued', { node_id: this.id, payload: { spec: this.spec } });
      }
    }
    this.setState('admitted');
    return this;
  }

  // §10.1: run acceptance via a non-worker. `runner` is an injected function
  // (acceptance_id) -> {pass, ...}; `executedBy` must differ from this node.
  // Returns receipts; never mutates status by itself.
  runAcceptance({ acceptance, runner, executedBy }) {
    if (!Array.isArray(acceptance) || !acceptance.length) {
      throw new LoopError('acceptance set is empty — nothing can verify done');
    }
    if (!executedBy || executedBy === this.id) {
      throw new LoopError('acceptance must be re-executed by a non-worker node');
    }
    const receipts = [];
    for (const ac of acceptance) {
      const out = runner(ac) || {};
      const receipt = {
        acceptance_id: ac.id,
        task_id: this.id,
        kind: ac.kind ?? 'test',
        runner: { kind: out.kind ?? 'deterministic', binding_ref: null, version: out.version ?? null },
        executed_by_node: executedBy,
        substrate: out.substrate ?? { class: 'host-proc', target_os: 'linux', exclusive: false },
        result: out.pass ? 'pass' : 'fail',
        output_ref: out.output_ref ?? null,
        counters: out.counters ?? {},
        repeats: out.repeats ?? 1,
        variance: out.variance ?? null,
      };
      validate('acceptance_receipt', receipt);
      this.daemon.emit('acceptance.run', {
        node_id: executedBy,
        payload: receipt,
        refs: receipt.output_ref ? [receipt.output_ref] : [],
      });
      receipts.push(receipt);
    }
    return receipts;
  }

  // The completion predicate. Only reaches `done` when every acceptance
  // receipt passes AND was produced by a non-worker. Otherwise blocked/failed.
  // Honors the §11.1 state machine: admitted -> running -> verifying -> terminal.
  finish({ acceptance, runner, executedBy }) {
    if (this.status === 'admitted') this.setState('running');

    // Hard budget exhaustion blocks rather than loops (T1.2) — checked first so
    // an exhausted node does not spend more work on acceptance.
    if (this.budget && this.budget.exhausted(this.id)) {
      this.setState('blocked');
      return { done: false, reason: 'budget_exhausted', receipts: [] };
    }

    const receipts = this.runAcceptance({ acceptance, runner, executedBy });
    const allPass = receipts.every((r) => r.result === 'pass');
    const nonWorker = receipts.every((r) => r.executed_by_node !== this.id);

    this.setState('verifying');

    if (allPass && nonWorker) {
      this.setState('done');
      return { done: true, reason: 'acceptance_passed', receipts };
    }

    // Failure feeds the failed receipt back as the next step's input
    // (structured critique-retry), bounded by config — here: go to blocked.
    this.setState('blocked');
    return {
      done: false,
      reason: allPass ? 'worker_self_report' : 'acceptance_failed',
      receipts,
    };
  }

  // §11.2 no-progress detection: repeated identical tool-call hashes within a
  // window. Returns true when the last `window` calls are identical.
  static noProgress(recentCallHashes, window = 3) {
    if (recentCallHashes.length < window) return false;
    const tail = recentCallHashes.slice(-window);
    return tail.every((h) => h === tail[0]);
  }
}