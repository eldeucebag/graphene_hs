// M5 capstone — a real dev task completes end-to-end with NO VM.
//
// Task: fix an off-by-one in a summation script. The flow exercises the full
// M5 machinery: workspace -> failing acceptance (critique-retry) -> fix ->
// containerized acceptance (rung 1, the default backend) -> non-worker
// post-merge re-run -> integration gate with project regression -> project
// done. No VM substrate is touched at any step.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ContainerBackend } from '../harness/backends/container.js';
import { CAS } from '../harness/graph/cas.js';
import { integrate } from '../harness/nodes/integration.js';
import { prepareWorkspace } from '../harness/backends/workspace.js';
import { LeaseManager } from '../harness/broker/leases.js';

const BUGGY_COUNT = '#!/bin/sh\nn=$1\necho $(( n*(n+1)/2 - 1 ))\n';   // off-by-one: returns 5 for n=3
const FIXED_COUNT = '#!/bin/sh\nn=$1\necho $(( n*(n+1)/2 ))\n';        // correct: returns 6 for n=3
const TEST_SH = '#!/bin/sh\nout=$(sh count.sh 3)\nif [ "$out" = "6" ]; then echo PASS; exit 0; fi\necho "FAIL: expected 6 got $out"; exit 1\n';
const REGRESSION_SH = '#!/bin/sh\nout=$(sh count.sh 4)\nif [ "$out" = "10" ]; then echo "REGRESSION PASS"; exit 0; fi\necho "REGRESSION FAIL"; exit 1\n';

const CANDIDATES = ['busybox:latest', 'docker.io/library/alpine:latest', 'alpine:latest', 'docker.io/library/busybox:latest'];

export default {
  id: 'T5.E2E',
  name: 'real dev task end-to-end, no VM (container acceptance + integration)',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't5e2e' }).open();
    const cas = new CAS(join(tmp, 'blobs'));

    // --- pick a runnable engine + a local image ---
    const probe = new ContainerBackend({ engine: 'auto', cas });
    const engines = probe.availableEngines();
    assert.ok(engines.length >= 1, 'a container engine is available');
    const engine = engines[0];
    let image = null;
    for (const cand of CANDIDATES) {
      const b = new ContainerBackend({ engine, cas });
      try { b.resolveImageDigest(cand); image = cand; break; } catch { /* next */ }
    }
    assert.ok(image, 'a local image is available for the acceptance container');

    // --- org: root + task ---
    daemon.emit('node.created', { node_id: 'root_1', payload: { kind: 'Root', status: 'running' } });
    daemon.emit('node.created', { node_id: 'task_e2e', payload: { kind: 'Task', parent: 'root_1', status: 'running' } });
    daemon.emit('edge.created', { payload: { src: 'root_1', dst: 'task_e2e', edge_kind: 'owns' } });

    // --- workspace with the buggy script + tests ---
    const ws = prepareWorkspace(join(tmp, 'proj'), 'task_e2e', { mode: 'empty' }).path;
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'count.sh'), BUGGY_COUNT);
    writeFileSync(join(ws, 'test.sh'), TEST_SH);
    writeFileSync(join(ws, 'regression.sh'), REGRESSION_SH);

    // --- pre-fix acceptance FAILS on the host (structured critique-retry input) ---
    const preFix = spawnSync('sh', ['test.sh'], { cwd: ws, encoding: 'utf8' });
    assert.equal(preFix.status, 1, 'acceptance fails before the fix');
    assert.match(preFix.stdout, /FAIL/, 'failure is reported');

    // --- the worker applies the fix (scripted; the model loop lands in M6) ---
    writeFileSync(join(ws, 'count.sh'), FIXED_COUNT);

    // --- containerized acceptance passes (rung 1, the default backend) ---
    const cb = new ContainerBackend({ engine, cas, resourceCaps: {} });
    const acc = cb.run({ image, workspace: ws, command: ['sh', 'test.sh'], network: 'none', timeoutMs: 30_000 });
    assert.equal(acc.exit, 'ok', `containerized acceptance passes: ${acc.summary_inline.stderr.slice(0, 120)}`);
    assert.equal(acc.substrate.class, 'container', 'acceptance ran in a container');
    assert.notEqual(acc.substrate.class.startsWith('vm'), true, 'no VM substrate');
    assert.match(acc.summary_inline.stdout, /PASS/);
    assert.ok(acc.substrate.image_hash, 'image digest pinned in the acceptance substrate');

    // --- hold an exclusive lease for the integration (non-isolable resource) ---
    const lm = new LeaseManager(daemon);
    const lease = lm.request({ resource: 'integration:main', holder: 'root_1', ttl_ms: 60_000 });

    // --- integration gate: post-merge non-worker re-run + project regression ---
    const containerAcceptance = () => {
      const r = cb.run({ image, workspace: ws, command: ['sh', 'test.sh'], network: 'none', timeoutMs: 30_000 });
      return { pass: r.exit === 'ok', output_ref: r.output_ref };
    };
    const regressionRunner = () => {
      const r = spawnSync('sh', ['regression.sh'], { cwd: ws, encoding: 'utf8' });
      return { pass: r.status === 0, detail: (r.stdout || '').trim() };
    };

    const res = await integrate({
      daemon, rootNode: 'root_1', taskId: 'task_e2e', workspace: ws, taskClass: 'tests',
      acceptanceIds: ['ac_1'], acceptanceRunner: containerAcceptance, regressionRunner,
      verifierNode: 'verifier_1',   // non-worker re-runs acceptance post-merge
    });

    assert.equal(res.acceptancePass, true, 'post-merge acceptance passes');
    assert.equal(res.regressionPass, true, 'project regression passes');
    assert.equal(res.projectDone, true, 'project-level done');
    assert.equal(daemon.state.nodes.task_e2e.status, 'done', 'task marked done at the project gate');

    // --- release the integration lease ---
    lm.release(lease.id);
    const reLease = lm.request({ resource: 'integration:main', holder: 'root_1', ttl_ms: 60_000 });
    assert.ok(reLease.id, 'lease re-leasable after release');

    // --- no VM anywhere: every substrate class is container/host, never vm ---
    const vmEvents = daemon.events(0).filter((e) => {
      const s = e.payload?.substrate?.class;
      return s === 'vm-cpu' || s === 'vm-gpu';
    });
    assert.equal(vmEvents.length, 0, 'no VM substrate used end-to-end');

    daemon.close();
  },
};