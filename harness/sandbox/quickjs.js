// QuickJS-WASM runtime adapter (plan §7.3, §1.3).
//
// Real WASM sandbox: zero Node APIs inside the VM. Host functions bound into
// the script are EXACTLY the node's granted tools (structural grant
// containment — an ungranted tool is not merely refused, it does not exist in
// the script's world). Fuel + wall-clock timeout enforced via the runtime's
// interrupt handler; memory ceiling via newRuntime({memoryLimitMb}).
//
// Inner calls route back through the bridge's hostInvoke, so they hit the same
// grant check / idempotency / budget ledger as any other tool call (§7.3:
// "inner calls charge the node budget through the same broker").
//
// API notes (quickjs-emscripten 0.32): QJS.newRuntime({memoryLimitMb}) ->
// rt.newContext(); ctx.global is a getter; evalCode returns SuccessOrFail;
// host fns decode via ctx.getString and return ctx.newString. Handles must be
// disposed per-run or the runtime aborts its gc_obj_list assertion on dispose.
import { stableStringify } from '../util.js';

let _core = null;
let _variant = null;

async function loadCore() {
  if (_core) return _core;
  const variantMod = await import('@jitl/quickjs-wasmfile-release-sync');
  const coreMod = await import('quickjs-emscripten-core');
  _variant = variantMod.default ?? variantMod;
  _core = coreMod;
  return _core;
}

export class QuickJsRuntime {
  constructor({ memoryLimitMb = 128, stackLimitMb = 1 } = {}) {
    this.memoryLimitMb = memoryLimitMb;
    this.stackLimitMb = stackLimitMb;
    this.QJS = null;
    this.rt = null;
  }

  // Instantiate the WASM module + runtime. Measured by T3.4 (startup cost).
  async instantiate() {
    const core = await loadCore();
    if (!this.QJS) this.QJS = await core.newQuickJSWASMModuleFromVariant(_variant);
    this.rt = this.QJS.newRuntime({ memoryLimitMb: this.memoryLimitMb, stackLimitMb: this.stackLimitMb });
    return this;
  }

  // Bind the granted host tools as VM globals. Name mapping mirrors the
  // bridge: dotted tool names become identifier-safe globals (fs.read -> fs_read).
  _bindHost(ctx, hostInvoke, grantedTools) {
    const bound = [];
    for (const tool of grantedTools) {
      const globalName = tool.replace(/[.\/]/g, '_');
      const fn = ctx.newFunction(globalName, (...handles) => {
        // A single JSON-string argument is the contract (bounded, schema'd).
        let args = {};
        if (handles.length && handles[0] !== undefined && handles[0] !== null) {
          try { args = JSON.parse(ctx.getString(handles[0])); } catch { args = { _raw: safeStr(ctx, handles[0]) }; }
        }
        let out;
        try { out = hostInvoke(tool, args); } catch (e) { out = { __error: String((e && e.message) || e) }; }
        return ctx.newString(JSON.stringify(out ?? null));
      });
      ctx.setProp(ctx.global, globalName, fn);
      bound.push(fn);
    }
    return bound;
  }

  execute({ code, hostInvoke, grantedTools = [], timeoutMs = 30_000, fuelLimit = null, memoryLimitMb = null, stdout = [], stderr = [] }) {
    if (!this.rt) throw new Error('QuickJsRuntime.instantiate() must be awaited before execute()');
    const ctx = this.rt.newContext();
    const keeps = [];
    const deadline = Date.now() + Math.max(0, timeoutMs);

    // Fuel + wall-clock via the interrupt handler. The handler is polled by
    // the VM between opcodes; returning true interrupts execution.
    let fuel = fuelLimit ?? 200_000;
    let interrupted = null;
    this.rt.setInterruptHandler(() => {
      if (Date.now() > deadline) { interrupted = 'timeout'; return true; }
      fuel -= 1;
      if (fuel <= 0) { interrupted = 'fuel_exhausted'; return true; }
      return false;
    });

    // print/log capture -> stdout; printErr -> stderr.
    const logFn = ctx.newFunction('print', (...a) => { stdout.push(a.map((h) => safeStr(ctx, h)).join(' ')); return undefined; });
    const logErrFn = ctx.newFunction('printErr', (...a) => { stderr.push(a.map((h) => safeStr(ctx, h)).join(' ')); return undefined; });
    keeps.push(logFn, logErrFn);
    ctx.setProp(ctx.global, 'print', logFn);
    ctx.setProp(ctx.global, 'printErr', logErrFn);
    // console.log -> print, so ordinary script logging is captured.
    const consoleObj = ctx.newObject();
    keeps.push(consoleObj);
    ctx.setProp(consoleObj, 'log', logFn);
    ctx.setProp(ctx.global, 'console', consoleObj);

    const boundFns = this._bindHost(ctx, hostInvoke, grantedTools);
    keeps.push(...boundFns);

    let exit = 'ok';
    let error = null;
    let value = null;
    try {
      const res = ctx.evalCode(String(code), 'script.run');
      const core = _core;
      if (core.isSuccess(res)) {
        const v = ctx.unwrapResult(res);
        try { value = ctx.getNumber(v); } catch {
          try { value = ctx.getString(v); } catch { value = null; }
        }
        try { v.dispose(); } catch { /* already gone */ }
      } else {
        // A fail result is {error: <handle>, onUnwrap}: res.error IS the error
        // handle. Passing it through unwrapResult throws/mis-handles and leaks
        // the handle, which aborts the runtime's gc_obj_list on dispose.
        const eh = res.error;
        error = safeStr(ctx, eh);
        try { eh.dispose(); } catch { /* best effort */ }
        exit = interrupted === 'timeout' ? 'timeout'
          : interrupted === 'fuel_exhausted' ? 'fuel_exhausted'
          : /memory|out of memory/i.test(error || '') ? 'memory_exceeded'
          : 'error';
      }
    } catch (e) {
      error = String((e && e.message) || e);
      exit = interrupted === 'timeout' ? 'timeout' : interrupted === 'fuel_exhausted' ? 'fuel_exhausted' : 'error';
    } finally {
      // Dispose every created handle, then the context, or the WASM runtime
      // aborts on its gc_obj_list assertion.
      for (const k of keeps) { try { k.dispose(); } catch { /* best effort */ } }
      try { ctx.dispose(); } catch { /* best effort */ }
      try { this.rt.setInterruptHandler(null); } catch { /* best effort */ }
    }

    return {
      exit,
      error,
      value,
      stdout: stdout.join('\n'),
      stderr: stderr.join('\n'),
      fuel_used: (fuelLimit ?? 200_000) - Math.max(0, fuel),
    };
  }

  dispose() {
    try { this.rt?.dispose(); } catch { /* best effort */ }
    this.rt = null;
  }
}

function safeStr(ctx, h) {
  if (h === undefined || h === null) return '';
  try { return ctx.getString(h); } catch {
    try { return String(ctx.getNumber(h)); } catch { return ''; }
  }
}

export { stableStringify };