// Sandbox economics (plan §7.3, T3.4).
//
// "Context startup cost is real -> measure and pool if justified." The cost of
// spinning up a QuickJS-WASM runtime is not free; whether to keep a warm pool
// is a measured decision, never an assumption. This module measures cold
// startup, warm reuse, and fuel-handler overhead, then emits a
// `sandbox.pool_decided` receipt carrying the numbers and the verdict.
import { uuid } from '../util.js';

// Measure the cost of instantiating a fresh runtime (cold) vs reusing one
// (warm). `makeRuntime` must return a NEW runtime each call for the cold
// measurement; warm reuses a single instance.
export async function measureStartup({ makeRuntime, samples = 5, warmCode = '1+1', fuelLimit = 50_000 }) {
  const cold = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const rt = await makeRuntime();
    await rt.instantiate?.();
    // one trivial execute to force the context to be usable
    rt.execute?.({ code: warmCode, hostInvoke: () => ({}), grantedTools: [], timeoutMs: 1000, fuelLimit });
    cold.push(performance.now() - t0);
    rt.dispose?.();
  }

  // Warm: one runtime, many executes.
  const warmRt = await makeRuntime();
  await warmRt.instantiate?.();
  // prime
  warmRt.execute?.({ code: warmCode, hostInvoke: () => ({}), grantedTools: [], timeoutMs: 1000, fuelLimit });
  const warm = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    warmRt.execute?.({ code: warmCode, hostInvoke: () => ({}), grantedTools: [], timeoutMs: 1000, fuelLimit });
    warm.push(performance.now() - t0);
  }
  warmRt.dispose?.();

  // Fuel-handler overhead: same trivial code with a tight fuel limit (handler
  // polls every opcode) vs effectively-unlimited.
  const withFuel = [];
  const fuelRt = await makeRuntime();
  await fuelRt.instantiate?.();
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    fuelRt.execute?.({ code: warmCode, hostInvoke: () => ({}), grantedTools: [], timeoutMs: 1000, fuelLimit: 1000 });
    withFuel.push(performance.now() - t0);
  }
  fuelRt.dispose?.();

  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  const coldAvg = avg(cold);
  const warmAvg = avg(warm);
  const fuelAvg = avg(withFuel);

  return {
    samples,
    cold_startup_ms: round(coldAvg),
    warm_execute_ms: round(warmAvg),
    fuel_overhead_ms: round(Math.max(0, fuelAvg - warmAvg)),
    cold_samples_ms: cold.map(round),
    warm_samples_ms: warm.map(round),
  };
}

// Decide pooling from measured numbers. Justification: a warm pool pays off
// when cold startup is large relative to warm execute AND runs are frequent.
// `runsPerMinute` is the workload assumption; the decision is recorded with
// its basis so it can be re-measured, never asserted from memory.
export function decidePool(measures, { runsPerMinute = 1, poolSize = 2, breakEvenMs = 5 } = {}) {
  const { cold_startup_ms, warm_execute_ms, fuel_overhead_ms } = measures;
  // Savings per run from pooling ≈ cold - warm. Amortize pool cost.
  const perRunSaving = cold_startup_ms - warm_execute_ms;
  const justified = perRunSaving > breakEvenMs && runsPerMinute >= 1;
  return {
    decision: justified ? 'pool' : 'direct',
    pool_size: justified ? poolSize : 0,
    per_run_saving_ms: round(perRunSaving),
    runs_per_minute_assumed: runsPerMinute,
    break_even_ms: breakEvenMs,
    basis: 'measured',
    fuel_overhead_ms,
  };
}

// Emit the receipt into the graph. node_id may be a scheduler/root node or null.
export function recordPoolDecision(daemon, { measures, decision, nodeId = null, scriptHash = null }) {
  const receipt = {
    receipt_id: 'pool_' + uuid(),
    ts_wall: Date.now(),
    ...measures,
    // alias consumed by the projection fold + web inspector
    startup_ms: measures.cold_startup_ms,
    ...decision,
    script_hash: scriptHash,
  };
  return daemon.emit('sandbox.pool_decided', {
    node_id: nodeId,
    payload: receipt,
  });
}

function round(x) { return Math.round(x * 1000) / 1000; }