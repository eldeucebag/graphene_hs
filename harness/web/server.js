// Graphene web frontend — webchat + explorers over the durability layer.
// Plain node:http, no framework, no build step. Binds 0.0.0.0:8067 for LAN.
//
// Reads are read-only over the event log + mirror. Writes (webchat,
// projects, skills, CAS) go through short-lived GraphDaemon opens — the M1
// conditional-seq guards make appends safe alongside the CLI writer
// (documented deviation from strict single-writer; same pattern, one lane).
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync } from 'node:fs';
import { join, extname, dirname, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { readEventsReadOnly } from '../graph/events.js';
import { Mirror } from '../graph/mirror.js';
import { serialize } from '../graph/projections.js';
import { contractNames, structuralCheck } from '../contracts/registry.js';
import { GraphDaemon } from '../graph/daemon.js';
import { ModelClient } from '../models/client.js';
import { AssetStore } from '../assets/store.js';
import { soulFor, ROOT_SOUL } from '../souls/souls.js';
import { TaskLoop } from '../nodes/loop.js';
import { runTaskLoop } from '../nodes/dispatch.js';
import { ToolBroker } from '../broker/tools.js';
import { GrantBroker } from '../broker/grants.js';
import { HostProcBackend } from '../backends/host_proc.js';
import { ContainerBackend } from '../backends/container.js';
import { BudgetLedger } from '../budget.js';
import { ModelRegistry } from '../models/registry.js';
import { Router } from '../models/router.js';
import { loadProfiles, generateStep } from '../models/generate.js';
import { sha256, uuid } from '../util.js';
import yaml from 'js-yaml';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function json(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body, null, 2));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

export function startServer({ projectRoot, publicDir, port = 8067, host = '0.0.0.0' }) {
  const eventsPath = join(projectRoot, 'graph', 'events.jsonl');
  const mirrorPath = join(projectRoot, 'graph', 'index.sqlite');

  // Read-only mirror handle; reopened per request would be wasteful, and WAL
  // readers coexist with the writer, so one long-lived read handle is fine.
  let mirror = null;
  function getMirror() {
    if (!mirror || !existsSync(mirrorPath)) {
      if (mirror) { try { mirror.close(); } catch { /* ignore */ } }
      mirror = new Mirror(mirrorPath).open({ readOnly: existsSync(mirrorPath) });
    }
    return mirror;
  }

  function readEvents(limit = 200) {
    const { events, torn, missing } = readEventsReadOnly(eventsPath);
    const slice = limit > 0 ? events.slice(-limit) : events;
    return { events: slice, total: events.length, torn, missing: !!missing };
  }

  // ---- write-capable helpers (webchat lanes) -------------------------------
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 8 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); }
      });
      req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad JSON body')); } });
      req.on('error', reject);
    });
  }

  function openGraph() {
    const d = new GraphDaemon(projectRoot);
    d.open();
    return d;
  }

  const providersPath = join(projectRoot, 'providers.json');
  const keyDir = join(projectRoot, '.providers-keys');
  function loadProviders() {
    if (!existsSync(providersPath)) return { active: null, providers: [] };
    try { return JSON.parse(readFileSync(providersPath, 'utf8')); } catch { return { active: null, providers: [] }; }
  }
  function saveProviders(p) {
    mkdirSync(keyDir, { recursive: true });
    // api keys live in per-provider 0600 files, never inside providers.json
    // (which holds only metadata), and never inside the ledger.
    for (const pr of p.providers ?? []) {
      const kf = join(keyDir, pr.id + '.key');
      if (pr.api_key) { writeFileSync(kf, String(pr.api_key), { mode: 0o600 }); delete pr.api_key; }
      pr.api_key_file = kf;
    }
    writeFileSync(providersPath, JSON.stringify(p, null, 2), { mode: 0o600 });
  }
  function redactProviders(p) {
    return {
      active: p.active ?? null,
      providers: (p.providers ?? []).map(({ api_key, ...rest }) => ({ ...rest, api_key_set: !!api_key })),
    };
  }
  function casPathFor(h) { return join(projectRoot, 'blobs', h.slice(0, 2), h.slice(2, 4), h); }
  function casPutText(text) {
    const buf = Buffer.from(text, 'utf8');
    const h = sha256(buf);
    const p = casPathFor(h);
    if (!existsSync(p)) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, buf); }
    return { hash: h, ref: 'drop://sha256:' + h, bytes: buf.length };
  }
  function casGetText(h) {
    const p = casPathFor(h);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  }
  function bodyTextOf(ref) {
    const m = String(ref ?? '').match(/sha256:([0-9a-f]{64})/);
    return m ? (casGetText(m[1]) ?? '') : '';
  }
  // ---- operations: long CLI ops as background jobs (spawn + log tail) ------
  // The webapp is the canonical UI, so every CLI capability is reachable
  // here: suite, snapshot, replay, probe, vm discover/golden/bringup.
  const HS = dirname(projectRoot);
  const jobs = new Map();
  function startJob(label, cmdArgs) {
    const id = 'job_' + uuid().slice(0, 8);
    const job = { id, label, cmd: cmdArgs.join(' '), status: 'running', started: Date.now(), exit: null, log: '' };
    jobs.set(id, job);
    const child = spawn(process.execPath, [join(HS, 'harness', 'cli', 'graphene.js'), ...cmdArgs, '--project', projectRoot], { cwd: HS });
    const push = (c) => { job.log += c; if (job.log.length > 120_000) job.log = job.log.slice(-100_000); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('exit', (code) => { job.status = code === 0 ? 'done' : 'failed'; job.exit = code; });
    return job;
  }
  const GOLDEN_CLASSES = ['alpine-musl', 'glibc-cloud'];

  // ---- agent mode: task loops launched from the web ----------------------
  // The canonical UI can start real task loops: TaskLoop.admit -> runTaskLoop
  // (generateStep against the model stack -> grants-gated broker -> non-worker
  // acceptance) with budgets, receipts, and the ledger as the only truth.
  // step 6 knob: optional dedicated worker binding for task loops
  const workerBinding = (() => {
    try { return yaml.load(readFileSync(join(HS, 'config.yaml'), 'utf8')).models?.worker_binding ?? null; }
    catch { return null; }
  })();

  const modelStack = (() => {
    try {
      const cfg = yaml.load(readFileSync(join(HS, 'config.yaml'), 'utf8'));
      const reg = new ModelRegistry(cfg.models);
      const profiles = loadProfiles(join(projectRoot, 'profiles'), reg);
      const router = new Router({ registry: reg, profiles, config: { escalation_after_failures: 2, parity_threshold: 0.95 } });
      return { reg, profiles, router };
    } catch {
      return null; // no config/profiles — task launch returns a receipted 503
    }
  })();

  function startFnJob(label, cmd, fn) {
    const id = 'job_' + uuid().slice(0, 8);
    const job = { id, label, cmd, status: 'running', started: Date.now(), exit: null, log: '' };
    jobs.set(id, job);
    const push = (c) => { job.log += c; if (job.log.length > 120_000) job.log = job.log.slice(-100_000); };
    Promise.resolve().then(() => fn(push))
      .then((res) => { job.exit = 0; job.status = 'done'; push('\nRESULT ' + JSON.stringify(res) + '\n'); })
      .catch((e) => { job.exit = 1; job.status = 'failed'; push('\nERROR ' + String(e?.message ?? e) + '\n'); });
    return job;
  }

  // ---- SSE live tail: one ledger poller broadcasts deltas to all streams ----
  const sseClients = new Set();
  let sseLastSeq = 0;
  let sseTimer = null;
  function sseBroadcast(payload) {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(line); } catch { /* client gone */ }
    }
  }
  function sseStart() {
    if (sseTimer) return;
    sseLastSeq = readEventsReadOnly(eventsPath).events.length;
    sseTimer = setInterval(() => {
      if (!sseClients.size) { clearInterval(sseTimer); sseTimer = null; return; }
      try {
        const { events } = readEventsReadOnly(eventsPath);
        const fresh = events.slice(sseLastSeq);
        sseLastSeq = events.length;
        if (fresh.length) {
          sseBroadcast({ events: fresh.map((e) => ({ seq: e.seq, kind: e.kind, node_id: e.node_id ?? null })), event_count: events.length });
        } else {
          sseBroadcast({ events: [], event_count: events.length });
        }
      } catch { /* log busy: skip tick */ }
    }, 1500);
  }

  // broker backend for a task tier: host-proc spawns directly; container runs
  // through the engine-selectable backend with the workspace mounted; VM tiers
  // need a brought-up guest and are refused here with a receipted error.
  function taskBackendFor(d, spec, ws) {
    const cls = spec.backend?.class ?? 'host-proc';
    if (cls === 'host-proc') return new HostProcBackend({ workspaceRoot: ws });
    if (cls === 'container') {
      const cbCfg = cfgBackends()?.container ?? {};
      const cb = new ContainerBackend({
        engine: cbCfg.engine ?? 'auto',
        enginePrefer: cbCfg.engine_prefer ?? ['podman', 'docker'],
        rootless: cbCfg.rootless ?? true,
        networkTest: cbCfg.network_test ?? 'off',
        networkBuild: cbCfg.network_build ?? 'allowlist',
        warmPool: cbCfg.warm_pool_per_image ?? 2,
        // cgroup v2 hosts reject podman-3.x --cpus/--memory (v1 controllers);
        // config may re-enable caps explicitly (resource_caps) when safe
        resourceCaps: cbCfg.resource_caps ?? { memory: null, cpus: null },
        cas: d.cas,
      });
      return {
        run: ({ cmd, args = [], cwd = '.', timeout_ms = 30_000 }) => {
          const res = cb.run({
            image: spec.backend?.image_ref ?? 'python:3.12-slim',
            workspace: ws,
            command: [String(cmd), ...(Array.isArray(args) ? args.map(String) : [])],
            timeoutMs: timeout_ms,
            cwdInContainer: cwd && cwd !== '.' ? join('/work', cwd) : '/work',
          });
          return {
            code: res.code ?? (res.exit === 'ok' ? 0 : res.exit === 'timeout' ? 124 : 1),
            stdout: res.summary_inline?.stdout ?? '',
            stderr: res.summary_inline?.stderr ?? '',
            wall_ms: res.wall_ms ?? null,
          };
        },
      };
    }
    throw new Error(`tier ${cls} needs a brought-up guest — use Ops → vm bring-up first`);
  }
  function cfgBackends() {
    try { return yaml.load(readFileSync(join(HS, 'config.yaml'), 'utf8')).backends ?? {}; }
    catch { return {}; }
  }

  // Launch one task run as a background job. A run that decomposes spawns its
  // children through this same path (depth-capped by the parent budget's
  // spawn_depth, fanout-capped); children inherit the session channel so all
  // reports land in one chat. The loop never spawns — the wrapper does.
  function launchTaskJob({ goal, accCmd, maxSteps = 10, session = null, budget = null, depth = 0, tier = 'host-proc', image = null }) {
    const id = 'task_' + uuid().slice(0, 8);
    const ws = join(projectRoot, 'workspaces', id);
    mkdirSync(ws, { recursive: true });
    const d0 = openGraph();
    let intentHash;
    try { intentHash = d0.cas.put(Buffer.from(goal, 'utf8')).hash; } finally { d0.close(); }
    const spec = {
      id, parent: 'root_1', goal,
      raw_intent_ref: 'drop://sha256:' + intentHash,
      constraints: [], assumptions: [], open_questions: [],
      acceptance: [{ id: 'ac_1', kind: 'test', runner_ref: accCmd, expected: 'exit 0', threshold: null }],
      budget: {
        tokens: Number(budget?.tokens ?? 400_000), tool_calls: Number(budget?.tool_calls ?? 60),
        wall_ms: Number(budget?.wall_ms ?? 3_600_000), spawn_depth: 2, fanout: 4,
        ...(budget ?? {}),
      },
      session, // user-facing context: reports post here; chat replies steer
      required_assets: [], allowed_tools: ['fs.read', 'fs.list', 'fs.write', 'fs.apply_diff', 'run.tests'],
      backend: {
        class: tier === 'container' ? 'container' : 'host-proc',
        target_os: 'linux',
        image_ref: tier === 'container' ? String(image || 'python:3.12-slim') : null,
        escalation_reason: null, gpu_required: false, exclusive_host: false,
      },
      model_requirements: { capabilities_ref: 'profile://local-small', context_tokens_min: 32000 },
      deliverables: [], escalation_policy: 'blocked_on_failure', view_spec_ref: 'viewspec://default',
    };
    const job = startFnJob('agent task ' + id, 'runTaskLoop ' + id, async (push) => {
      const d = openGraph();
      try {
        if (!d.state.nodes.root_1) d.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running', spec: null } });
        const budgetLedger = new BudgetLedger(d, spec.budget);
        const gb = new GrantBroker();
        gb.grant(id, spec.allowed_tools);
        const broker = new ToolBroker(d, { workspaceRoot: ws, grants: gb, hostProc: taskBackendFor(d, spec, ws) });
        const loop = new TaskLoop(d, { budget: budgetLedger, grants: gb, id, spec });
        loop.admit();
        push('admitted ' + id + '  workspace=' + ws + '\n');
        const result = await runTaskLoop({
          daemon: d, loop, broker, spec, budget: budgetLedger, maxSteps, depth,
          generate: (a) => generateStep({ ...a, router: modelStack.router, registry: modelStack.reg, profiles: modelStack.profiles, requirements: {}, maxTokens: 256, repairRetries: 2, forceBinding: workerBinding }),
        });
        push('steps: ' + result.steps.map((s) => (s.kind === 'tool' ? `tool:${s.name}:${s.ok}` : s.kind)).join(', ') + '\n');
        push('receipts: ' + JSON.stringify(result.receipts.map((r) => ({ ac: r.acceptance_id, result: r.result, by: r.executed_by_node }))) + '\n');
        if (!result.done && result.reason === 'decomposed' && Array.isArray(result.children) && result.children.length) {
          const cap = Number(spec.budget.spawn_depth ?? 2);
          const fanout = Number(spec.budget.fanout ?? 4);
          if (depth + 1 <= cap) {
            for (const k of result.children.slice(0, fanout)) {
              const child = launchTaskJob({
                goal: k.goal, accCmd: k.acceptance_cmd || accCmd, maxSteps,
                session: spec.session, budget: spec.budget, depth: depth + 1,
                tier: spec.backend?.class ?? 'host-proc', image: spec.backend?.image_ref ?? null,
              });
              push('child task ' + child.id + ' spawned (depth ' + (depth + 1) + '): ' + k.goal.slice(0, 80) + '\n');
            }
          } else {
            push('decompose cap reached (depth ' + depth + ', cap ' + cap + ') — children not spawned\n');
          }
        }
        return { task: id, done: result.done, reason: result.reason ?? null, status: loop.status, steps: result.steps.length, children: result.children?.length ?? 0, spent: budgetLedger.spent(id) };
      } finally { d.close(); }
    });
    return { id, job };
  }

  function clientForActive() {
    const provs = loadProviders();
    const active = (provs.providers ?? []).find((p) => p.id === provs.active);
    if (active) {
      return new ModelClient({
        base_url: active.base_url, model: active.model,
        api_key_file: active.api_key_file ?? null,
        timeoutMs: Number(active.timeout_ms ?? 300_000),
        extraBody: active.extra_body ?? null,
      });
    }
    // fallback: the config's default binding
    const cfgPath = join(projectRoot, 'config.yaml');
    if (!existsSync(cfgPath)) return null;
    let cfg;
    try { cfg = yaml.load(readFileSync(cfgPath, 'utf8')); } catch { return null; }
    const models = cfg?.models ?? {};
    const bid = models.default_binding;
    const b = (models.bindings ?? []).find((x) => x.id === bid) ?? (models.bindings ?? [])[0];
    if (!b?.endpoint?.base_url) return null;
    return new ModelClient({
      base_url: b.endpoint.base_url, model: b.endpoint.model,
      api_key_env: b.api_key_env ?? null, api_key_file: b.api_key_file ?? null,
      timeoutMs: Number(b.timeout_ms ?? 300_000), extraBody: b.extra_body ?? null,
    });
  }

  const routes = {
    'GET /api/health': (req, res) => {
      const st = statSync(eventsPath);
      json(res, 200, {
        ok: true,
        project: projectRoot,
        events_bytes: st.size,
        event_count: readEventsReadOnly(eventsPath).events.length,
        mirror_seq: existsSync(mirrorPath) ? getMirror().mirroredSeq() : 0,
        time: new Date().toISOString(),
      });
    },

    'GET /api/events': (req, res, url) => {
      const limit = Number(url.searchParams.get('limit') ?? 200);
      const from = Number(url.searchParams.get('from') ?? 0);
      const r = readEvents(0);
      const filtered = r.events.filter((e) => e.seq >= from);
      json(res, 200, {
        total: r.total,
        torn: r.torn,
        missing: r.missing,
        events: filtered.slice(-Math.max(1, limit)),
      });
    },

    'GET /api/graph': (req, res) => {
      const m = getMirror();
      const rows = m._retry(() => m.db.prepare(
        'SELECT id, kind, project, parent, status, binding_ref, backend_ref, snapshot_seq FROM nodes ORDER BY snapshot_seq'
      ).all());
      const edges = m._retry(() => m.db.prepare(
        'SELECT src, dst, kind, event_seq FROM edges ORDER BY event_seq'
      ).all());
      const counts = {};
      for (const r of rows) counts[r.kind] = (counts[r.kind] || 0) + 1;
      json(res, 200, { nodes: rows, edges, counts, mirror_seq: m.mirroredSeq() });
    },

    'GET /api/artifacts': (req, res) => {
      const m = getMirror();
      json(res, 200, {
        artifacts: m._retry(() => m.db.prepare(
          'SELECT hash, producer, task, schema, bytes, event_seq FROM artifacts ORDER BY event_seq'
        ).all()),
      });
    },

    'GET /api/messages': (req, res, url) => {
      const q = url.searchParams.get('q');
      const m = getMirror();
      if (q) return json(res, 200, { query: q, hits: m.ftsSearch(q) });
      json(res, 200, {
        messages: m._retry(() => m.db.prepare(
          'SELECT id, node, step, role, body_ref, tokens, compacted FROM messages ORDER BY rowid'
        ).all()),
      });
    },

    'GET /api/leases': (req, res) => {
      const m = getMirror();
      json(res, 200, {
        leases: m._retry(() => m.db.prepare(
          'SELECT id, resource, holder, ttl_ms, granted_seq, released_seq FROM leases ORDER BY granted_seq'
        ).all()),
      });
    },

    'GET /api/contracts': (req, res) => {
      json(res, 200, { contracts: contractNames() });
    },

    'GET /api/inventory': (req, res) => {
      const { events } = readEventsReadOnly(eventsPath);
      const inv = events.filter((e) => e.kind === 'inventory.recorded');
      if (!inv.length) return json(res, 404, { error: 'no inventory.recorded events yet' });
      const last = inv[inv.length - 1];
      const ref = last.refs[0] ?? '';
      const m = ref.match(/sha256:([0-9a-f]{64})/);
      if (!m) return json(res, 404, { error: 'inventory event has no resolvable ref' });
      const blobPath = join(projectRoot, 'blobs', m[1].slice(0, 2), m[1].slice(2, 4), m[1]);
      if (!existsSync(blobPath)) return json(res, 404, { error: 'CAS blob missing for ' + m[1] });
      try {
        json(res, 200, JSON.parse(readFileSync(blobPath, 'utf8')));
      } catch (e) {
        json(res, 500, { error: 'bad inventory blob: ' + e.message });
      }
    },

    'GET /api/tests': (req, res) => {
      // Latest recorded test run (written by `graphene test`).
      const runsDir = join(projectRoot, 'runs');
      if (!existsSync(runsDir)) return json(res, 404, { error: 'no runs yet' });
      const runs = readdirSync(runsDir).sort();
      for (let i = runs.length - 1; i >= 0; i--) {
        const p = join(runsDir, runs[i], 'tests.json');
        if (existsSync(p)) {
          try { return json(res, 200, JSON.parse(readFileSync(p, 'utf8'))); }
          catch { /* try older */ }
        }
      }
      json(res, 404, { error: 'no tests.json in any run' });
    },

    'GET /api/config': (req, res) => {
      const p = join(projectRoot, 'config.yaml');
      if (!existsSync(p)) return json(res, 404, { error: 'no config.yaml in project root' });
      json(res, 200, { config: readFileSync(p, 'utf8') });
    },

    // ---- webchat lanes (writes via short-lived daemon opens) ----------------
    'GET /api/web/projects': (req, res) => {
      const { events } = readEvents(0);
      const reg = new Map(); const deleted = new Set(); const sessions = new Map();
      for (const e of events) {
        if (e.kind === 'project.created') {
          const id = e.payload?.project; if (!id) continue;
          reg.set(id, { id, name: e.payload?.name ?? id, created_seq: e.seq });
          deleted.delete(id);
        } else if (e.kind === 'project.deleted') {
          const id = e.payload?.project; if (id) { deleted.add(id); reg.delete(id); }
        } else if (e.kind === 'node.created' && e.payload?.kind === 'Root' && e.payload?.project) {
          const pid = e.payload.project;
          if (!sessions.has(pid)) sessions.set(pid, []);
          sessions.get(pid).push({ id: e.node_id ?? e.payload.node_id, title: e.payload.title ?? 'session', created_seq: e.seq });
        }
      }
      const projects = [...reg.values()]
        .filter((p) => !deleted.has(p.id))
        .map((p) => ({ ...p, sessions: (sessions.get(p.id) ?? []).length, session_list: sessions.get(p.id) ?? [] }));
      json(res, 200, { projects });
    },

    'POST /api/web/projects': async (req, res) => {
      const body = await readBody(req);
      const name = String(body.name ?? '').trim().slice(0, 120);
      if (!name) return json(res, 400, { error: 'name required' });
      const id = 'proj_' + uuid().slice(0, 8);
      const d = openGraph();
      try { d.emit('project.created', { node_id: null, payload: { project: id, name, op: 'create' } }); }
      finally { d.close(); }
      json(res, 200, { id, name });
    },

    'PATCH /api/web/projects/:id': async (req, res, url, params) => {
      const body = await readBody(req);
      const name = String(body.name ?? '').trim().slice(0, 120);
      if (!name) return json(res, 400, { error: 'name required' });
      const d = openGraph();
      try { d.emit('project.created', { node_id: null, payload: { project: params.id, name, op: 'rename' } }); }
      finally { d.close(); }
      json(res, 200, { id: params.id, name });
    },

    'DELETE /api/web/projects/:id': async (req, res, url, params) => {
      const d = openGraph();
      try { d.emit('project.deleted', { node_id: null, payload: { project: params.id } }); }
      finally { d.close(); }
      json(res, 200, { deleted: params.id });
    },

    'GET /api/web/sessions': (req, res, url) => {
      const project = url.searchParams.get('project');
      const { events } = readEvents(0);
      const out = []; const ended = new Set();
      for (const e of events) {
        if (e.kind === 'node.status' && e.node_id && e.payload?.status === 'ended') ended.add(e.node_id);
        if (e.kind !== 'node.created' || e.payload?.kind !== 'Root') continue;
        if (project && e.payload?.project !== project) continue;
        out.push({ id: e.node_id ?? e.payload.node_id, project: e.payload.project, title: e.payload.title ?? 'session', created_seq: e.seq, ts: e.ts_wall });
      }
      json(res, 200, { sessions: out.filter((s) => !ended.has(s.id)) });
    },

    'POST /api/web/projects/:id/sessions': async (req, res, url, params) => {
      const body = await readBody(req);
      const title = String(body.title ?? 'new session').trim().slice(0, 120) || 'new session';
      const sid = 'root_' + uuid().slice(0, 8);
      const d = openGraph();
      try { d.emit('node.created', { node_id: sid, payload: { kind: 'Root', project: params.id, status: 'active', title } }); }
      finally { d.close(); }
      json(res, 200, { id: sid, title });
    },

    'DELETE /api/web/sessions/:id': async (req, res, url, params) => {
      const d = openGraph();
      try { d.emit('node.status', { node_id: params.id, payload: { status: 'ended' } }); }
      finally { d.close(); }
      json(res, 200, { ended: params.id });
    },

    'GET /api/web/messages': (req, res, url) => {
      const session = url.searchParams.get('session');
      if (!session) return json(res, 400, { error: 'session required' });
      const { events } = readEvents(0);
      const msgs = [];
      for (const e of events) {
        if (e.kind !== 'message.appended') continue;
        if ((e.payload?.node ?? e.node_id) !== session) continue;
        msgs.push({
          id: e.payload?.id, role: e.payload?.role, seq: e.seq, ts: e.ts_wall,
          content: bodyTextOf(e.payload?.body_ref), tokens: e.payload?.tokens ?? 0,
          error: !!e.payload?.error,
        });
      }
      json(res, 200, { messages: msgs });
    },

    'POST /api/web/chat': async (req, res) => {
      const body = await readBody(req);
      const session = String(body.session ?? '');
      const content = String(body.content ?? '').slice(0, 32_000);
      if (!session || !content.trim()) return json(res, 400, { error: 'session and content required' });
      const { events } = readEvents(0);
      const history = [];
      for (const e of events) {
        if (e.kind !== 'message.appended') continue;
        if ((e.payload?.node ?? e.node_id) !== session) continue;
        const text = bodyTextOf(e.payload?.body_ref);
        if (text) history.push({ role: e.payload?.role === 'assistant' ? 'assistant' : 'user', content: text });
      }
      history.push({ role: 'user', content });
      const client = clientForActive();
      if (!client) return json(res, 503, { error: 'no API provider configured and no default binding found in config.yaml' });

      const d = openGraph();
      let userMsg, assistantMsg, reply = '', errText = null;
      try {
        const uDrop = casPutText(content);
        userMsg = d.emit('message.appended', {
          node_id: session,
          payload: { id: 'msg_' + uuid().slice(0, 12), node: session, role: 'user', body_ref: uDrop.ref, tokens: Math.ceil(content.length / 4), ts: Date.now() },
        });
        // steering from the user-facing context: when a run is linked to this
        // session and still live, the owner's next message steers it
        try {
          const all = readEventsReadOnly(eventsPath).events;
          const live = all.filter((e) => e.kind === 'spec.issued' && e.payload?.spec?.session === session).pop();
          if (live) {
            const tid = live.node_id;
            const st = all.filter((e) => e.node_id === tid && e.kind === 'node.status').pop();
            if (st && ['running', 'admitted', 'waiting_tool', 'verifying'].includes(st.payload?.status)) {
              d.emit('steering.injected', { node_id: tid, payload: { task_id: tid, text: content, ts: Date.now() } });
            }
          }
        } catch { /* steering is best-effort; the chat turn still posts */ }
        try {
          const r = await client.chat({ messages: history, max_tokens: 2048, temperature: 0.7 });
          reply = r?.content ?? r?.json?.choices?.[0]?.message?.content ?? (typeof r === 'string' ? r : '');
          if (!reply) errText = 'empty completion: ' + JSON.stringify(r ?? {}).slice(0, 300);
        } catch (e) {
          errText = String(e?.message ?? e);
        }
        const finalText = errText ? `⚠ provider error — ${errText}` : reply;
        const aDrop = casPutText(finalText);
        assistantMsg = d.emit('message.appended', {
          node_id: session,
          payload: { id: 'msg_' + uuid().slice(0, 12), node: session, role: 'assistant', body_ref: aDrop.ref, tokens: Math.ceil(finalText.length / 4), ts: Date.now(), error: !!errText },
        });
      } finally { d.close(); }
      json(res, 200, {
        user: { id: userMsg.payload?.id, seq: userMsg.seq },
        assistant: { id: assistantMsg.payload?.id, seq: assistantMsg.seq, content: errText ? `⚠ provider error — ${errText}` : reply, error: !!errText },
      });
    },

    'GET /api/cas/:hash': (req, res, url, params) => {
      const h = String(params.hash).replace(/^sha256:/, '');
      if (!/^[0-9a-f]{64}$/.test(h)) return json(res, 400, { error: 'bad hash' });
      const text = casGetText(h);
      if (text === null) return json(res, 404, { error: 'no blob ' + h });
      json(res, 200, { hash: h, text });
    },

    'POST /api/cas': async (req, res) => {
      const body = await readBody(req);
      json(res, 200, casPutText(String(body.text ?? '')));
    },

    'GET /api/skills': (req, res) => {
      const { events } = readEvents(0);
      const reg = new Map();
      for (const e of events) {
        if (e.kind !== 'asset.registered') continue;
        const id = e.payload?.asset_id ?? e.payload?.manifest?.asset_id;
        if (!id) continue;
        reg.set(id, { id, seq: e.seq, ts: e.ts_wall, payload: e.payload });
      }
      json(res, 200, {
        skills: [...reg.values()].map(({ payload, ...rest }) => ({
          ...rest,
          manifest: payload?.manifest ?? payload ?? {},
          version_hash: payload?.manifest?.version_hash ?? payload?.version_hash ?? null,
        })),
      });
    },

    'GET /api/skills/:ref': (req, res, url, params) => {
      const { events } = readEvents(0);
      const ref = decodeURIComponent(params.ref);
      const ids = new Set([ref, 'skill://' + ref.replace(/^skill:\/\//, ''), 'soul://' + ref.replace(/^soul:\/\//, ''), 'agent://' + ref.replace(/^agent:\/\//, '')]);
      let latest = null;
      for (const e of events) {
        if (e.kind !== 'asset.registered') continue;
        const aid = e.payload?.asset_id ?? e.payload?.manifest?.asset_id;
        if (!aid || !ids.has(aid)) continue;
        latest = e;
      }
      if (!latest) return json(res, 404, { error: 'no skill ' + ref });
      const payload = latest.payload ?? {};
      const manifest = payload?.manifest ?? payload ?? {};
      // body: the register contract puts it at payload.body_ref (tiers.body.ref)
      let body = casGetText(String(payload.body_ref ?? '').replace(/^drop:\/\/sha256:/, '').replace(/^sha256:/, ''));
      if (body === null) {
        for (const r of latest.refs ?? []) {
          const m = String(r).match(/sha256:([0-9a-f]{64})/);
          if (m) { const t = casGetText(m[1]); if (t !== null) { body = t; break; } }
        }
      }
      const id = payload.asset_id ?? ref;
      json(res, 200, { id, manifest, body, seq: latest.seq });
    },

    'PUT /api/skills/:ref': async (req, res, url, params) => {
      const body = await readBody(req);
      const d = openGraph();
      try {
        const store = new AssetStore(d);
        const rec = store.register(body.manifest ?? {}, String(body.body ?? ''), { author: 'webapp', supersedes: body.supersedes ?? null });
        json(res, 200, { registered: params.ref, result: String(rec?.version_hash ?? 'ok') });
      } catch (e) {
        json(res, 400, { error: String(e?.message ?? e).slice(0, 400) });
      } finally { d.close(); }
    },

    'GET /api/providers': (req, res) => json(res, 200, redactProviders(loadProviders())),

    'POST /api/providers': async (req, res) => {
      const body = await readBody(req);
      const name = String(body.name ?? '').trim();
      const base_url = String(body.base_url ?? '').trim();
      const model = String(body.model ?? '').trim();
      if (!name || !base_url || !model) return json(res, 400, { error: 'name, base_url, model required' });
      const provs = loadProviders();
      const id = 'prov_' + uuid().slice(0, 8);
      provs.providers.push({
        id, name, base_url, model,
        timeout_ms: Number(body.timeout_ms ?? 300_000),
        extra_body: body.extra_body ?? null,
        api_key: String(body.api_key ?? ''),
      });
      saveProviders(provs);
      json(res, 200, redactProviders(provs));
    },

    'DELETE /api/providers/:id': async (req, res, url, params) => {
      const provs = loadProviders();
      provs.providers = provs.providers.filter((p) => p.id !== params.id);
      if (provs.active === params.id) provs.active = null;
      saveProviders(provs);
      json(res, 200, redactProviders(provs));
    },

    'POST /api/providers/activate': async (req, res) => {
      const body = await readBody(req);
      const provs = loadProviders();
      if (!(provs.providers ?? []).find((p) => p.id === body.id)) return json(res, 404, { error: 'no provider ' + body.id });
      provs.active = body.id;
      saveProviders(provs);
      json(res, 200, redactProviders(provs));
    },

    // ---- operations (canonical UI parity with the CLI) ----------------------
    'GET /api/jobs': (req, res) => json(res, 200, {
      jobs: [...jobs.values()].map(({ log, ...j }) => ({ ...j, log_tail: log.slice(-400) })),
    }),

    'GET /api/jobs/:id': (req, res, url, params) => {
      const j = jobs.get(params.id);
      if (!j) return json(res, 404, { error: 'no job ' + params.id });
      json(res, 200, j);
    },

    'POST /api/ops/suite': (req, res) => json(res, 200, startJob('gate suite', ['test'])),
    'POST /api/ops/snapshot': (req, res) => json(res, 200, startJob('graph snapshot', ['snapshot'])),
    'POST /api/ops/replay': (req, res) => json(res, 200, startJob('mirror replay/rebuild', ['replay'])),

    'POST /api/ops/probe': async (req, res) => {
      const body = await readBody(req);
      const args = ['probe'];
      if (body.binding) args.push('--binding', String(body.binding));
      if (body.full) args.push('--full');
      json(res, 200, startJob('model probe' + (body.full ? ' (full)' : ''), args));
    },

    'POST /api/ops/vm/discover': (req, res) => json(res, 200, startJob('vm discovery', ['vm', 'discover'])),

    'POST /api/ops/vm/golden': async (req, res) => {
      const body = await readBody(req);
      if (!GOLDEN_CLASSES.includes(body.cls)) return json(res, 400, { error: 'cls must be ' + GOLDEN_CLASSES.join('|') });
      json(res, 200, startJob('vm golden ' + body.cls, ['vm', 'golden', body.cls]));
    },

    'POST /api/ops/vm/bringup': async (req, res) => {
      const body = await readBody(req);
      if (!GOLDEN_CLASSES.includes(body.cls)) return json(res, 400, { error: 'cls must be ' + GOLDEN_CLASSES.join('|') });
      const args = ['vm', 'bringup', body.cls];
      if (body.gpu && body.gpu !== 'none') args.push('--gpu', String(body.gpu));
      json(res, 200, startJob('vm bringup ' + body.cls + (body.gpu && body.gpu !== 'none' ? ' --gpu ' + body.gpu : ''), args));
    },

    'POST /api/tasks': async (req, res) => {
      if (!modelStack) return json(res, 503, { error: 'model stack unavailable (config.yaml / profiles)' });
      const body = await readBody(req);
      const goal = String(body.goal ?? '').trim();
      const accCmd = String(body.acceptance_cmd ?? '').trim();
      if (!goal) return json(res, 400, { error: 'goal is required' });
      if (!accCmd) return json(res, 400, { error: 'acceptance_cmd is required — done is only as real as its verifier (a non-worker runner command)' });
      const tier = body.tier === 'container' ? 'container' : 'host-proc';
      if (body.tier && !['host-proc', 'container'].includes(body.tier)) {
        return json(res, 400, { error: `tier ${body.tier} needs a brought-up guest — use Ops → vm bring-up first` });
      }
      const { id, job } = launchTaskJob({
        goal, accCmd,
        maxSteps: Math.min(24, Math.max(1, Number(body.max_steps ?? 10))),
        session: body.session ?? null,
        budget: body.budget ?? null,
        depth: 0, tier, image: body.image ?? null,
      });
      json(res, 200, { job: job.id, task: id, workspace: 'workspaces/' + id, spec_goal: goal });
    },

    'GET /api/tasks': (req, res) => {
      const m = getMirror();
      const rows = m._retry(() => m.db.prepare("SELECT id, kind, status, snapshot_seq FROM nodes WHERE kind = 'Task' ORDER BY snapshot_seq DESC").all());
      const { events } = readEvents(0);
      const goals = new Map();
      for (const e of events) if (e.kind === 'spec.issued') goals.set(e.node_id, e.payload?.spec?.goal ?? '');
      json(res, 200, { tasks: rows.map((r) => ({ ...r, goal: goals.get(r.id) ?? '' })) });
    },

    'GET /api/tasks/:id': (req, res, url, params) => {
      const id = decodeURIComponent(params.id);
      const { events } = readEvents(0);
      const specEv = events.filter((e) => e.node_id === id && e.kind === 'spec.issued').pop();
      const statusEv = events.filter((e) => e.node_id === id && e.kind === 'node.status').pop();
      const steps = events.filter((e) => e.node_id === id && (e.kind === 'step.executed' || e.kind === 'tool.denied')).map((e) => ({ seq: e.seq, kind: e.kind, payload: e.payload }));
      // acceptance receipts are emitted on the RUNNER node; match by task_id
      const receipts = events.filter((e) => e.kind === 'acceptance.run' && (e.payload?.task_id === id || e.node_id === id)).map((e) => ({ seq: e.seq, payload: e.payload }));
      // per-turn compiled context: the exact view sent to the model, as drops
      const viewEvents = events.filter((e) => e.node_id === id && e.kind === 'view.compiled');
      let views = [];
      if (viewEvents.length) {
        const d = openGraph();
        try {
          views = viewEvents.map((e) => {
            const m = /^drop:\/\/sha256:([0-9a-f]{64})$/.exec(e.payload?.view_ref ?? '');
            let view = null;
            if (m) { const b = d.cas.get(m[1]); view = b ? b.toString('utf8') : null; }
            return { step: e.payload?.step ?? null, view_hash: e.payload?.view_hash ?? null, view };
          });
        } finally { d.close(); }
      }
      const steering = events
        .filter((e) => e.kind === 'steering.injected' && e.payload?.task_id === id)
        .map((e) => ({ seq: e.seq, text: e.payload?.text ?? '' }));
      json(res, 200, {
        id,
        goal: specEv?.payload?.spec?.goal ?? '',
        status: statusEv?.payload?.status ?? 'unknown',
        steps, receipts, views, steering,
        session: specEv?.payload?.spec?.session ?? null,
        workspace: 'workspaces/' + id,
      });
    },

    // ---- skill self-authoring from a completed run (gated by Learning) ----
    // The run's own receipts are the evidence: spawnReview -> propose
    // (skill.create, citing acceptance receipts) -> root curation publishes.
    // Ungated publish is impossible: no receipts, no proposal; no evidence
    // ref, no publish.
    'POST /api/tasks/:id/author-skill': async (req, res, url, params) => {
      const id = decodeURIComponent(params.id);
      const body = await readBody(req).catch(() => ({}));
      const { events } = readEvents(0);
      const specEv = events.filter((e) => e.node_id === id && e.kind === 'spec.issued').pop();
      const statusEv = events.filter((e) => e.node_id === id && e.kind === 'node.status').pop();
      if (statusEv?.payload?.status !== 'done') return json(res, 409, { error: 'task is not done — skills are distilled from completed runs' });
      const spec = specEv?.payload?.spec ?? {};
      const receipts = events.filter((e) => e.kind === 'acceptance.run' && (e.payload?.task_id === id || e.node_id === id));
      const steps = events.filter((e) => e.node_id === id && e.kind === 'step.executed');
      const evidence = receipts.map((e) => e.payload?.output_ref).filter(Boolean);
      if (!evidence.length) return json(res, 409, { error: 'no acceptance receipts to cite — the learning gate refuses unverified lessons' });
      const rootId = events.filter((e) => e.node_id === id && e.kind === 'node.created').pop()?.payload?.parent ?? 'root_1';
      const slug = String(body.name || 'task-' + id.replace(/^task_/, '')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || ('task-' + id);
      const toolNames = [...new Set(steps.map((s) => s.payload?.name ?? s.payload?.kind).filter(Boolean))];
      const procedure = steps
        .filter((s) => (s.payload?.ok ?? true) !== false)
        .map((s, i) => `${i + 1}. ${s.payload?.name ?? s.payload?.kind}${s.payload?.args ? ' ' + JSON.stringify(s.payload.args).slice(0, 120) : ''} → ok`)
        .join('\n');
      const pitfalls = [
        ...steps.filter((s) => s.payload?.ok === false).map((s) => `- failed step: ${s.payload?.name ?? s.payload?.kind} — ${String(s.payload?.error ?? '').slice(0, 160)}`),
        ...receipts.filter((r) => r.payload?.result !== 'pass').map((r) => `- acceptance ${r.payload?.acceptance_id} ended ${r.payload?.result} (exit ${r.payload?.exit_code})`),
      ].join('\n') || '- none recorded';
      const bodyMd = [
        `# ${spec.goal || slug}`,
        '',
        `Distilled from completed run \`${id}\` (ledger-derived, deterministic).`,
        '',
        '## When to use',
        `- similar goal: ${spec.goal || slug}`,
        '',
        '## Procedure that passed',
        procedure || '(no tool steps recorded)',
        '',
        '## Commands',
        (spec.acceptance ?? []).map((a) => `- \`${a.runner_ref}\` → ${a.expected}`).join('\n') || '- (none)',
        '',
        '## Pitfalls seen',
        pitfalls,
        '',
        '## Tools used',
        toolNames.map((t) => `- ${t}`).join('\n') || '- (none)',
        '',
        '## Provenance',
        `- task: ${id}`,
        `- evidence: ${evidence.join(', ')}`,
        '- authored via webapp owner curation through the Learning gate',
        '',
      ].join('\n');
      const core = {
        asset_id: 'skill://' + slug, class: 'skill', scope: 'project',
        purpose: spec.goal || slug,
        triggers: String(spec.goal || slug).toLowerCase().split(/\W+/).filter((w) => w.length > 4).slice(0, 8),
        required_tools: toolNames,
      };
      const { Learning } = await import('../assets/learning.js');
      const d = openGraph();
      try {
        const learning = new Learning(d);
        const td = d.cas.put(Buffer.from(JSON.stringify({
          task: id, goal: spec.goal, steps: steps.length,
          receipts: receipts.map((r) => ({ id: r.payload?.acceptance_id, result: r.payload?.result, exit: r.payload?.exit_code })),
        }), 'utf8'));
        const transcriptRef = `drop://sha256:${td.hash}`;
        const review = learning.spawnReview({ rootNode: rootId, taskId: id, transcriptRef, acceptanceRefs: evidence });
        const prop = learning.propose({
          reviewNode: review.reviewId, kind: 'skill.create',
          payload: { core, body: bodyMd, origin: { author: 'webapp-curation', license: null, source_ref: null }, references: [] },
          evidenceRefs: evidence, transcriptRef,
        });
        const cur = learning.curate({ proposalId: prop.proposal_id, rootId, decision: 'publish', evidenceRef: evidence[0], reason: 'owner curation via webapp' });
        json(res, 200, {
          skill: cur?.asset?.asset_id ?? core.asset_id,
          version: cur?.asset?.version_hash ?? null,
          proposal: prop.proposal_id,
        });
      } finally { d.close(); }
    },

    // ---- steering: owner guidance injected mid-run ------------------------
    // Consumed by the task loop at the next step boundary and rendered into
    // the compiled view's "Steering from owner" section.
    'POST /api/tasks/:id/steer': async (req, res, url, params) => {
      const id = decodeURIComponent(params.id);
      const body = await readBody(req);
      const text = String(body.text ?? '').trim();
      if (!text) return json(res, 400, { error: 'steering text required' });
      const d = openGraph();
      try {
        const ev = d.emit('steering.injected', { node_id: id, payload: { task_id: id, text, ts: Date.now() } });
        json(res, 200, { injected: true, seq: ev.seq });
      } finally { d.close(); }
    },

    // multi-model side-by-side: one prompt, two providers, compared live.
    // A probe, not project history: nothing is ledgered (deviation logged);
    // ledger a comparison by sending it in chat instead.
    'POST /api/compare': async (req, res) => {
      const body = await readBody(req);
      const content = String(body.content ?? '').trim();
      if (!content) return json(res, 400, { error: 'content required' });
      const provs = loadProviders();
      const byId = (id) => (provs.providers ?? []).find((x) => x.id === id);
      const mk = (id) => {
        const p = byId(id);
        if (!p) return null;
        return new ModelClient({ base_url: p.base_url, model: p.model, api_key: p.api_key ?? '', timeoutMs: p.timeout_ms ?? 300_000, extraBody: p.extra_body ?? null });
      };
      const activeId = provs.active;
      const aId = body.a || activeId;
      const bId = body.b || (provs.providers ?? []).find((x) => x.id !== activeId)?.id || null;
      if (!aId || !bId || aId === bId) return json(res, 400, { error: 'need two distinct providers to compare' });
      const ca = mk(aId); const cb = mk(bId);
      if (!ca || !cb) return json(res, 400, { error: 'unknown provider' });
      const call = async (client, pid) => {
        const t0 = Date.now();
        try {
          const r = await client.chat({ messages: [{ role: 'user', content }], max_tokens: 1024, temperature: 0.7 });
          return { provider: pid, text: r?.content ?? '', ms: Date.now() - t0 };
        } catch (e) {
          return { provider: pid, text: '', error: String(e?.message ?? e).slice(0, 300), ms: Date.now() - t0 };
        }
      };
      const [a, b] = await Promise.all([call(ca, aId), call(cb, bId)]);
      json(res, 200, { prompt: content, a, b });
    },

    'GET /api/events/stream': (req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(`data: ${JSON.stringify({ hello: true, event_count: readEventsReadOnly(eventsPath).events.length })}\n\n`);
      sseClients.add(res);
      sseStart();
      req.on('close', () => sseClients.delete(res));
    },

    // ---- learning proposals: pending skill/memory proposals + curation ----
    'GET /api/proposals': (req, res) => {
      const { events } = readEvents(0);
      const out = [];
      for (const e of events) {
        if (e.kind !== 'proposal.created') continue;
        const p = e.payload ?? {};
        out.push({
          proposal_id: p.proposal_id, kind: p.kind, status: p.status, verified: p.verified,
          evidence_refs: p.evidence_refs ?? [], review_node: p.review_node,
          goal: (events.filter((x) => x.kind === 'spec.issued' && x.node_id === p.review_node?.replace(/^review_/, 'task_')).pop()?.payload?.spec?.goal ?? '').slice(0, 80),
          created_seq: e.seq,
        });
      }
      for (const e of events) {
        if (e.kind !== 'mutation.committed' || e.payload?.type !== 'proposal_curated') continue;
        const row = out.find((x) => x.proposal_id === e.payload.proposal_id);
        if (row) row.status = e.payload.decision === 'publish' ? 'published' : e.payload.decision === 'reject' ? 'rejected' : 'merged';
      }
      json(res, 200, { proposals: out.slice(-40).reverse() });
    },

    'POST /api/proposals/:id/curate': async (req, res, url, params) => {
      const body = await readBody(req);
      const decision = String(body.decision ?? '');
      if (!['publish', 'reject', 'merge'].includes(decision)) return json(res, 400, { error: 'decision must be publish|reject|merge' });
      const { events } = readEvents(0);
      const propEv = events.filter((e) => e.kind === 'proposal.created' && e.payload?.proposal_id === params.id).pop();
      if (!propEv) return json(res, 404, { error: 'no such proposal' });
      const reviewId = propEv.payload.review_node;
      const reviewEv = events.filter((e) => e.kind === 'node.created' && e.node_id === reviewId).pop();
      const rootId = reviewEv?.payload?.parent ?? 'root_1';
      const evidenceRef = body.evidence_ref || propEv.payload?.evidence_refs?.[0] || null;
      const { Learning } = await import('../assets/learning.js');
      const d = openGraph();
      try {
        const learning = new Learning(d);
        const out = learning.curate({ proposalId: params.id, rootId, decision, evidenceRef, reason: String(body.reason ?? 'webapp curation') });
        json(res, 200, { curated: true, decision, asset: out?.asset?.asset_id ?? null, version: out?.asset?.version_hash ?? null });
      } catch (e) {
        json(res, 400, { error: String(e?.message ?? e) });
      } finally { d.close(); }
    },

    // ---- context tree: session-scoped context/skill/soul view + run oversight
    'GET /api/context-tree': (req, res, url) => {
      const rootId = url.searchParams.get('root');
      const { events } = readEvents(0);
      const m = getMirror();
      const roots = [];
      for (const e of events) {
        if (e.kind === 'node.created' && e.payload?.kind === 'Root') {
          roots.push({ id: e.node_id ?? e.payload.node_id, title: e.payload.title ?? 'session', project: e.payload.project ?? null, seq: e.seq });
        }
      }
      if (!rootId) return json(res, 200, { roots });
      const edges = m._retry(() => m.db.prepare('SELECT src, dst, kind FROM edges').all());
      const kinds = Object.fromEntries(m._retry(() => m.db.prepare('SELECT id, kind FROM nodes').all()).map((r) => [r.id, r.kind]));
      // top-level children are Task nodes only — runners hang under their task
      const tasks = edges.filter((e) => e.kind === 'owns' && e.src === rootId && kinds[e.dst] === 'Task').map((e) => e.dst);
      const latestAsset = (ref) => {
        const bare = String(ref).split('@')[0];
        let latest = null;
        for (const e of events) {
          if (e.kind !== 'asset.registered') continue;
          const aid = e.payload?.asset_id ?? e.payload?.manifest?.asset_id;
          if (aid === bare) latest = e;
        }
        return latest;
      };
      const taskNodes = tasks.map((t) => {
        const spec = events.filter((e) => e.node_id === t && e.kind === 'spec.issued').pop()?.payload?.spec ?? {};
        const status = events.filter((e) => e.node_id === t && e.kind === 'node.status').pop()?.payload?.status ?? 'unknown';
        const steps = events.filter((e) => e.node_id === t && e.kind === 'step.executed')
          .map((e) => ({ seq: e.seq, name: e.payload?.name ?? e.payload?.variant ?? e.kind, ok: e.payload?.ok ?? null }));
        const receipts = events.filter((e) => e.kind === 'acceptance.run' && e.payload?.task_id === t)
          .map((e) => ({ seq: e.seq, result: e.payload?.result, by: e.payload?.executed_by_node }));
        const spend = events.filter((e) => e.kind === 'budget.spent' && e.node_id === t).pop()?.payload ?? null;
        // runners are root-owned by construction; the id maps 1:1 to the task
        const runners = edges.filter((e) => e.kind === 'owns' && e.src === rootId && e.dst === 'runner_' + t.slice('task_'.length)).map((e) => e.dst);
        const assets = (spec.required_assets ?? []).map((ref) => {
          const ev = latestAsset(ref);
          return {
            ref,
            version: ev?.payload?.version_hash ?? null,
            author: ev?.payload?.manifest?.origin?.author ?? null,
            purpose: ev?.payload?.manifest?.purpose ?? '',
          };
        });
        const tier = spec.backend?.class ?? 'host-proc';
        return {
          id: t, goal: spec.goal ?? '', status, steps, receipts, runners, assets, spend,
          acceptance: (spec.acceptance ?? []).map((a) => ({ id: a.id, runner_ref: a.runner_ref, expected: a.expected })),
          soul: { tier, hash: soulFor(tier).hash },
        };
      });
      json(res, 200, { root: roots.find((r) => r.id === rootId) ?? { id: rootId, title: rootId }, tasks: taskNodes });
    },

    'POST /api/query': async (req, res) => {
      const body = await readBody(req);
      const sql = String(body.sql ?? '').trim().replace(/;+\s*$/, '');
      if (!/^(select|with)\b/i.test(sql) || /;/.test(sql)) {
        return json(res, 400, { error: 'single SELECT/WITH statements only (read-only console)' });
      }
      try {
        const m = getMirror();
        const rows = m._retry(() => m.db.prepare(sql).all());
        json(res, 200, { rows });
      } catch (e) {
        json(res, 400, { error: String(e?.message ?? e).slice(0, 300) });
      }
    },

    'GET /api/souls': (req, res) => {
      const tiers = ['host-proc', 'container', 'vm-cpu', 'vm-gpu'].map((t) => {
        const s = soulFor(t);
        return { tier: t, hash: s.hash, text: s.text };
      });
      json(res, 200, { root: { text: ROOT_SOUL }, tiers });
    },

    'GET /api/skills/:ref/history': (req, res, url, params) => {
      const ref = decodeURIComponent(params.ref);
      const ids = new Set([ref, 'skill://' + ref.replace(/^skill:\/\//, ''), 'soul://' + ref.replace(/^soul:\/\//, ''), 'agent://' + ref.replace(/^agent:\/\//, '')]);
      const { events } = readEvents(0);
      const hist = [];
      for (const e of events) {
        if (e.kind !== 'asset.registered') continue;
        const aid = e.payload?.asset_id ?? e.payload?.manifest?.asset_id;
        if (!aid || !ids.has(aid)) continue;
        hist.push({
          seq: e.seq, ts: e.ts_wall,
          version_hash: e.payload?.version_hash ?? e.payload?.manifest?.version_hash,
          supersedes: e.payload?.manifest?.supersedes ?? null,
          author: e.payload?.manifest?.origin?.author ?? null,
          body_ref: e.payload?.body_ref ?? null,
          manifest: e.payload?.manifest ?? {},
        });
      }
      json(res, 200, { id: ref, history: hist });
    },

    'POST /api/skills/:ref/rollback': async (req, res, url, params) => {
      const body = await readBody(req);
      const vh = String(body.version_hash ?? '');
      const ref = decodeURIComponent(params.ref);
      const ids = new Set([ref, 'skill://' + ref.replace(/^skill:\/\//, ''), 'soul://' + ref.replace(/^soul:\/\//, ''), 'agent://' + ref.replace(/^agent:\/\//, '')]);
      const { events } = readEvents(0);
      let target = null; let current = null;
      for (const e of events) {
        if (e.kind !== 'asset.registered') continue;
        const aid = e.payload?.asset_id ?? e.payload?.manifest?.asset_id;
        if (!aid || !ids.has(aid)) continue;
        if (e.payload?.version_hash === vh) target = e;
        current = e.payload?.version_hash ?? current;
      }
      if (!target) return json(res, 404, { error: 'no registered version ' + short(vh, 12) });
      const m = target.payload?.manifest ?? {};
      const bodyText = bodyTextOf(target.payload?.body_ref);
      if (!bodyText) return json(res, 410, { error: 'that version body is not in CAS (gone)' });
      const core = {
        asset_id: m.asset_id, class: m.class, scope: m.scope ?? 'project',
        precedence: m.precedence ?? 100, purpose: m.purpose ?? '',
        triggers: m.triggers ?? [], required_tools: m.required_tools ?? [],
        conflicts_with: m.conflicts_with ?? [], depends_on: m.depends_on ?? [],
      };
      const d = openGraph();
      try {
        const store = new AssetStore(d);
        const rec = store.register(core, bodyText, { author: 'webapp-rollback', supersedes: current });
        json(res, 200, { rolled_back_to: vh, new_version: rec.version_hash });
      } catch (e) {
        json(res, 400, { error: String(e?.message ?? e).slice(0, 400) });
      } finally { d.close(); }
    },
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const key = `${req.method} ${url.pathname}`;
    const fail = (e) => json(res, 500, { error: String(e && e.message ? e.message : e) });

    if (routes[key]) {
      try { return await routes[key](req, res, url); } catch (e) { return fail(e); }
    }

    // parameterized routes ('/api/x/:id') + async handlers
    for (const [pattern, handler] of Object.entries(routes)) {
      if (!pattern.includes(':')) continue;
      const [m, ppath] = pattern.split(' ');
      if (m !== req.method) continue;
      const pp = ppath.split('/'); const up = url.pathname.split('/');
      if (pp.length !== up.length) continue;
      const params = {}; let match = true;
      for (let i = 0; i < pp.length; i++) {
        if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(up[i]);
        else if (pp[i] !== up[i]) { match = false; break; }
      }
      if (!match) continue;
      try { return await handler(req, res, url, params); } catch (e) { return fail(e); }
    }

    // Static files: dashboard shell + assets.
    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const full = join(publicDir, rel);
      if (full.startsWith(publicDir) && existsSync(full) && statSync(full).isFile()) {
        const buf = readFileSync(full);
        res.writeHead(200, {
          'content-type': MIME[extname(full)] ?? 'application/octet-stream',
          'content-length': buf.length,
          'cache-control': 'no-store',
        });
        return res.end(buf);
      }
    }

    json(res, 404, { error: 'not found', path: url.pathname });
  });

  server.listen(port, host, () => {
    // eslint-disable-next-line no-console
    console.log(`graphene web listening on http://${host}:${port} (project: ${projectRoot})`);
  });

  return server;
}