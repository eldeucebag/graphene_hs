// ViewSpec (plan §5.1): slot table, reserves, fixed order, ranking weights.
// A ViewSpec is data — stored as a CAS drop and referenced viewspec://<hash>.
// Slot order is fixed; selectors are keyed by name (M2 implements the default
// table; custom selectors attach via the compiler's selector map).
import yaml from 'js-yaml';
import { stableStringify, sha256Text } from '../util.js';

export const DEFAULT_SLOTS = [
  { name: 'soul',        select: 'asset(class=soul, scope=project)',        pin: true },
  { name: 'agent',       select: 'asset(class=agent, attached=true)',       pin: true },
  { name: 'spec',        select: 'node.spec + node.acceptance',             pin: true },
  { name: 'skill_index', select: 'asset(class=skill).index',                pin: false },
  { name: 'skill_body',  select: 'asset(class=skill, body_attached=true)',  pin: false },
  { name: 'state',       select: 'graph.slice(node, depth=1)',              pin: false },
  { name: 'evidence',    select: 'artifacts+memory ranked(step, spec)',     pin: false },
  { name: 'inbox',       select: 'inbox.verified(unconsumed)',              pin: false },
  { name: 'recent',      select: 'messages(node, window=20)',               pin: false },
];

export const DEFAULT_RANKING = { relevance: 1.0, recency: 0.5, evidence_weight: 0.8 };

export function defaultViewSpec() {
  return {
    slots: DEFAULT_SLOTS.map((s) => ({ ...s })),
    reserves: { output: 4096, tools: 2048 },
    order: 'fixed',
    ranking: { ...DEFAULT_RANKING },
    windows: { recent: 20, state_depth: 1 },
  };
}

// Accept a plain object or YAML text; normalize + validate shape.
export function parseViewSpec(input) {
  let spec = input;
  if (typeof input === 'string') {
    spec = yaml.load(input);
  }
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.slots)) {
    throw new Error('ViewSpec must be an object with a slots array');
  }
  const seen = new Set();
  for (const s of spec.slots) {
    if (!s || typeof s.name !== 'string' || typeof s.select !== 'string') {
      throw new Error('ViewSpec slot requires name + select');
    }
    if (seen.has(s.name)) throw new Error(`duplicate slot: ${s.name}`);
    seen.add(s.name);
  }
  return {
    slots: spec.slots.map((s) => ({ name: s.name, select: s.select, pin: !!s.pin })),
    reserves: spec.reserves ?? { output: 4096, tools: 2048 },
    order: spec.order ?? 'fixed',
    ranking: spec.ranking ?? { ...DEFAULT_RANKING },
    windows: spec.windows ?? { recent: 20, state_depth: 1 },
  };
}

// Content hash of the spec — enters every manifest as view_spec_hash.
export function viewspecHash(spec) {
  return 'sha256:' + sha256Text(stableStringify(spec));
}