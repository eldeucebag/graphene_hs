// Integration gate (plan §10.3). Passing in isolation is not passing together.
// Root-side: merge workspace -> re-run task acceptance + project regression
// post-merge -> only then project-level `done`. Merges serialize (ordered,
// attributable). Default is human approval; low-risk classes on the
// auto-merge allowlist auto-merge on post-merge pass.
import { uuid } from '../util.js';

export class IntegrationError extends Error {}

const DEFAULT_AUTO_MERGE = ['tests', 'docs', 'lint'];

// Serialize merges so two integrations can't interleave. A simple in-process
// lock is sufficient because the daemon is single-writer; the ledger makes the
// ordering attributable regardless.
let mergeLock = null;
async function withMergeLock(fn) {
  while (mergeLock) await mergeLock;
  let release;
  mergeLock = new Promise((r) => { release = r; });
  try { return await fn(); } finally { mergeLock = null; release(); }
}

// integrate({
//   daemon, rootNode, taskId, workspace, taskClass,
//   acceptanceRunner,   // (acceptanceId) -> {pass, output_ref}
//   regressionRunner,   // () -> {pass, detail}
//   verifierNode,       // non-worker that re-runs acceptance post-merge
//   acceptanceIds,      // spec acceptance ids to re-verify post-merge
//   autoMergeClasses,   // allowlist (config integration.auto_merge_classes)
//   humanApproval,      // () -> bool, for non-allowlisted classes
// })
export async function integrate(opts) {
  const {
    daemon, rootNode, taskId, workspace, taskClass = 'code',
    acceptanceRunner, regressionRunner, verifierNode, acceptanceIds = [],
    autoMergeClasses = DEFAULT_AUTO_MERGE, humanApproval = null,
  } = opts;

  const root = daemon.state.nodes[rootNode];
  if (!root || root.kind !== 'Root') throw new IntegrationError('integration requires a Root node');
  if (verifierNode === taskId) throw new IntegrationError('post-merge acceptance must be re-run by a non-worker');

  return withMergeLock(async () => {
    // 1. Merge the workspace (ledgered, attributable).
    const mergeEvent = daemon.emit('mutation.committed', {
      node_id: rootNode,
      payload: { type: 'integration.merge', task_id: taskId, workspace, task_class: taskClass, seq_hint: daemon.state.seq },
    });

    // 2. Re-run task acceptance post-merge (non-worker).
    const acceptanceResults = [];
    let acceptancePass = true;
    for (const acId of acceptanceIds) {
      let out;
      try { out = (acceptanceRunner?.(acId)) || { pass: false }; }
      catch (e) { out = { pass: false, error: String(e.message) }; }
      acceptanceResults.push({ acceptance_id: acId, result: out.pass ? 'pass' : 'fail' });
      if (!out.pass) acceptancePass = false;
    }

    // 3. Project regression post-merge.
    let regression;
    try { regression = (regressionRunner?.()) || { pass: false }; }
    catch (e) { regression = { pass: false, error: String(e.message) }; }
    const regressionPass = Boolean(regression.pass);

    // 4. Gate: project-level done only if acceptance AND regression pass.
    const checksPass = acceptancePass && regressionPass;

    // 5. Approval: auto-merge allowlist on pass, else human approval.
    const allowlisted = autoMergeClasses.includes(taskClass);
    let approved = false;
    let approvalKind = null;
    if (checksPass && allowlisted) {
      approved = true;
      approvalKind = 'auto';
    } else if (checksPass && !allowlisted) {
      approved = Boolean(humanApproval?.());
      approvalKind = approved ? 'human' : 'pending';
    }

    const projectDone = checksPass && approved;
    const gateEvent = daemon.emit('mutation.committed', {
      node_id: rootNode,
      payload: {
        type: 'integration.gate', task_id: taskId, task_class: taskClass,
        acceptance_pass: acceptancePass, regression_pass: regressionPass,
        checks_pass: checksPass, approved, approval_kind: approvalKind,
        project_done: projectDone, merge_event: mergeEvent.event_id,
      },
    });

    // 6. Mark the task node done only if the project gate passed.
    if (projectDone) {
      daemon.emit('node.status', { node_id: taskId, payload: { status: 'done' } });
    }

    return {
      projectDone, acceptancePass, regressionPass, checksPass,
      approved, approvalKind, taskClass, allowlisted,
      acceptanceResults, regression,
      merge_event: mergeEvent.event_id, gate_event: gateEvent.event_id,
    };
  });
}