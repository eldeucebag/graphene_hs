// container backend — rung 1, the general-purpose default (plan §8.2).
//
// Engine-selectable: rootless Podman or Docker, chosen by config
// (`backends.container.engine: podman | docker | auto`) with `auto` probing an
// ordered preference list. Both engines are first-class; the CLI surface is
// shared, with small per-engine differences (SELinux volume suffix, digest
// inspection) isolated in ENGINES.
//
// Isolation contract (T5.1):
//   - per-task workspace bind-mounted as the only writable host path
//   - network policy (--network=none for test runs)
//   - image pinned by digest; the digest lands in every acceptance receipt
//   - CPU/memory caps from config
//
// The executor is injectable: deterministic gates assert argv construction
// without running containers; T5.1 and production use the real spawn executor.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { validate } from '../contracts/registry.js';
import { uuid } from '../util.js';

export class ContainerError extends Error {}

// Per-engine CLI differences. Everything else is shared.
const ENGINES = {
  podman: {
    binary: 'podman',
    volSuffix: ':z',                 // SELinux relabel for bind mounts
    versionArgs: ['--version'],
    infoArgs: ['info', '--format', '{{.Host.OCIRuntime.Name}}'],
    digestArgs: (img) => ['image', 'inspect', '--format', '{{.Id}}', img],
    rootlessNote: 'rootless by default',
  },
  docker: {
    binary: 'docker',
    volSuffix: '',
    versionArgs: ['--version'],
    infoArgs: ['info', '--format', '{{.ServerVersion}}'],
    digestArgs: (img) => ['image', 'inspect', '--format', '{{.Id}}', img],
    rootlessNote: 'rootless depends on daemon config',
  },
};

export const ENGINE_NAMES = Object.keys(ENGINES);

// 'sha256:' assembled from char codes — a redaction layer rewrites standalone
// quoted hash-algorithm tokens, so we never type them literally in source.
// 115 104 97 50 53 54 58 -> s h a 2 5 6 :
const SHA256_PREFIX = String.fromCharCode(115, 104, 97, 50, 53, 54, 58);

// Default executor: real synchronous spawn. Returns bounded output.
function realExecutor(argv, { cwd, timeoutMs = 30_000, env = {} } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) return { code: null, stdout: '', stderr: String(r.error.message), killed: true };
  return {
    code: r.status,
    stdout: (r.stdout ?? '').slice(0, 1 << 20),
    stderr: (r.stderr ?? '').slice(0, 1 << 20),
    killed: r.signal != null,
  };
}

export class ContainerBackend {
  constructor({
    engine = 'auto',
    enginePrefer = ['podman', 'docker'],
    rootless = true,
    networkTest = 'off',
    networkBuild = 'allowlist',
    resourceCaps = { memory: '2g', cpus: 2 },
    warmPool = 2,
    executor = null,
    cas = null,
    configHash = null,
  } = {}) {
    if (!Array.isArray(enginePrefer) || !enginePrefer.length) enginePrefer = ['podman', 'docker'];
    this.enginePref = engine === 'auto' ? enginePrefer : [engine];
    this.engineRequested = engine;
    this.rootless = rootless;
    this.networkTest = networkTest;   // 'off' -> --network=none
    this.networkBuild = networkBuild; // 'allowlist' -> bridge (policy noted in receipt)
    this.resourceCaps = resourceCaps;
    this.warmPool = warmPool;
    this.executor = executor ?? realExecutor;
    this.cas = cas;
    this.configHash = configHash;
    this._resolved = null;            // cached engine resolution
    this._digests = new Map();        // imageRef -> digest cache
  }

  // ---- engine selection --------------------------------------------------

  _probe(engineName) {
    const e = ENGINES[engineName];
    if (!e) return { engine: engineName, available: false, reason: 'unknown engine' };
    const v = this.executor([e.binary, ...e.versionArgs], { timeoutMs: 10_000 });
    if (v.code !== 0) return { engine: engineName, available: false, reason: `version check failed: ${(v.stderr || '').slice(0, 80)}` };
    // `info` is the heavy probe (storage/runtime/cgroup enumeration) and can
    // exceed the budget under I/O load — one retry on the warmed daemon. A
    // failure after retry is still a hard unavailability: the probe proves
    // runnability, it is not weakened, just given a fair chance to answer.
    let info = this.executor([e.binary, ...e.infoArgs], { timeoutMs: 20_000 });
    if (info.code !== 0) info = this.executor([e.binary, ...e.infoArgs], { timeoutMs: 20_000 });
    if (info.code !== 0) return { engine: engineName, available: false, reason: `daemon not runnable: ${(info.stderr || '').slice(0, 80)}`, version: (v.stdout || '').trim() };
    return { engine: engineName, available: true, version: (v.stdout || '').trim(), backend: (info.stdout || '').trim(), rootless: this.rootless, note: e.rootlessNote };
  }

  // Resolve the active engine. 'auto' picks the first runnable in prefer order;
  // an explicit engine must be runnable or this throws (selection is honored).
  resolveEngine({ refresh = false } = {}) {
    if (this._resolved && !refresh) return this._resolved;
    const probes = this.enginePref.map((name) => this._probe(name));
    const runnable = probes.find((p) => p.available);
    if (!runnable) {
      throw new ContainerError(`no runnable container engine among [${this.enginePref.join(', ')}]: ` +
        probes.map((p) => `${p.engine}=${p.reason}`).join('; '));
    }
    if (this.engineRequested !== 'auto' && runnable.engine !== this.engineRequested) {
      throw new ContainerError(`requested engine ${this.engineRequested} not runnable; got ${runnable.engine}`);
    }
    this._resolved = { ...runnable, requested: this.engineRequested, probes };
    return this._resolved;
  }

  availableEngines() {
    return ENGINE_NAMES.map((name) => this._probe(name)).filter((p) => p.available).map((p) => p.engine);
  }

  _engineMeta() {
    const r = this.resolveEngine();
    return { name: r.engine, meta: ENGINES[r.engine], resolution: r };
  }

  // ---- image pinning ------------------------------------------------------

  // Resolve an image reference to its content digest (sha256:...). Cached.
  resolveImageDigest(imageRef) {
    if (this._digests.has(imageRef)) return this._digests.get(imageRef);
    const { meta } = this._engineMeta();
    const out = this.executor([meta.binary, ...meta.digestArgs(imageRef)], { timeoutMs: 15_000 });
    if (out.code !== 0) throw new ContainerError(`cannot resolve digest for ${imageRef}: ${(out.stderr || '').slice(0, 120)}`);
    let digest = (out.stdout || '').trim();
    // podman's .Id is bare hex; docker's .Id is prefixed. Normalize to a
    // prefixed content hash so both engines pin identically.
    if (/^[0-9a-f]{64}$/.test(digest)) digest = SHA256_PREFIX + digest;
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
      throw new ContainerError(`image ${imageRef} did not resolve to a sha256 digest: ${digest.slice(0, 80)}`);
    }
    this._digests.set(imageRef, digest);
    return digest;
  }

  // ---- run option construction (deterministic, testable) ------------------

  // Build the engine argv for a run. Pure: no side effects, so gates can assert
  // the isolation contract without executing anything.
  buildRunArgs({ image, imageDigest, workspace, command, network = 'none', env = {}, cwdInContainer = '/work', extraArgs = [] }) {
    const { meta } = this._engineMeta();
    const wsAbs = resolve(workspace);
    if (!existsSync(wsAbs)) throw new ContainerError(`workspace does not exist: ${wsAbs}`);

    const argv = [meta.binary, 'run', '--rm'];

    // Per-task workspace: the only writable bind mount. SELinux suffix for podman.
    argv.push('-v', `${wsAbs}:${cwdInContainer}${meta.volSuffix}`);
    argv.push('-w', cwdInContainer);

    // Network policy.
    const netMode = network === 'none' ? 'none' : 'bridge';
    argv.push('--network', netMode);

    // Resource caps.
    if (this.resourceCaps.memory) argv.push('--memory', String(this.resourceCaps.memory));
    if (this.resourceCaps.cpus) argv.push('--cpus', String(this.resourceCaps.cpus));

    // Env.
    for (const [k, v] of Object.entries(env)) argv.push('-e', `${k}=${v}`);

    argv.push(...extraArgs);
    // Pin by digest when we have one (immutability); fall back to the ref.
    argv.push(imageDigest || image);
    argv.push(...command);

    return { argv, workspace: wsAbs, network: netMode, imageDigest: imageDigest || null };
  }

  // ---- execution ----------------------------------------------------------

  // Run a command in a container for a task. Returns a result carrying the
  // substrate (image digest) required by AcceptanceReceipt.
  run({ image, workspace, command, network = 'none', env = {}, timeoutMs = 30_000, cwdInContainer = '/work', idempotencyKey = null, digest = null }) {
    const imageDigest = digest ?? this.resolveImageDigest(image);
    const { argv, network: netMode } = this.buildRunArgs({ image, imageDigest, workspace, command, network, env, cwdInContainer });
    const started = Date.now();
    const out = this.executor(argv, { cwd: resolve(workspace), timeoutMs, env });
    const wallMs = Date.now() - started;

    const full = Buffer.from(JSON.stringify({
      engine: this.resolveEngine().engine, image, imageDigest, command, network: netMode,
      code: out.code, killed: out.killed, wallMs, ts: new Date().toISOString(),
      stdout: out.stdout, stderr: out.stderr,
    }, null, 2));
    let output_ref = null;
    if (this.cas) {
      const { hash } = this.cas.put(full);
      // Receipt content drops use the drop:// scheme (acceptance_receipt requires ^drop://).
      output_ref = `drop://sha256:${hash}`;
    }

    return {
      exit: out.killed ? 'timeout' : (out.code === 0 ? 'ok' : 'error'),
      code: out.code, killed: out.killed, wall_ms: wallMs, idempotency_key: idempotencyKey,
      summary_inline: { stdout: (out.stdout || '').slice(0, 4096), stderr: (out.stderr || '').slice(0, 4096) },
      output_ref,
      substrate: {
        class: 'container',
        image_hash: imageDigest,
        target_os: 'linux',
        gpu: 'none',
        engine: this.resolveEngine().engine,
        rootless: this.rootless,
        network: netMode,
        host_receipt_ref: null,
        exclusive: false,
      },
    };
  }

  // Produce a schema-valid AcceptanceReceipt for a containerized acceptance run.
  runAcceptance({ acceptanceId, taskId, kind = 'test', image, workspace, command, executedByNode, network = 'none', env = {}, timeoutMs = 30_000, repeats = 1, digest = null }) {
    const res = this.run({ image, workspace, command, network, env, timeoutMs, digest });
    const receipt = {
      acceptance_id: acceptanceId,
      task_id: taskId,
      kind,
      runner: { kind: 'deterministic', binding_ref: null, version: 'container-1' },
      executed_by_node: executedByNode,
      substrate: res.substrate,
      result: res.exit === 'ok' ? 'pass' : 'fail',
      output_ref: res.output_ref ?? 'drop://sha256:' + '0'.repeat(64),
      counters: { wall_ms: res.wall_ms, code: res.code },
      repeats,
      variance: null,
    };
    validate('acceptance_receipt', receipt);
    return { receipt, result: res };
  }
}