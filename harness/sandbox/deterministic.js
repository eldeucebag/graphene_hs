// Deterministic runtime — the gate-grade script executor.
//
// Implements the same runtime interface as QuickJsRuntime but interprets a
// plain call sequence instead of JavaScript, so T3.1–T3.4 test the bridge's
// budget/idempotency/grant/fuel invariants without WASM nondeterminism or
// timing. Production swaps in quickjs.js; the bridge is identical either way.
//
// Code shape:
//   { calls: [{ tool, args?, fuel? }], ... }
//   directives inside `calls`:
//     { directive: 'timeout' }            -> exit 'timeout'
//     { directive: 'memory_exceeded' }    -> exit 'memory_exceeded'
//     { directive: 'throw', message }     -> exit 'error'
//   Top-level:
//     fuelBudget   — total fuel for the run (overrides runtime default)
//     timeoutAfter — index after which a timeout fires (if no explicit directive)
export class DeterministicRuntime {
  constructor({ name = 'deterministic', defaultFuel = 10_000 } = {}) {
    this.name = name;
    this.defaultFuel = defaultFuel;
  }

  execute({ code, hostInvoke, grantedTools = [], timeoutMs = 30_000, fuelLimit = null, memoryLimitMb = 128, stdout = [], stderr = [] }) {
    const spec = typeof code === 'string' ? safeParse(code) : code;
    if (!spec || !Array.isArray(spec.calls)) {
      return { exit: 'error', error: 'deterministic runtime needs {calls:[{tool,args?}]}', stdout: '', stderr: '', fuel_used: 0 };
    }

    const fuelBudget = spec.fuelBudget ?? fuelLimit ?? this.defaultFuel;
    let fuel = fuelBudget;
    const startedAt = Date.now();

    for (let i = 0; i < spec.calls.length; i++) {
      const call = spec.calls[i];

      if (call.directive === 'timeout') {
        return { exit: 'timeout', error: `timeout after ${timeoutMs}ms (directive)`, stdout: stdout.join('\n'), stderr: stderr.join('\n'), fuel_used: fuelBudget - fuel };
      }
      if (call.directive === 'memory_exceeded') {
        return { exit: 'memory_exceeded', error: `memory limit ${memoryLimitMb}MB exceeded (directive)`, stdout: stdout.join('\n'), stderr: stderr.join('\n'), fuel_used: fuelBudget - fuel };
      }
      if (call.directive === 'throw') {
        stderr.push(call.message ?? 'script error');
        return { exit: 'error', error: call.message ?? 'script error', stdout: stdout.join('\n'), stderr: stderr.join('\n'), fuel_used: fuelBudget - fuel };
      }
      if (spec.timeoutAfter === i && !call.directive) {
        return { exit: 'timeout', error: `timeout after ${timeoutMs}ms (timeoutAfter)`, stdout: stdout.join('\n'), stderr: stderr.join('\n'), fuel_used: fuelBudget - fuel };
      }

      const cost = call.fuel ?? 1;
      if (fuel < cost) {
        return { exit: 'fuel_exhausted', error: `fuel budget ${fuelBudget} exhausted at call ${i}`, stdout: stdout.join('\n'), stderr: stderr.join('\n'), fuel_used: fuelBudget };
      }
      fuel -= cost;

      // Wall-clock timeout guard (deterministic runtimes finish in ~0ms, so
      // this only fires on an explicitly huge timeoutMs of 0).
      if (timeoutMs === 0) {
        return { exit: 'timeout', error: 'timeout after 0ms', stdout: stdout.join('\n'), stderr: stderr.join('\n'), fuel_used: fuelBudget - fuel };
      }

      // Route every named tool through hostInvoke so the bridge's grant check
      // is the single containment point — an attempt on an ungranted tool gets
      // logged as a denial rather than silently skipped (T3.3).
      const out = hostInvoke(call.tool, call.args ?? {});
      if (out && out.__denied) {
        stderr.push(`denied: ${call.tool} (${out.reason})`);
      } else if (spec.capture !== false) {
        stdout.push(JSON.stringify(out));
      }
    }

    return { exit: 'ok', value: spec.value ?? null, stdout: stdout.join('\n'), stderr: stderr.join('\n'), fuel_used: fuelBudget - fuel };
  }
}

function safeParse(s) {
  try { return JSON.parse(s); } catch { return null; }
}