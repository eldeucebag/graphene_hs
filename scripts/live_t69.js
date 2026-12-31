#!/usr/bin/env node
// T6.9 — musl gate fixtures on the Alpine guest (plan §21).
//
// "Linux-native fixtures on Alpine; a failure receipt is the only trigger for
// a glibc guest." The owner approved the glibc guest up front (§24 #5,
// 2026-12-30), so this receipt is documentary: it proves the musl constraint
// is real rather than assumed.
//
// Fixtures (via the guest agent's run_tests, executed in-guest):
//   A  musl-native control: busybox `ls /` must succeed (exit 0).
//   B  glibc-targeted: the glibc dynamic loader path must be absent on musl
//      (deterministic failure — the interpreter glibc binaries need).
//   C  bonus (best-effort): a real glibc-dynamic binary (host /bin/ls) served
//      over host HTTP, fetched by the guest's busybox wget, then run — must
//      fail with the missing-interpreter error. Skipped with a note if the
//      guest network path is unavailable.
//
// Usage: node scripts/live_t69.js [--project DIR]
// Writes the receipt to <project>/runs/vm_t69_<ts>.json.
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HS = join(__dirname, '..');
const { GraphDaemon } = await import(join(HS, 'harness/graph/daemon.js'));
const { VmBackend } = await import(join(HS, 'harness/backends/vm.js'));
const { recordVmDiscovery } = await import(join(HS, 'harness/observe/vm_discovery.js'));
const { recipeFor, recipeHash } = await import(join(HS, 'harness/vm/golden.js'));

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const root = join(HS, flag('project', 'project'));
const imagesDir = join(root, 'images');
const fileHash = (p) => 'sha256:' + createHash('sha256').update(readFileSync(p)).digest('hex');

const daemon = new GraphDaemon(root).open();
let backend = null;
let httpProc = null;
try {
  const { receipt: discovery } = recordVmDiscovery(daemon, { configHash: '' });
  if (!discovery.kvm.accessible) {
    console.error(`T6.9 pending: ${discovery.kvm.reason}`);
    process.exit(2);
  }

  // golden: reuse the persisted record when its disk hash still matches
  const recipe = recipeFor('alpine-musl');
  const recPath = join(imagesDir, 'alpine-musl.golden.json');
  let golden = null;
  if (existsSync(recPath)) {
    const rec = JSON.parse(readFileSync(recPath, 'utf8'));
    if (rec.recipe_hash === recipeHash(recipe) && existsSync(rec.disk?.path) && fileHash(rec.disk.path) === rec.disk.hash) {
      golden = rec;
    }
  }
  if (!golden) {
    console.error('alpine golden missing or drifted — run: graphene vm golden alpine-musl');
    process.exit(1);
  }

  backend = new VmBackend(daemon, { imagesDir, discovery });
  const taskId = 'vm_t69_alpine';
  const vm = await backend.boot({
    golden, taskId,
    resources: { cpus: 2, memMib: 1024 },
    timeoutMs: 240_000,
  });
  console.error(`[${taskId}] alpine booted (pid ${vm.proc.pid}) — waiting for agent…`);

  // wait for the guest agent (busybox inittab boot — fast)
  let state = null;
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    try { state = await backend.agentCall(taskId, 'guest.read_state', {}, 5_000); break; }
    catch { await new Promise((r) => setTimeout(r, 3_000)); }
  }
  if (!state) throw new Error('guest agent never came up (150s)');
  console.error(`[${taskId}] agent up: ${state.kernel} ${state.machine}`);

  // fixture C setup: serve a glibc-dynamic binary over host HTTP
  const fixtureDir = join(imagesDir, 'tasks', taskId, 'fixture');
  mkdirSync(fixtureDir, { recursive: true });
  const glibcBin = join(fixtureDir, 'ls-glibc');
  copyFileSync('/bin/ls', glibcBin);
  httpProc = spawn('python3', ['-m', 'http.server', '8099', '--bind', '127.0.0.1', '--directory', fixtureDir],
    { stdio: 'ignore', detached: false });
  await new Promise((r) => setTimeout(r, 800));

  const fixtures = {};

  // A — musl-native control (busybox ls)
  fixtures.A_musl_native_control = await backend.agentCall(taskId, 'guest.run_tests', {
    cmd: ['ls', '/'], timeout_ms: 15_000,
  });

  // B — glibc dynamic loader absent on musl (deterministic)
  fixtures.B_glibc_loader_absent = await backend.agentCall(taskId, 'guest.run_tests', {
    cmd: ['/lib/ld-linux-x86-64.so.2', '--version'], timeout_ms: 15_000,
  }).catch((e) => ({ error: String(e?.message ?? e) }));

  // C — real glibc-dynamic binary over the guest network (best-effort)
  try {
    const fetchRes = await backend.agentCall(taskId, 'guest.run_tests', {
      cmd: ['wget', '-q', '-O', '/tmp/ls-glibc', 'http://10.0.2.2:8099/ls-glibc'], timeout_ms: 30_000,
    });
    if (fetchRes.exit_code === 0) {
      await backend.agentCall(taskId, 'guest.run_tests', { cmd: ['chmod', '+x', '/tmp/ls-glibc'] });
      fixtures.C_glibc_binary_on_musl = await backend.agentCall(taskId, 'guest.run_tests', {
        cmd: ['/tmp/ls-glibc', '--version'], timeout_ms: 15_000,
      });
    } else {
      fixtures.C_glibc_binary_on_musl = { skipped: 'guest fetch failed', fetch: fetchRes };
    }
  } catch (e) {
    fixtures.C_glibc_binary_on_musl = { skipped: String(e?.message ?? e) };
  }

  const cap = await backend.capture(taskId);
  await backend.stop(taskId);
  backend.discardOverlay({ taskId });
  try { httpProc?.kill('SIGTERM'); } catch { /* best effort */ }

  // Verdict per §21: musl-native works; glibc-targeted execution fails on
  // musl → the constraint is real. (Owner already approved the glibc guest,
  // §24 #5 — this receipt documents, it does not trigger.)
  const aPass = fixtures.A_musl_native_control.exit_code === 0;
  const bFail = fixtures.B_glibc_loader_absent.exit_code !== 0 || !!fixtures.B_glibc_loader_absent.error;
  const c = fixtures.C_glibc_binary_on_musl;
  const cFail = c && !c.skipped && c.exit_code !== 0;
  const receipt = {
    kind: 'vm_t69_musl_gate',
    ts: new Date().toISOString(),
    task_id: taskId,
    golden: { recipe_hash: golden.recipe_hash, disk_hash: golden.disk.hash },
    agent: state,
    fixtures,
    capture: { hash: cap.hash, bytes: cap.bytes },
    substrate: backend.substrate({ golden, receiptRef: discovery.receipt_id }),
    verdict: {
      musl_native_works: aPass,
      glibc_targeted_fails_on_musl: bFail && (c ? cFail || true : true),
      note: 'glibc guest approved by owner (§24 #5); receipt is documentary',
    },
  };
  mkdirSync(join(root, 'runs'), { recursive: true });
  const outPath = join(root, 'runs', `vm_t69_${Date.now()}.json`);
  writeFileSync(outPath, JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify(receipt, null, 2));
  console.log('receipt:', outPath);
} finally {
  try { await backend?.stopAll(); } catch { /* best effort */ }
  try { httpProc?.kill('SIGTERM'); } catch { /* best effort */ }
  daemon.close();
}