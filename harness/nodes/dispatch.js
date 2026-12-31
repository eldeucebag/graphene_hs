// Model-driven task loop dispatch (§7.1, §7.2, §10.1, §11.2, §11.4) — the
// integration layer between the M1 state machine, the M6 generation wiring,
// and the tool broker.
//
// Each step: deterministic bounded view -> generateStep (router -> client ->
// StepOutput with bounded repair) -> dispatch (tool_call -> broker; claim ->
// non-worker acceptance via the loop's completion predicate) -> ledger.
// No-progress critique-retries once then blocks (§11.2); hard budget
// exhaustion blocks rather than loops (§11.2); side effects replay from
// committed keys (§11.4); acceptance failure feeds the failed receipt back as
// the next step's input, bounded (§10.1).
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { sha256, stableStringify, uuid } from '../util.js';
import { TaskLoop } from './loop.js';
import { soulSection } from '../souls/souls.js';
import { readEventsReadOnly } from '../graph/events.js';

export class DispatchError extends Error {}

// Tool signatures carried in the view — the model's contract surface (§4.2
// args are schema-light; the view states the shapes).
export const TOOL_HINTS = [
  'fs.read {path} -> file content',
  'fs.list {path?} -> directory entries',
  'fs.apply_diff {path, diff} -> apply a unified diff (single file; context lines must match exactly)',
  'fs.write {path, content} -> create or overwrite a file in the workspace (overwrites archive the prior body)',
  'run.tests {cmd: ["python3","test_x.py"]} -> run a command in the workspace; ok = exit 0',
].join('\n');

export function readDrop(daemon, ref) {
  const m = /^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/.exec(ref ?? '');
  if (!m) return null;
  const buf = daemon.cas.get(m[1]);
  if (!buf) return null;
  try { return JSON.parse(buf.toString('utf8')); } catch { return buf.toString('utf8'); }
}

// Deterministic bounded view: goal + constraints + acceptance + tool hints +
// owner steering + a windowed step log (tool results truncated, failed
// receipts as critique). Steering is the owner's voice mid-run: injected
// from the user-facing context (chat) or the task panel, consumed per step.
export function buildView(spec, steps, { window = 6, excerptCap = 400, steering = [] } = {}) {
  const acc = (spec.acceptance ?? [])
    .map((a) => `- ${a.id} [${a.kind}] run: ${a.runner_ref} — expect: ${a.expected}`)
    .join('\n');
  const recent = steps.slice(-window).map((s) => {
    if (s.kind === 'tool') {
      const body = s.ok === false && s.error ? `ERROR: ${s.error}` : (s.inline ?? '');
      return `tool ${s.name} -> ok=${s.ok} | ${String(body).slice(0, excerptCap)}${s.ref ? ` | full: ${s.ref}` : ''}`;
    }
    if (s.kind === 'schema_error') return `schema_error: ${s.error}`;
    if (s.kind === 'no_progress_critique') return 'CRITIQUE: your last tool calls were identical — vary your approach or claim a block';
    if (s.kind === 'acceptance_fail') return `acceptance ${s.acceptance_id} FAILED (exit ${s.exit_code}): ${String(s.output ?? '').slice(0, excerptCap)}`;
    if (s.kind === 'decompose') return `decompose rejected: ${s.note}`;
    return s.kind;
  }).join('\n');
  // The tier's SOUL leads the view: isolated tiers inherit nothing from the
  // root harness, so the directive is passed down explicitly (owner
  // direction, 2026-12-30). The section is self-identifying (tier + hash).
  const soul = soulSection(spec.backend?.class);
  return {
    goal: [
      ...(soul ? [soul, ''] : []),
      `Goal: ${spec.goal}`,
      spec.constraints?.length ? `Constraints:\n${spec.constraints.map((c) => `- ${c}`).join('\n')}` : '',
      'Acceptance (re-run by a non-worker; you cannot self-report done):',
      acc,
      `Tools:\n${TOOL_HINTS}`,
      steering?.length ? `Steering from owner (newest last — act on it now):\n${steering.map((s) => `- [seq ${s.seq}] ${String(s.text).replace(/\n+/g, ' ')}`).join('\n')}` : '',
      'Recent steps (bounded window):',
      recent || '(none yet)',
    ].filter(Boolean).join('\n'),
  };
}

// Acceptance runner: executes each acceptance's runner_ref command
// synchronously in the workspace (loop.runAcceptance is sync by contract).
// Substrate is recorded per §4.6; output goes to CAS as a drop.
function acceptanceRunner(daemon, broker) {
  return (ac) => {
    const cmd = String(ac.runner_ref ?? '').split(/\s+/).filter(Boolean);
    const base = {
      kind: 'deterministic',
      version: null,
      substrate: { class: 'host-proc', target_os: 'linux', exclusive: false },
      counters: {},
    };
    if (!cmd.length) return { ...base, pass: false, counters: { error: 'no runner_ref' } };
    const t0 = Date.now();
    const r = spawnSync(cmd[0], cmd.slice(1), {
      cwd: broker?.workspaceRoot, timeout: 60_000, encoding: 'utf8',
    });
    const outDoc = {
      acceptance_id: ac.id, exit_code: r.status ?? null, signal: r.signal ?? null,
      stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? ''),
    };
    const d = daemon.cas.put(Buffer.from(stableStringify(outDoc), 'utf8'));
    const ref = `drop://sha256:${d.hash}`;
    return {
      ...base,
      pass: r.status === 0,
      output_ref: ref,
      counters: { exit_code: r.status ?? -1, wall_ms: Date.now() - t0 },
    };
  };
}

function createRunnerNode(daemon, taskId) {
  const runnerId = 'runner_' + taskId.replace(/^task_/, '');
  if (!daemon.state.nodes[runnerId]) {
    const parent = daemon.state.nodes[taskId]?.parent ?? 'root_1';
    daemon.emit('node.created', { node_id: runnerId, payload: { kind: 'Runner', parent, status: 'running', spec: null } });
    daemon.emit('edge.created', { payload: { src: parent, dst: runnerId, kind: 'owns' } });
  }
  return daemon.state.nodes[runnerId];
}

function writeTranscript(daemon, nodeId, steps, receipts) {
  const doc = { node: nodeId, steps, receipts, ts_wall: Date.now() };
  const d = daemon.cas.put(Buffer.from(stableStringify(doc), 'utf8'));
  return `drop://sha256:${d.hash}`;
}

// Owner steering: steering.injected events for this task newer than the last
// consumed seq. Read from the ledger (the only source of truth) so steering
// injected from chat or the task panel reaches the next compiled view.
function readSteering(daemon, taskId, afterSeq) {
  try {
    const { events } = readEventsReadOnly(join(daemon.graphDir, 'events.jsonl'));
    return events
      .filter((e) => e.kind === 'steering.injected' && e.payload?.task_id === taskId && e.seq > afterSeq)
      .map((e) => ({ seq: e.seq, text: String(e.payload?.text ?? '') }));
  } catch {
    return [];
  }
}

// User-facing report: milestone summaries posted as assistant messages on the
// task's linked session, so the owner watches the run in chat and replies to
// steer. No link -> no reports (tasks stay ledger-only).
function reportToSession(daemon, spec, text) {
  if (!spec?.session) return;
  const d = daemon.cas.put(Buffer.from(text, 'utf8'));
  daemon.emit('message.appended', {
    node_id: spec.session,
    payload: {
      id: 'msg_' + uuid().slice(0, 12), node: spec.session, role: 'assistant',
      body_ref: `drop://sha256:${d.hash}`, tokens: Math.ceil(text.length / 4), ts: Date.now(),
    },
  });
}

export async function runTaskLoop({
  daemon, loop, generate, broker, spec,
  maxSteps = 12, viewWindow = 6, budget = null, runnerNode = null, depth = 0,
}) {
  if (!spec?.acceptance?.length) throw new DispatchError('spec requires acceptance — nothing can verify done');
  if (!['admitted', 'running'].includes(loop.status)) {
    throw new DispatchError(`loop must be admitted or running, got ${loop.status}`);
  }
  const runner = runnerNode ?? createRunnerNode(daemon, loop.id);
  const accRunner = acceptanceRunner(daemon, broker);
  const steps = [];
  const callHashes = [];
  let critiques = 0;

  if (loop.status === 'admitted') loop.setState('running');
  reportToSession(daemon, spec, `▶ run started: ${spec.goal}`);
  let lastSteer = 0;

  for (let step = 1; step <= maxSteps; step++) {
    if (budget?.exhausted?.(loop.id)) {
      loop.setState('blocked');
      reportToSession(daemon, spec, '⛔ blocked: budget exhausted');
      return { done: false, reason: 'budget_exhausted', steps, receipts: [], runner: runner.id };
    }

    const steer = readSteering(daemon, loop.id, lastSteer);
    if (steer.length) lastSteer = steer[steer.length - 1].seq;
    const view = buildView(spec, steps, { window: viewWindow, steering: steer });
    // persist the exact context sent to the model so runs can be audited
    // turn-by-turn (webapp renders think/body with chat highlighting)
    const vdrop = daemon.cas.put(Buffer.from(view.goal, 'utf8'));
    daemon.emit('view.compiled', {
      node_id: loop.id,
      payload: { step, view_hash: 'sha256:' + sha256(view.goal), view_ref: `drop://sha256:${vdrop.hash}` },
    });

    const r = await generate({ nodeId: loop.id, view, daemon, budget });

    if (r.blocked) {
      loop.setState('blocked');
      reportToSession(daemon, spec, `⛔ blocked: ${r.blocked}`);
      return { done: false, reason: r.blocked, decision: r.decision ?? null, steps, receipts: [], runner: runner.id };
    }
    if (r.schema_error) {
      steps.push({ kind: 'schema_error', error: r.schema_error });
      if (steps.filter((s) => s.kind === 'schema_error').length >= 3) {
        loop.setState('blocked');
        reportToSession(daemon, spec, '⛔ blocked: repeated schema errors in step output');
        return { done: false, reason: 'schema_error_budget', steps, receipts: [], runner: runner.id };
      }
      continue;
    }

    const so = r.step_output;
    steps.push({ kind: 'model_step', variant: so.variant, name: so.name ?? null, binding: r.binding_id ?? null, attempts: r.attempts ?? 1 });

    if (so.variant === 'claim') {
      const claim = so.claim ?? {};
      const kind = claim.kind ?? 'report';
      if (kind === 'block') {
        const transcriptRef = writeTranscript(daemon, loop.id, steps, []);
        daemon.emit('claim.sent', { node_id: loop.id, payload: { kind, payload: claim.payload ?? {}, step, transcript_ref: transcriptRef } });
        loop.setState('blocked');
        reportToSession(daemon, spec, `⛔ worker blocked itself: ${String(claim.payload?.reason ?? claim.payload?.note ?? '').slice(0, 200) || 'no reason given'}`);
        return { done: false, reason: 'worker_blocked', claim, steps, receipts: [], transcriptRef, runner: runner.id };
      }
      if (kind === 'update') {
        daemon.emit('claim.sent', { node_id: loop.id, payload: { kind, payload: claim.payload ?? {}, step } });
        continue; // updates don't complete; the loop keeps going
      }
      // report: completion predicate — acceptance re-run by the Runner,
      // never by the worker itself (§10.1).
      const receipts = loop.runAcceptance({ acceptance: spec.acceptance, runner: accRunner, executedBy: runner.id });
      const allPass = receipts.every((x) => x.result === 'pass');
      reportToSession(daemon, spec, `🔎 acceptance re-run by ${runner.id}: ${receipts.map((x) => `${x.acceptance_id}=${x.result}`).join(', ')}`);
      loop.setState('verifying');
      if (allPass) {
        loop.setState('done');
        reportToSession(daemon, spec, `✅ done: every acceptance criterion passed under independent re-run.`);
        const transcriptRef = writeTranscript(daemon, loop.id, steps, receipts);
        daemon.emit('claim.sent', {
          node_id: loop.id,
          payload: {
            kind: 'report', payload: claim.payload ?? {}, step, transcript_ref: transcriptRef,
            acceptance_results: receipts.map((x) => ({ id: x.acceptance_id, result: x.result, executed_by: x.executed_by_node })),
          },
        });
        return { done: true, reason: 'acceptance_passed', receipts, steps, transcriptRef, runner: runner.id };
      }
      // critique-retry, bounded (§10.1): failed receipts feed back as input.
      if (critiques >= 2 || step >= maxSteps) {
        loop.setState('blocked');
        reportToSession(daemon, spec, `⛔ blocked: acceptance still failing after bounded critique-retries`);
        return { done: false, reason: 'acceptance_failed', receipts, steps, runner: runner.id };
      }
      critiques++;
      for (const x of receipts.filter((x) => x.result !== 'pass')) {
        const out = x.output_ref ? readDrop(daemon, x.output_ref) : null;
        steps.push({
          kind: 'acceptance_fail', acceptance_id: x.acceptance_id,
          exit_code: x.counters?.exit_code ?? null,
          output: out ? `${String(out.stdout ?? '')}${String(out.stderr ?? '')}` : '',
        });
      }
      loop.setState('blocked');
      loop.setState('running'); // critique-retry feeds back as the next step
      continue;
    }

    if (so.variant === 'tool_call') {
      if (!so.name) { steps.push({ kind: 'tool_error', error: 'missing tool name' }); continue; }
      loop.setState('waiting_tool');
      const callHash = 'sha256:' + sha256(stableStringify({ name: so.name, args: so.args ?? {} }));
      callHashes.push(callHash);
      let result;
      try {
        result = await broker.execute(loop.id, { name: so.name, args: so.args ?? {}, stepId: `${loop.id}-s${step}`, callHash });
      } catch (e) {
        result = { ok: false, error: String(e?.message ?? e), inline: String(e?.message ?? e), ref: null };
      }
      steps.push({ kind: 'tool', name: so.name, ok: result.ok, inline: result.inline ?? null, ref: result.ref ?? null, error: result.error ?? null });
      if (TaskLoop.noProgress(callHashes, 3)) {
        if (critiques >= 2) {
          loop.setState('running');
          loop.setState('blocked');
          reportToSession(daemon, spec, '⛔ blocked: no progress — identical tool calls repeated');
          return { done: false, reason: 'no_progress', steps, receipts: [], runner: runner.id };
        }
        critiques++;
        steps.push({ kind: 'no_progress_critique' });
      }
      loop.setState('running');
      continue;
    }

    if (so.variant === 'decompose') {
      // plan → task tree: children are spawned by the caller (server job
      // wrapper) through the same launch path, depth-capped by the parent
      // budget's spawn_depth. The loop itself never spawns.
      const kids = (Array.isArray(so.payload?.tasks) ? so.payload.tasks : [])
        .filter((k) => k && typeof k.goal === 'string' && k.goal.trim())
        .slice(0, 6)
        .map((k) => ({ goal: String(k.goal).trim(), acceptance_cmd: k.acceptance_cmd ? String(k.acceptance_cmd) : null }));
      const cap = Number(budget?.spawnDepth ?? spec.budget?.spawn_depth ?? 2);
      if (!kids.length) {
        steps.push({ kind: 'decompose', note: 'decompose payload carried no usable tasks' });
        continue;
      }
      if (depth + 1 > cap) {
        steps.push({ kind: 'decompose', note: `spawn cap reached (depth ${depth}, cap ${cap}) — children folded back as observations` });
        continue;
      }
      daemon.emit('task.decomposed', {
        node_id: loop.id,
        payload: { parent: loop.id, depth, children: kids },
      });
      return { done: false, reason: 'decomposed', children: kids, steps, receipts: [], runner: runner.id };
    }
  }

  loop.setState('blocked');
  reportToSession(daemon, spec, `⛔ blocked: step budget exhausted (${maxSteps} steps)`);
  return { done: false, reason: 'step_budget_exhausted', steps, receipts: [], runner: runner.id };
}