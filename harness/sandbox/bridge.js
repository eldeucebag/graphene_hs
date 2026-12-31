// script.run bridge (plan §7.3) — the QuickJS-WASM RPC pipeline's broker side.
//
// The bridge is runtime-agnostic: it builds a host-function table from the
// node's grants and hands it to an injected runtime. Every inner call goes
// through the same pipeline as any other tool call:
//
//   grant check -> idempotency -> inner-call cap -> budget check
//   -> executor -> budget charge -> CAS commit -> step.executed receipt
//
// Invariants enforced here:
//   - Grant containment (§7.3): ungranted tools are refused and logged as
//     `tool.denied`; the runtime only ever sees granted host functions.
//   - No budget laundering (§7.3, T3.1): N inner calls charge N tool_calls
//     to the node ledger through the same BudgetLedger as direct calls.
//   - Idempotency (§11.4, T3.2): key = hash(script_hash, call_index, tool,
//     args). Replay returns the recorded result from CAS and skips the
//     executor entirely — zero duplicate side effects. The idempotency index
//     is rebuilt from the event log, so it survives restarts (T6.1 basis).
//   - Bounded results (§7.2 universal rule): full payloads drop to CAS;
//     inline excerpts are capped.
import { stableStringify, sha256, sha256Text } from '../util.js';
import { estimateTokens } from '../context/tokens.js';

const INLINE_LIMIT = 4096;

export class SandboxError extends Error {}

export function idempotencyKey(scriptHash, callIndex, tool, args) {
  return 'sha256:' + sha256(stableStringify({ script_hash: scriptHash, call_index: callIndex, tool, args: args ?? null }));
}

// Index of committed inner calls, rebuilt from the authoritative event log.
export class IdempotencyStore {
  constructor(daemon) {
    this.daemon = daemon;
    this.byKey = new Map();
    this.rebuild();
  }

  rebuild() {
    this.byKey.clear();
    for (const ev of this.daemon.log.readAll(0)) {
      if (ev.kind !== 'step.executed') continue;
      const p = ev.payload || {};
      if (p.idempotency_key && p.result_ref) {
        this.byKey.set(p.idempotency_key, { result_ref: p.result_ref, tool: p.tool ?? null, seq: ev.seq });
      }
    }
    return this.byKey.size;
  }

  has(key) { return this.byKey.has(key); }
  get(key) { return this.byKey.get(key) ?? null; }

  // Resolve a committed result from CAS.
  resolve(key) {
    const rec = this.byKey.get(key);
    if (!rec) return null;
    const hash = rec.result_ref.replace(/^(?:cas|drop):\/\/sha256:/, '');
    const doc = this.daemon.cas.getJSON(hash);
    return doc === null ? null : { ...doc, _result_ref: rec.result_ref };
  }
}

export class ScriptBridge {
  constructor(daemon, { grants, budget = null, executor = null, runtime, config = {}, idempotency = null } = {}) {
    if (!runtime) throw new SandboxError('ScriptBridge requires a runtime');
    this.daemon = daemon;
    this.grants = grants;               // GrantBroker
    this.budget = budget;               // BudgetLedger
    this.executor = executor;           // (tool, args, ctx) -> result object
    this.runtime = runtime;
    const lim = config.limits ?? {};
    this.timeoutMs = lim.script_timeout_ms ?? 30_000;
    this.innerCallCap = lim.script_inner_call_cap ?? 200;
    this.memoryLimitMb = lim.sandbox_memory_mb ?? 128;
    this.idem = idempotency ?? new IdempotencyStore(daemon);
  }

  // Resolve code_or_ref: drop:// refs load from CAS; strings/objects pass through.
  _resolveCode(code) {
    if (typeof code === 'string' && /^(?:drop|cas):\/\/sha256:/.test(code)) {
      const hash = code.replace(/^(?:drop|cas):\/\/sha256:/, '');
      const buf = this.daemon.cas.get(hash);
      if (buf === null) throw new SandboxError(`code ref not in CAS: ${code}`);
      return buf.toString('utf8');
    }
    return code;
  }

  scriptHashOf(code) {
    const text = typeof code === 'string' ? code : stableStringify(code);
    return 'sha256:' + sha256Text(text);
  }

  // §7.3 surface:
  // script.run(code_or_ref, grants_subset, timeout_ms, idempotency_key)
  //   -> {summary_inline, stdout_ref, stderr_ref, calls_ref, inner_calls, exit}
  run({ nodeId, code, allowedTools = null, timeoutMs = null, fuelLimit = null, runLabel = null } = {}) {
    if (!nodeId) throw new SandboxError('run requires nodeId');
    if (!this.daemon.state.nodes[nodeId]) throw new SandboxError(`no such node: ${nodeId}`);
    const resolved = this._resolveCode(code);
    const scriptHash = this.scriptHashOf(resolved);

    // Granted host functions = node grants ∩ requested subset (§7.3).
    let toolset = this.grants ? this.grants.granted(nodeId) : [];
    if (allowedTools) toolset = toolset.filter((t) => allowedTools.includes(t));

    const runCtx = {
      nodeId, scriptHash, runLabel,
      callIndex: 0,
      callLog: [],
      denied: [],
    };
    const hostInvoke = (tool, args) => this._invoke(runCtx, tool, args);

    const started = Date.now();
    const stdout = [];
    const stderr = [];
    const exec = this.runtime.execute({
      code: resolved,
      hostInvoke,
      grantedTools: toolset,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      fuelLimit,
      memoryLimitMb: this.memoryLimitMb,
      stdout,
      stderr,
    });
    // Runtimes may be sync or async; normalize.
    const result = (exec && typeof exec.then === 'function') ? exec : Promise.resolve(exec);
    return Promise.resolve(result).then((fin) => this._finalize(runCtx, fin, { scriptHash, toolset, stdout, stderr, started }));
  }

  _finalize(runCtx, fin, meta) {
    const wallMs = Date.now() - meta.started;
    const committed = runCtx.callLog.filter((c) => !c.replayed);
    const replayed = runCtx.callLog.filter((c) => c.replayed);

    // §7.2 universal rule: full payloads -> CAS; bounded inline excerpts.
    const stdoutText = (fin.stdout ?? meta.stdout.join('\n')) ?? '';
    const stderrText = (fin.stderr ?? meta.stderr.join('\n')) ?? '';
    const stdoutRef = this._drop(stdoutText, 'script.stdout', runCtx.nodeId);
    const stderrRef = this._drop(stderrText, 'script.stderr', runCtx.nodeId);
    const callsRef = this._drop(JSON.stringify(runCtx.callLog, null, 2), 'script.calls', runCtx.nodeId);

    const summary = {
      exit: fin.exit,
      error: fin.error ?? null,
      stdout: String(stdoutText).slice(0, INLINE_LIMIT),
      stderr: String(stderrText).slice(0, INLINE_LIMIT),
      denied: runCtx.denied,
      value: fin.value !== undefined ? fin.value : null,
    };

    return {
      exit: fin.exit,                       // ok|error|timeout|fuel_exhausted|memory_exceeded
      inner_calls: runCtx.callLog.length,   // <measured>
      committed_calls: committed.length,
      replayed_calls: replayed.length,
      denied_calls: runCtx.denied.length,
      script_hash: meta.scriptHash,
      wall_ms: wallMs,
      fuel_used: fin.fuel_used ?? null,
      summary_inline: summary,
      stdout_ref: stdoutRef,
      stderr_ref: stderrRef,
      calls_ref: callsRef,
    };
  }

  _drop(text, schema, producer) {
    const { hash } = this.daemon.cas.put(Buffer.from(String(text ?? ''), 'utf8'));
    return `cas://sha256:${hash}`;
  }

  // The one door: every inner call passes through here.
  _invoke(runCtx, tool, args) {
    runCtx.callIndex += 1;
    const callIndex = runCtx.callIndex;

    // 1. Grant containment — structurally only granted tools are bound, but
    //    the check lives here too (defense in depth) and attempts are logged.
    if (this.grants && !this.grants.may(runCtx.nodeId, tool)) {
      this.daemon.emit('tool.denied', {
        node_id: runCtx.nodeId,
        payload: { tool, reason: 'not_granted', call_index: callIndex, script_hash: runCtx.scriptHash },
      });
      runCtx.denied.push({ call_index: callIndex, tool, reason: 'not_granted' });
      return { __denied: true, reason: 'not_granted', tool };
    }

    // 2. Idempotency — replay returns the recorded result; the executor is
    //    never re-run and the budget is never re-charged (T3.2).
    const key = idempotencyKey(runCtx.scriptHash, callIndex, tool, args);
    if (this.idem.has(key)) {
      const rec = this.idem.resolve(key);
      runCtx.callLog.push({ call_index: callIndex, tool, key, replayed: true });
      if (rec) { const { _result_ref, ...rest } = rec; return rest; }
      return { __replayed_no_payload: true, key };
    }

    // 3. Inner-call cap (§7.3): committed calls this run, replays don't count.
    const committedSoFar = runCtx.callLog.filter((c) => !c.replayed).length;
    if (committedSoFar >= this.innerCallCap) {
      this.daemon.emit('tool.denied', {
        node_id: runCtx.nodeId,
        payload: { tool, reason: 'inner_call_cap', call_index: callIndex, cap: this.innerCallCap },
      });
      runCtx.denied.push({ call_index: callIndex, tool, reason: 'inner_call_cap' });
      return { __denied: true, reason: 'inner_call_cap', tool };
    }

    // 4. Budget: exhaustion denies further inner calls (no laundering past
    //    the ledger); the script receives the denial as an observation.
    if (this.budget && this.budget.exhausted(runCtx.nodeId)) {
      this.daemon.emit('tool.denied', {
        node_id: runCtx.nodeId,
        payload: { tool, reason: 'budget_exhausted', call_index: callIndex },
      });
      runCtx.denied.push({ call_index: callIndex, tool, reason: 'budget_exhausted' });
      return { __denied: true, reason: 'budget_exhausted', tool };
    }

    // 5. Execute (the only side-effecting step).
    let out;
    try {
      out = this.executor
        ? this.executor(tool, args ?? {}, { nodeId: runCtx.nodeId, callIndex, scriptHash: runCtx.scriptHash })
        : { ok: true, tool, args: args ?? {} };
    } catch (e) {
      out = { ok: false, error: String((e && e.message) || e) };
    }

    // 6. Charge the node ledger — same broker as direct tool calls (T3.1).
    const resultText = JSON.stringify(out);
    const tokens = estimateTokens(resultText);
    if (this.budget) this.budget.charge(runCtx.nodeId, { tool_calls: 1, tokens });

    // 7. Commit: CAS drop first, then the ledger event (audit is a gate).
    const { hash } = this.daemon.cas.put(Buffer.from(resultText, 'utf8'));
    const resultRef = `cas://sha256:${hash}`;
    this.daemon.emit('step.executed', {
      node_id: runCtx.nodeId,
      payload: {
        scope: 'script.call', tool, call_index: callIndex,
        idempotency_key: key, result_ref: resultRef,
        charged: { tool_calls: 1, tokens },
        script_hash: runCtx.scriptHash,
      },
      refs: [resultRef],
    });
    this.idem.byKey.set(key, { result_ref: resultRef, tool, seq: this.daemon.state.seq });

    runCtx.callLog.push({ call_index: callIndex, tool, key, replayed: false, charged: { tool_calls: 1, tokens } });
    return out;
  }
}