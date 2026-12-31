// T1.3 — grant containment, path-scoped conflict detection, and host-proc
// confinement (workspace-scoped cwd, command allowlist, bounded inline output
// with full payload dropped to CAS). Covers M1's "no path conflicts" gate.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { GrantBroker, GrantError, normalizePath, pathOverlaps } from '../harness/broker/grants.js';
import { HostProcBackend, BackendError } from '../harness/backends/host_proc.js';
import { CAS } from '../harness/graph/cas.js';

export default {
  id: 'T1.3',
  name: 'grants, path conflicts, host-proc confinement',
  async run({ tmp }) {
    // --- grant containment: a node cannot use ungranted tools ---
    const g = new GrantBroker();
    g.grant('task_1', ['fs.read', 'fs.apply_diff']);
    assert.equal(g.may('task_1', 'fs.read'), true);
    assert.equal(g.may('task_1', 'fs.apply_diff'), true);
    assert.equal(g.may('task_1', 'task.spawn'), false, 'ungranted tool refused');
    assert.equal(g.may('nobody', 'fs.read'), false, 'unregistered node has no grants');
    assert.throws(() => g.requireMay('task_1', 'task.spawn'), GrantError, 'requireMay throws on ungranted');
    assert.deepEqual(g.granted('task_1'), ['fs.apply_diff', 'fs.read'], 'granted() sorted');

    // --- path normalization rejects escapes and absolute paths ---
    assert.equal(normalizePath('./src/foo.js'), 'src/foo.js');
    assert.equal(normalizePath('a//b/c'), 'a/b/c');
    assert.equal(normalizePath('a/./b'), 'a/b');
    assert.throws(() => normalizePath('/etc/passwd'), GrantError, 'absolute path refused');
    assert.throws(() => normalizePath('../../etc'), GrantError, 'parent escape refused');
    assert.throws(() => normalizePath(''), GrantError, 'empty path refused');

    // --- overlap semantics ---
    assert.equal(pathOverlaps('src', 'src/a/b.js'), true, 'ancestor overlaps descendant');
    assert.equal(pathOverlaps('src/a', 'src/a'), true, 'equal overlaps');
    assert.equal(pathOverlaps('src/a', 'src/b'), false, 'siblings do not overlap');

    // --- path-scoped conflict: two writers on overlapping paths ---
    g.grant('task_2', ['fs.apply_diff']);
    g.claimPaths('task_1', 'op1', 'fs.apply_diff', ['src/util.js']);
    // same node, different op, overlapping path -> conflict
    assert.throws(
      () => g.claimPaths('task_1', 'op2', 'fs.apply_diff', ['src/util.js']),
      GrantError,
      'overlapping write claim refused',
    );
    // disjoint path -> allowed
    const ok = g.claimPaths('task_1', 'op3', 'fs.apply_diff', ['docs/readme.md']);
    assert.equal(ok.conflict, null);
    assert.deepEqual(ok.claimed, ['docs/readme.md']);
    // ancestor/descendant overlap across nodes -> conflict
    g.grant('task_3', ['fs.apply_diff']);
    assert.throws(
      () => g.claimPaths('task_3', 'opX', 'fs.apply_diff', ['src']),
      GrantError,
      'ancestor subtree claim conflicts with descendant',
    );
    // dry-run reports conflict without throwing (node still needs the grant)
    g.grant('task_9', ['fs.apply_diff']);
    const dry = g.claimPaths('task_9', 'opY', 'fs.apply_diff', ['src/util.js'], { dryRun: true });
    assert.ok(dry.conflict, 'dry-run surfaces conflict');
    assert.equal(dry.conflict.held_by, 'task_1');

    // --- parallel-safe reads never conflict ---
    g.grant('task_4', ['fs.read']);
    g.grant('task_5', ['fs.read']);
    const r1 = g.claimPaths('task_4', 'r1', 'fs.read', ['src/util.js']);
    const r2 = g.claimPaths('task_5', 'r2', 'fs.read', ['src/util.js']);
    assert.equal(r1.conflict, null);
    assert.equal(r2.conflict, null, 'concurrent reads on same path allowed');

    // --- release frees the claim ---
    g.releasePaths('task_1', 'op1');
    const afterRelease = g.claimPaths('task_1', 'op5', 'fs.apply_diff', ['src/util.js']);
    assert.equal(afterRelease.conflict, null, 'released path re-claimable');

    // --- deterministic result re-ordering (§7.5) ---
    const joined = g.joinResults([
      { op_id: 'c', v: 3 }, { op_id: 'a', v: 1 }, { op_id: 'b', v: 2 },
    ]);
    assert.deepEqual(joined.map((r) => r.op_id), ['a', 'b', 'c'], 'results sorted by op_id');

    // --- host-proc confinement ---
    const ws = join(tmp, 'workspace');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'hello.txt'), 'hi\n');
    const cas = new CAS(join(tmp, 'blobs'));
    const hp = new HostProcBackend({ workspaceRoot: ws, allowedCommands: ['git', 'test'], cas });

    // command not in allowlist
    await assert.rejects(
      () => hp.run({ cmd: 'rm', args: ['-rf', '/'], cwd: '.' }),
      BackendError,
      'non-allowlisted command refused',
    );
    // cwd escape
    await assert.rejects(
      () => hp.run({ cmd: 'git', args: ['status'], cwd: '../../..' }),
      BackendError,
      'cwd escape refused',
    );
    // absolute cwd escape
    await assert.rejects(
      () => hp.run({ cmd: 'git', args: ['status'], cwd: '/etc' }),
      BackendError,
      'absolute cwd outside workspace refused',
    );

    // allowed command runs, bounded inline + CAS drop
    const res = await hp.run({ cmd: 'git', args: ['--version'], cwd: '.', timeout_ms: 10000 });
    assert.equal(res.exit, 'ok', 'git --version exits ok');
    assert.equal(res.code, 0);
    assert.match(res.summary_inline.stdout, /git version/, 'inline stdout bounded excerpt');
    assert.ok(res.output_ref && res.output_ref.startsWith('cas://sha256:'), 'full output dropped to CAS');
    const dropped = cas.getJSON(res.output_ref.replace('cas://sha256:', ''));
    assert.equal(dropped.cmd, 'git');
    assert.equal(dropped.code, 0);
    assert.match(dropped.stdout, /git version/, 'CAS drop holds full stdout');
    assert.equal(res.substrate.class, 'host-proc');
  },
};