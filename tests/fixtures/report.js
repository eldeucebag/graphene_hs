// TaskReport fixture builder (satisfies contracts/schemas/task_report.json).
const H = (c) => 'sha256:' + c.repeat(64);

export function reportRefs(daemon) {
  const transcript = daemon.drop(Buffer.from('transcript: full step log\n'), { producer: 'task_1', schema: 'transcript' });
  const evidence = daemon.drop(Buffer.from('test output: PASS\n'), { producer: 'task_1', schema: 'test_output' });
  return {
    transcript_ref: `drop://sha256:${transcript.hash}`,
    evidence_ref: `drop://sha256:${evidence.hash}`,
  };
}

export function makeReport(taskId = 'task_1', overrides = {}) {
  return {
    id: 'rep_1',
    task_id: taskId,
    kind: 'report',
    result: 'fixed',
    evidence_refs: [],
    acceptance_results: [],
    deviations_from_spec: [],
    assumptions_made: [],
    unresolved_risks: [],
    budget_spent: { tokens: 0, tool_calls: 0, wall_ms: 0 },
    transcript_ref: 'drop://sha256:' + 'a'.repeat(64),
    ...overrides,
  };
}