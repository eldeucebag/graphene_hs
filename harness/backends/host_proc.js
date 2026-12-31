// host-proc backend — rung 0 (plan §8.1).
//
// Deterministic executor: a workspace-scoped child process for runners where
// project tooling already exists (lint, unit tests, typecheck, git ops). No
// model in the loop. Grants are limited to workspace paths + declared
// commands. Cheapest and preferred whenever the work is code-expressible.
//
// Every result follows the universal rule (§7.2): bounded inline excerpt,
// full payload becomes a CAS drop.
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { randomUUID } from 'node:crypto';

export class BackendError extends Error {}

const DEFAULT_INLINE_LIMIT = 4096; // bytes of stdout/stderr kept inline

export class HostProcBackend {
  constructor({ workspaceRoot, allowedCommands = ['lint', 'test', 'typecheck', 'git'], cas = null, inlineLimit = DEFAULT_INLINE_LIMIT }) {
    this.workspaceRoot = resolve(workspaceRoot);
    this.allowedCommands = new Set(allowedCommands);
    this.cas = cas;
    this.inlineLimit = inlineLimit;
  }

  // Resolve + confine a workspace-relative cwd. Refuses escapes.
  resolveCwd(rel = '.') {
    const target = resolve(this.workspaceRoot, rel);
    const root = existsSync(this.workspaceRoot) ? realpathSync(this.workspaceRoot) : this.workspaceRoot;
    const real = existsSync(target) ? realpathSync(target) : target;
    const r = relative(root, real);
    if (r.startsWith('..') || resolve(root, r) !== real) {
      throw new BackendError(`cwd escapes workspace: ${rel}`);
    }
    return real;
  }

  // Only declared command families run here. `cmd` is the argv[0] basename or
  // a declared alias (lint/test/typecheck/git).
  checkCommand(cmd) {
    const base = String(cmd).split('/').pop();
    if (!this.allowedCommands.has(base) && !this.allowedCommands.has(cmd)) {
      throw new BackendError(`command not in host-proc allowlist: ${cmd}`);
    }
    return base;
  }

  // Run a declared command in a confined cwd. Returns a bounded result with
  // full output dropped to CAS (when a CAS is attached). async so that
  // validation errors (allowlist / cwd escape) surface as rejections, not
  // synchronous throws — callers can always `await` / `assert.rejects`.
  async run({ cmd, args = [], cwd = '.', env = {}, timeout_ms = 30_000, idempotency_key = null }) {
    const base = this.checkCommand(cmd);
    const workdir = this.resolveCwd(cwd);
    if (!existsSync(workdir)) throw new BackendError(`cwd does not exist: ${cwd}`);

    const started = Date.now();
    const child = spawn(base, args, {
      cwd: workdir,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    return new Promise((res, rej) => {
      let stdout = '';
      let stderr = '';
      let killed = false;
      const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeout_ms);

      child.stdout.on('data', (d) => { if (stdout.length < 1 << 20) stdout += d; });
      child.stderr.on('data', (d) => { if (stderr.length < 1 << 20) stderr += d; });

      child.on('error', (e) => { clearTimeout(timer); rej(new BackendError(`spawn failed: ${e.message}`)); });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        const wall_ms = Date.now() - started;
        const full = Buffer.from(JSON.stringify({
          cmd: base, args, cwd, code, signal, killed, wall_ms,
          ts: new Date().toISOString(), stdout, stderr,
        }, null, 2));

        let output_ref = null;
        if (this.cas) {
          const { hash } = this.cas.put(full);
          output_ref = `cas://sha256:${hash}`;
        }

        res({
          exit: killed ? 'timeout' : (code === 0 ? 'ok' : 'error'),
          code, signal, killed, wall_ms,
          idempotency_key,
          summary_inline: {
            stdout: stdout.slice(0, this.inlineLimit),
            stderr: stderr.slice(0, this.inlineLimit),
            truncated: stdout.length > this.inlineLimit || stderr.length > this.inlineLimit,
          },
          output_ref,
          substrate: { class: 'host-proc', target_os: 'linux', exclusive: false },
        });
      });
    });
  }
}