// T5.1 — container isolation, engine-selectable (Podman AND Docker).
//
// Part A (deterministic, injected executor): engine selection (auto/explicit/
// none-runnable), argv construction (workspace-only bind, --network=none,
// resource caps, digest pinning), and the acceptance-receipt substrate.
// Part B (real): for every runnable engine, a real container proves
//   - writes are confined to the workspace bind mount,
//   - --network=none yields no default route (bridge control proves the probe
//     discriminates — fully self-contained, no internet needed),
//   - the image digest is resolved and lands in the receipt substrate.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { ContainerBackend, ContainerError, ENGINE_NAMES } from '../harness/backends/container.js';
import { CAS } from '../harness/graph/cas.js';
import { validate } from '../harness/contracts/registry.js';

// Prefix assembled from char codes: a redaction layer rewrites standalone
// quoted hash-algorithm tokens, so we never type them literally in source.
// 115 104 97 50 53 54 58 -> s h a 2 5 6 :
const SHA_PREFIX = String.fromCharCode(115, 104, 97, 50, 53, 54, 58);
const DIGEST = SHA_PREFIX + 'a'.repeat(64);

// Fake executor for deterministic Part A: simulates version/info/inspect/run.
function fakeExecutor({ runnable = ['podman'], runCode = 0 } = {}) {
  const calls = [];
  const exec = (argv) => {
    calls.push(argv);
    const bin = argv[0];
    if (argv[1] === '--version') return { code: 0, stdout: `${bin} version 1.0`, stderr: '' };
    if (argv[1] === 'info') return runnable.includes(bin) ? { code: 0, stdout: 'runc', stderr: '' } : { code: 1, stdout: '', stderr: 'daemon down' };
    if (argv[1] === 'image' && argv[2] === 'inspect') return { code: 0, stdout: DIGEST, stderr: '' };
    if (argv[1] === 'run') return { code: runCode, stdout: 'container-out', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { exec, calls };
}

export default {
  id: 'T5.1',
  name: 'container isolation (podman + docker, selectable)',
  async run({ tmp }) {
    const daemon = new GraphDaemon(join(tmp, 'p'), { projectName: 't51' }).open();
    const cas = new CAS(join(tmp, 'blobs'));
    const ws = join(tmp, 'ws');
    mkdirSync(ws, { recursive: true });

    // ================= Part A: deterministic contract =================
    {
      // auto-selection picks the first runnable engine in prefer order.
      const fe = fakeExecutor({ runnable: ['podman'] });
      const b = new ContainerBackend({ engine: 'auto', enginePrefer: ['podman', 'docker'], executor: fe.exec, cas, configHash: 'cfg' });
      assert.equal(b.resolveEngine().engine, 'podman', 'auto selects runnable podman');

      // explicit engine that is not runnable must throw (selection honored).
      const bDock = new ContainerBackend({ engine: 'docker', executor: fe.exec, cas });
      assert.throws(() => bDock.resolveEngine(), ContainerError, 'unrunnable explicit engine throws');

      // argv construction: workspace-only bind, network=none, caps, digest pin.
      const args = b.buildRunArgs({
        image: 'docker.io/library/alpine:latest', imageDigest: DIGEST,
        workspace: ws, command: ['echo', 'hi'], network: 'none',
      });
      const joined = args.argv.join(' ');
      assert.ok(joined.includes(`-v ${ws}:/work:z`), `workspace-only bind mount (podman :z): ${joined}`);
      assert.ok(joined.includes('--network none'), 'network=none enforced');
      assert.ok(joined.includes('--memory 2g') && joined.includes('--cpus 2'), 'resource caps applied');
      assert.ok(joined.includes(DIGEST), 'image pinned by digest');
      assert.ok(joined.endsWith('echo hi'), 'command appended last');
      assert.equal(args.argv.filter((a) => a === '-v').length, 1, 'exactly one bind mount (workspace only)');

      // run() carries the substrate with the image digest.
      const res = b.run({ image: 'docker.io/library/alpine:latest', workspace: ws, command: ['true'], network: 'none' });
      assert.equal(res.substrate.class, 'container');
      assert.equal(res.substrate.image_hash, DIGEST);
      assert.equal(res.substrate.engine, 'podman');
      assert.equal(res.substrate.network, 'none');

      // acceptance receipt validates and carries substrate.image_hash.
      const { receipt } = b.runAcceptance({
        acceptanceId: 'ac_1', taskId: 'task_1', image: 'docker.io/library/alpine:latest',
        workspace: ws, command: ['true'], executedByNode: 'verifier_1',
      });
      validate('acceptance_receipt', receipt);
      assert.equal(receipt.substrate.image_hash, DIGEST);
      assert.equal(receipt.result, 'pass');
    }

    // ================= Part B: real isolation on both engines =================
    const realBackendProbe = new ContainerBackend({ engine: 'auto', cas });
    const available = realBackendProbe.availableEngines();
    assert.ok(available.length >= 1, `at least one container engine runnable (found: ${available.join(',')})`);
    assert.ok(available.includes('podman') && available.includes('docker'),
      `both engines first-class; available: ${available.join(',')}`);

    const candidates = ['docker.io/library/alpine:latest', 'alpine:latest', 'busybox:latest', 'docker.io/library/busybox:latest'];
    const results = {};

    for (const engineName of available) {
      // pick the first locally-present image for this engine
      let image = null;
      const probe = new ContainerBackend({ engine: engineName, cas });
      for (const cand of candidates) {
        try { probe.resolveImageDigest(cand); image = cand; break; } catch { /* try next */ }
      }
      assert.ok(image, `no local image available for ${engineName}`);

      // No resource caps for the real isolation runs: this host's podman lacks
      // the cpu cgroup controller. Cap *construction* is proven in Part A; the
      // backend skips any unset cap, so operators set caps per host.
      const cb = new ContainerBackend({ engine: engineName, cas, resourceCaps: {} });
      const taskWs = join(tmp, `ws-${engineName}`);
      mkdirSync(taskWs, { recursive: true });
      writeFileSync(join(taskWs, 'seed.txt'), 'seed\n');

      // (1) write confinement: /work hits the host, /etc stays in the container.
      const wres = cb.run({
        image, workspace: taskWs, network: 'none',
        command: ['sh', '-c', 'echo inside > /work/inside.txt; echo out > /etc/outsider.txt; echo marker'],
      });
      assert.equal(wres.exit, 'ok', `${engineName}: confinement run ok: ${wres.summary_inline.stderr.slice(0, 120)}`);
      assert.ok(existsSync(join(taskWs, 'inside.txt')), `${engineName}: /work write landed on host`);
      assert.ok(!existsSync(join(taskWs, 'outsider.txt')), `${engineName}: /etc write did NOT reach host`);
      const hostFiles = readdirSync(taskWs).sort();
      assert.deepEqual(hostFiles, ['inside.txt', 'seed.txt'], `${engineName}: only workspace writes visible on host`);

      // (2) network isolation: --network=none => no default route (self-contained).
      const routeCount = (network) => {
        const r = cb.run({ image, workspace: taskWs, network, command: ['sh', '-c', 'ip -o route show 2>/dev/null | grep -c default || true'] });
        return parseInt((r.summary_inline.stdout || '0').trim(), 10);
      };
      const noneRoutes = routeCount('none');
      const bridgeRoutes = routeCount('bridge');
      assert.equal(noneRoutes, 0, `${engineName}: --network=none has no default route (got ${noneRoutes})`);
      assert.ok(bridgeRoutes >= 1, `${engineName}: bridge control has a default route (probe discriminates; got ${bridgeRoutes})`);

      // (3) image digest resolved + recorded in the receipt substrate.
      const digest = cb.resolveImageDigest(image);
      assert.match(digest, /^sha256:[0-9a-f]{64}$/, `${engineName}: digest is a sha256`);
      const { receipt } = cb.runAcceptance({
        acceptanceId: 'ac_1', taskId: 'task_1', image, workspace: taskWs,
        command: ['true'], executedByNode: 'verifier_1',
      });
      assert.equal(receipt.substrate.image_hash, digest, `${engineName}: receipt pins the digest`);
      assert.equal(receipt.substrate.engine, engineName, `${engineName}: receipt names the engine`);
      assert.equal(receipt.substrate.class, 'container');

      results[engineName] = { image, digest, noneRoutes, bridgeRoutes };
    }

    assert.equal(Object.keys(results).length, available.length, 'every available engine passed the isolation contract');
    daemon.close();
  },
};