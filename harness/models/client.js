// OpenAI-compatible model client (plan §12). Used by probes and the router.
//
// The transport is injectable: deterministic gates drive probes/router with a
// fake transport (no network, no slow local model); production and the guarded
// live-probe path use the real fetch transport. API keys are resolved from an
// env var or a .env-style file at call time and are NEVER logged or stored in
// a profile/receipt — only the variable name is recorded.
import { readFileSync } from 'node:fs';
import { expandHome } from '../util.js';

export class ModelClientError extends Error {}

// Real transport: fetch with an abort timeout. Returns {status, json, text}.
async function fetchTransport(url, { method = 'GET', headers = {}, body = null, timeoutMs = 60_000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers, body, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

function parseEnvFile(path) {
  const out = {};
  let txt;
  try { txt = readFileSync(path, 'utf8'); } catch { return out; }
  for (const line of txt.split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#') || !s.includes('=')) continue;
    const i = s.indexOf('=');
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

export class ModelClient {
  constructor({ base_url, model, api_key_env = null, api_key_file = null, api_key_var = null, api_key_file_raw = null, transport = null, timeoutMs = 60_000, extraBody = null } = {}) {
    if (!base_url) throw new ModelClientError('base_url required');
    this.base_url = String(base_url).replace(/\/+$/, '');
    this.model = model ?? null;
    this.api_key_env = api_key_env;
    this.api_key_file = api_key_file ? expandHome(api_key_file) : null;
    this.api_key_var = api_key_var;
    // Raw-key file (whole content is the key), for owners keeping a single
    // secret in its own chmod-600 file.
    this.api_key_file_raw = api_key_file_raw ? expandHome(api_key_file_raw) : null;
    this.transport = transport ?? fetchTransport;
    this.timeoutMs = timeoutMs;
    // Binding-level default request params (e.g. {reasoning_effort:'off'} for
    // slow reasoning tiers). Per-call `extra` overrides these.
    this.extraBody = extraBody && typeof extraBody === 'object' ? extraBody : null;
  }

  // Resolve the key at call time. Returns null when unauthenticated. Never
  // throws on a missing key — an open local server needs none.
  resolveKey() {
    if (this.api_key_env) return process.env[this.api_key_env] ?? null;
    if (this.api_key_file && this.api_key_var) {
      const file = parseEnvFile(this.api_key_file);
      return file[this.api_key_var] ?? null;
    }
    if (this.api_key_file_raw) {
      try { return readFileSync(this.api_key_file_raw, 'utf8').trim() || null; } catch { return null; }
    }
    return null;
  }

  // Record only the *name* of the key source for grounding receipts.
  keySourceLabel() {
    if (this.api_key_env) return `env:${this.api_key_env}`;
    if (this.api_key_file && this.api_key_var) return `file:${this.api_key_var}`;
    if (this.api_key_file_raw) return 'file:raw';
    return 'none';
  }

  _headers() {
    const h = { 'Content-Type': 'application/json' };
    const key = this.resolveKey();
    if (key) h.Authorization = `Bearer ${key}`;
    return h;
  }

  async listModels() {
    const r = await this.transport(`${this.base_url}/models`, { method: 'GET', headers: this._headers(), timeoutMs: this.timeoutMs });
    if (r.status < 200 || r.status >= 300) throw new ModelClientError(`listModels HTTP ${r.status}: ${(r.text || '').slice(0, 160)}`);
    return r.json;
  }

  // Find this binding's model entry in a /v1/models response (identity + context).
  modelEntry(modelsResponse) {
    const data = modelsResponse?.data ?? [];
    return data.find((m) => m.id === this.model) ?? data[0] ?? null;
  }

  async chat({ messages, max_tokens = 256, temperature = 0, tools = null, model = null, extra = null }) {
    const body = { model: model ?? this.model, messages, max_tokens, temperature };
    if (tools) body.tools = tools;
    if (this.extraBody) Object.assign(body, this.extraBody);
    if (extra) Object.assign(body, extra);
    const t0 = Date.now();
    const r = await this.transport(`${this.base_url}/chat/completions`, {
      method: 'POST', headers: this._headers(), body: JSON.stringify(body), timeoutMs: this.timeoutMs,
    });
    if (r.status < 200 || r.status >= 300) {
      throw new ModelClientError(`chat HTTP ${r.status}: ${(r.text || JSON.stringify(r.json) || '').slice(0, 200)}`);
    }
    const d = r.json || {};
    const choice = d.choices?.[0] || {};
    return {
      content: choice.message?.content ?? null,
      reasoning_content: choice.message?.reasoning_content ?? choice.message?.reasoning ?? null,
      tool_calls: choice.message?.tool_calls ?? null,
      finish_reason: choice.finish_reason ?? null,
      usage: d.usage ?? null,
      latency_ms: Date.now() - t0,
      model: d.model ?? this.model,
      raw: d,
    };
  }
}