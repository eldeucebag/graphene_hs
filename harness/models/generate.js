// Generation wiring (plan §4.2, §7.1, §12.2): router → client → StepOutput.
//
// The node loop's model step, made concrete: route the task to the cheapest
// binding whose grounded profile qualifies, call the client, parse the reply
// against the StepOutput grammar, and run the §4.2 bounded repair loop — a
// malformed output becomes the next observation (parse error included), and
// exceeding the retry budget yields `schema_error`, never an infinite retry.
//
// With a daemon/budget attached, every step is ledgered: route.decided,
// step.executed (usage + latency + attempts), and budget.spent charged from
// the server-reported usage — measured spend, never estimated.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validate } from '../contracts/registry.js';

export class GenerateError extends Error {}

// The grammar prompt is deliberately tiny and stable: it is the prefix every
// step shares, so the server-side prefix cache hits across calls (§5.3).
export const STEP_SYSTEM_PROMPT = [
  'You are a worker node inside a graph harness.',
  'Respond with ONLY one JSON object — no prose, no markdown fences — matching:',
  '  {"variant":"tool_call","name":"<tool_name>","args":{...}}',
  '  {"variant":"decompose","subtasks":[{...},{...}]}',
  '  {"variant":"claim","claim":{"kind":"report|update|block","payload":{...}}}',
  'Use "claim" for reports, updates and blocks. Use "tool_call" only for tools you have been granted.',
].join('\n');

// Extract the first balanced JSON object from a model reply: tolerates code
// fences and surrounding prose, rejects unbalanced/invalid JSON.
export function extractJson(text) {
  if (text == null || String(text).trim() === '') throw new GenerateError('empty response');
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  if (start < 0) throw new GenerateError('no JSON object in response');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        const chunk = s.slice(start, i + 1);
        try { return JSON.parse(chunk); }
        catch (e) { throw new GenerateError(`invalid JSON object: ${e.message}`); }
      }
    }
  }
  throw new GenerateError('unbalanced JSON object');
}

// A view is either a plain string or {system?, goal, context?} — the compiled
// context parts, kept small on slow tiers (prefill costs minutes-of-cold-cache).
export function viewToMessages(view) {
  const msgs = [];
  if (typeof view === 'string') {
    if (!view.trim()) throw new GenerateError('empty view');
    msgs.push({ role: 'user', content: view });
    return msgs;
  }
  if (view?.system) msgs.push({ role: 'system', content: view.system });
  if (view?.goal) msgs.push({ role: 'user', content: view.goal });
  if (view?.context) msgs.push({ role: 'user', content: view.context });
  if (!msgs.length) throw new GenerateError('empty view');
  return msgs;
}

// One live model step. Returns:
//   {step_output, binding_id, decision, attempts, usage, latency_ms}  on success
//   {step_output: null, schema_error, binding_id, decision, attempts}  past repair budget
//   {step_output: null, blocked: 'no_qualifying_binding', decision}    router found nothing
export async function generateStep({
  router, registry, profiles, requirements = {}, nodeId, view,
  daemon = null, budget = null, maxTokens = 256, repairRetries = 2, extra = null,
  forceBinding = null,
}) {
  const decision = router.route({ requirements, taskId: nodeId });
  // owner knob: a forced worker binding overrides the router's choice
  if (forceBinding && registry.get(forceBinding)) decision.chosen = forceBinding;
  if (daemon) daemon.emit('route.decided', { node_id: nodeId, payload: decision });
  if (!decision.chosen) {
    return { step_output: null, blocked: 'no_qualifying_binding', decision };
  }

  const binding = registry.get(decision.chosen);
  if (!binding) throw new GenerateError(`router chose unknown binding ${decision.chosen}`);

  const messages = [{ role: 'system', content: STEP_SYSTEM_PROMPT }, ...viewToMessages(view)];
  if (budget && nodeId) {
    const note = budget.pressureNote(nodeId);
    if (note) messages[messages.length - 1].content += '\n' + note;
  }

  let attempts = 0;
  let lastError = null;
  for (;;) {
    const res = await binding.client.chat({ messages, max_tokens: maxTokens, temperature: 0, extra });
    attempts++;
    try {
      const so = extractJson(res.content);
      validate('step_output', so);
      const latency = res.latency_ms ?? 0;
      const usage = res.usage ?? {};
      if (daemon) {
        daemon.emit('step.executed', {
          node_id: nodeId,
          payload: {
            kind: 'model_step', variant: so.variant, name: so.name ?? null,
            binding_id: binding.id, attempts, latency_ms: latency,
            usage: { tokens_in: usage.prompt_tokens ?? null, tokens_out: usage.completion_tokens ?? null, total_tokens: usage.total_tokens ?? null },
          },
        });
      }
      if (budget) {
        budget.charge(nodeId, {
          tokens: usage.total_tokens ?? 0,
          tool_calls: 1,
          wall_ms: latency,
        });
      }
      return { step_output: so, binding_id: binding.id, decision, attempts, usage, latency_ms: latency };
    } catch (e) {
      lastError = e;
      if (attempts > repairRetries) break;
      // §4.2 bounded repair: the parse error becomes the next observation.
      messages.push({ role: 'assistant', content: String(res.content ?? '').slice(0, 2000) });
      messages.push({ role: 'user', content: `Your last response was not a valid StepOutput (${e.message}). Respond again with ONLY the JSON object.` });
    }
  }
  return {
    step_output: null,
    schema_error: lastError?.message ?? 'parse failure',
    binding_id: binding.id, decision, attempts,
  };
}

// Convenience: load persisted profiles (written by `graphene probe`) into the
// Map the router/grounding machinery expects. Missing files are simply absent;
// a corrupt profile file is treated as ungrounded (never silently trusted).
export function loadProfiles(profilesDir, registry) {
  const map = new Map();
  for (const b of registry.list()) {
    const p = join(profilesDir, `${b.id}.json`);
    if (!existsSync(p)) continue;
    try {
      const doc = JSON.parse(readFileSync(p, 'utf8'));
      if (doc?.profile) map.set(b.id, doc.profile);
    } catch { /* corrupt profile file => ungrounded */ }
  }
  return map;
}