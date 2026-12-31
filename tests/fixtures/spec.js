// Shared valid TaskSpec fixture (satisfies contracts/schemas/task_spec.json).
const H = (c) => 'sha256:' + c.repeat(64);

export function makeSpec(id = 'task_1', overrides = {}) {
  return {
    id,
    parent: 'root_1',
    goal: 'fix off-by-one in pagination helper',
    raw_intent_ref: 'drop://' + H('b'),
    constraints: [],
    assumptions: ['page index is 1-based'],
    open_questions: [],
    acceptance: [
      { id: 'ac_1', kind: 'test', runner_ref: 'drop://' + H('c'), expected: 'exit 0', threshold: null },
      { id: 'ac_2', kind: 'validator', runner_ref: 'drop://' + H('d'), expected: 'schema ok', threshold: null },
    ],
    budget: { tokens: 100000, tool_calls: 50, wall_ms: 600000, spawn_depth: 2, fanout: 4 },
    required_assets: ['skill://file-edit@' + H('e')],
    allowed_tools: ['fs.read', 'fs.apply_diff', 'run.tests'],
    backend: { class: 'container', target_os: 'linux', image_ref: null, escalation_reason: null, gpu_required: false, exclusive_host: false },
    model_requirements: { capabilities_ref: 'profile://local-small', context_tokens_min: 32000 },
    deliverables: ['patch'],
    escalation_policy: 'blocked_on_failure',
    view_spec_ref: 'viewspec://default',
    ...overrides,
  };
}