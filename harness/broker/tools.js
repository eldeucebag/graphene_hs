// Tool dispatch broker (§7.2): workspace-scoped file ops + deterministic
// runner. Grants-gated (may() is the only door), idempotent (committed
// results replay, never re-execute — §11.4), bounded results (inline excerpt
// + full payload to CAS — the single rule that keeps transcripts clean).
import { join, resolve, relative, isAbsolute, dirname } from 'node:path';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { stableStringify, sha256 } from '../util.js';

export class ToolError extends Error {}

const DEFAULT_INLINE_LIMIT = 1600;

// Apply a unified diff hunk-by-hunk. Each hunk's old side is located by
// exact context match (first occurrence at/after the previous hunk's end),
// so minor line-number drift is tolerated but content mismatches fail loudly.
// Single-file diffs only; multi-file diffs are rejected.
export function applyUnifiedDiff(text, diff) {
  const out = String(text).split('\n');
  const diffLines = String(diff).split('\n');
  let searchFrom = 0;
  let hunks = 0;
  let sawHeader = false;
  for (let i = 0; i < diffLines.length; i++) {
    const l = diffLines[i];
    if (/^--- /.test(l)) {
      if (sawHeader) throw new ToolError('multi-file diffs are not supported (single-file only)');
      sawHeader = true;
      continue;
    }
    if (/^\+\+\+ /.test(l)) continue;
    if (!/^@@/.test(l)) continue;
    const m = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(l);
    if (!m) throw new ToolError(`malformed hunk header: ${l.slice(0, 60)}`);
    i++;
    const oldLines = [];
    const newLines = [];
    while (i < diffLines.length && !/^@@/.test(diffLines[i]) && !/^--- /.test(diffLines[i]) && !/^\+\+\+ /.test(diffLines[i])) {
      const d = diffLines[i];
      if (d.startsWith(' ')) { oldLines.push(d.slice(1)); newLines.push(d.slice(1)); }
      else if (d.startsWith('-')) oldLines.push(d.slice(1));
      else if (d.startsWith('+')) newLines.push(d.slice(1));
      // bare '' lines carry no content in a diff; skip
      i++;
    }
    i--;
    if (!oldLines.length && !newLines.length) continue;
    if (!oldLines.length) {
      // pure insertion at the search cursor
      out.splice(searchFrom, 0, ...newLines);
      searchFrom += newLines.length;
      hunks++;
      continue;
    }
    let at = -1;
    for (let j = searchFrom; j <= out.length - oldLines.length; j++) {
      let ok = true;
      for (let k = 0; k < oldLines.length; k++) {
        if (out[j + k] !== oldLines[k]) { ok = false; break; }
      }
      if (ok) { at = j; break; }
    }
    if (at < 0) throw new ToolError(`hunk ${hunks + 1}: context not found (old side, ${oldLines.length} lines)`);
    out.splice(at, oldLines.length, ...newLines);
    searchFrom = at + newLines.length;
    hunks++;
  }
  if (!hunks) throw new ToolError('diff contains no hunks');
  return out.join('\n');
}

export class ToolBroker {
  constructor(daemon, { workspaceRoot, grants = null, hostProc = null, inlineLimit = DEFAULT_INLINE_LIMIT } = {}) {
    if (!workspaceRoot) throw new ToolError('workspaceRoot required');
    this.daemon = daemon;
    this.workspaceRoot = resolve(workspaceRoot);
    this.grants = grants;
    this.hostProc = hostProc;
    this.inlineLimit = inlineLimit;
    mkdirSync(this.workspaceRoot, { recursive: true });
  }

  // Workspace containment: every path resolves inside the workspace or it's refused.
  _inside(p) {
    const abs = resolve(this.workspaceRoot, String(p ?? ''));
    const rel = relative(this.workspaceRoot, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new ToolError(`path outside workspace: ${p}`);
    return abs;
  }

  _drop(buf, { producer, schema }) {
    const d = this.daemon.cas.put(buf);
    this.daemon.emit('drop.written', { payload: { hash: `sha256:${d.hash}`, producer, schema, bytes: d.bytes } });
    return `drop://sha256:${d.hash}`;
  }

  _boundedJson(value) {
    const s = JSON.stringify(value, null, 1);
    if (s.length <= this.inlineLimit) return s;
    return s.slice(0, this.inlineLimit) + `… [${s.length - this.inlineLimit} more chars truncated]`;
  }

  // Look up a committed result for an idempotency key (§11.4 replay).
  _recorded(nodeId, key) {
    for (const ev of this.daemon.log.readAll(0)) {
      if (ev.kind !== 'step.executed') continue;
      const p = ev.payload || {};
      if (p.idempotency_key !== key || !p.result_ref) continue;
      const m = /^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/.exec(p.result_ref);
      if (!m) continue;
      const buf = this.daemon.cas.get(m[1]);
      if (!buf) continue;
      try {
        const doc = JSON.parse(buf.toString('utf8'));
        if (doc && doc.result !== undefined) return { ok: doc.result?.ok !== false, result: doc.result, ref: p.result_ref };
      } catch { /* not a result doc */ }
    }
    return null;
  }

  async execute(nodeId, { name, args = {}, stepId = null, callHash = null } = {}) {
    if (this.grants && !this.grants.may(nodeId, name)) {
      throw new ToolError(`node ${nodeId} not granted ${name} — grants are never self-widened`);
    }
    const key = stepId ? 'sha256:' + sha256(stableStringify({ stepId, name, args })) : null;
    if (key) {
      const prev = this._recorded(nodeId, key);
      if (prev) return { ...prev, inline: this._boundedJson(prev.result), replayed: true };
    }

    let result;
    try {
      if (name === 'fs.read') result = this._read(args);
      else if (name === 'fs.list') result = this._list(args);
      else if (name === 'fs.apply_diff') result = this._applyDiff(nodeId, args);
      else if (name === 'fs.write') result = this._write(nodeId, args);
      else if (name === 'run.tests') result = await this._runTests(args);
      else throw new ToolError(`unknown tool: ${name}`);
    } catch (e) {
      result = { ok: false, error: String(e?.message ?? e) };
    }

    const ref = this._drop(
      Buffer.from(stableStringify({ node: nodeId, step_id: stepId, name, args, result, ts_wall: Date.now() }), 'utf8'),
      { producer: nodeId, schema: 'tool_result' },
    );
    const ev = this.daemon.emit('step.executed', {
      node_id: nodeId,
      payload: {
        kind: 'tool', name, ok: result.ok !== false,
        idempotency_key: key, call_hash: callHash, result_ref: ref,
        error: result.error ?? null,
      },
      refs: [ref],
    });
    return { ok: result.ok !== false, inline: this._boundedJson(result), ref, result, event_seq: ev.seq };
  }

  // ---- tools ----------------------------------------------------------------

  _read({ path } = {}) {
    if (typeof path !== 'string' || !path) throw new ToolError('fs.read requires {path}');
    const abs = this._inside(path);
    if (!existsSync(abs)) throw new ToolError(`no such file: ${path}`);
    const content = readFileSync(abs, 'utf8');
    return { ok: true, path, bytes: content.length, content };
  }

  _list({ path = '.' } = {}) {
    const abs = this._inside(path);
    if (!existsSync(abs)) throw new ToolError(`no such directory: ${path}`);
    const entries = readdirSync(abs, { withFileTypes: true })
      .map((d) => (d.isDirectory() ? d.name + '/' : d.name))
      .sort();
    return { ok: true, path, entries: entries.slice(0, 200) };
  }

  _applyDiff(nodeId, { path, diff } = {}) {
    if (typeof path !== 'string' || !path) throw new ToolError('fs.apply_diff requires {path, diff}');
    if (typeof diff !== 'string' || !diff) throw new ToolError('fs.apply_diff requires {path, diff}');
    const abs = this._inside(path);
    if (!existsSync(abs)) throw new ToolError(`no such file: ${path}`);
    const before = readFileSync(abs, 'utf8');
    const after = applyUnifiedDiff(before, diff);
    if (after === before) return { ok: false, error: 'diff produced no change (hunks did not apply)' };
    // archive, never delete: the pre-mutation body goes to CAS before the write
    this._drop(Buffer.from(before, 'utf8'), { producer: nodeId, schema: 'file_backup' });
    writeFileSync(abs, after, 'utf8');
    return {
      ok: true, path,
      before_hash: 'sha256:' + sha256(Buffer.from(before, 'utf8')),
      after_hash: 'sha256:' + sha256(Buffer.from(after, 'utf8')),
    };
  }

  // create-or-overwrite inside the workspace; overwrites archive the prior
  // body to CAS first (archive, never delete — same discipline as diffs)
  _write(nodeId, { path, content } = {}) {
    if (typeof path !== 'string' || !path) throw new ToolError('fs.write requires {path, content}');
    if (typeof content !== 'string') throw new ToolError('fs.write requires {path, content}');
    const abs = this._inside(path);
    const existed = existsSync(abs);
    if (existed) this._drop(Buffer.from(readFileSync(abs, 'utf8'), 'utf8'), { producer: nodeId, schema: 'file_backup' });
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    return {
      ok: true, path, created: !existed, bytes: content.length,
      after_hash: 'sha256:' + sha256(Buffer.from(content, 'utf8')),
    };
  }

  async _runTests({ cmd, args = [], timeout_ms = 30_000 } = {}) {
    if (!this.hostProc) throw new ToolError('run.tests requires a host-proc backend');
    const command = Array.isArray(cmd) ? cmd.map(String) : String(cmd ?? '').split(/\s+/).filter(Boolean);
    if (!command.length) throw new ToolError('run.tests requires {cmd}');
    const out = await this.hostProc.run({
      cmd: command[0], args: [...command.slice(1), ...(Array.isArray(args) ? args.map(String) : [])],
      cwd: '.', timeout_ms,
    });
    return {
      ok: out.code === 0,
      exit_code: out.code ?? null,
      stdout: String(out.stdout ?? ''),
      stderr: String(out.stderr ?? ''),
      output_ref: out.output_ref ?? null,
      wall_ms: out.wall_ms ?? null,
    };
  }
}