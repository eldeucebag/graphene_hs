#!/usr/bin/env node
// graphene CLI — init / test / serve / replay / status / snapshot / query.
import { mkdirSync, existsSync, readFileSync, writeFileSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import yaml from 'js-yaml';

import { GraphDaemon } from '../graph/daemon.js';
import { startServer } from '../web/server.js';
import { recordInventory } from '../observe/inventory.js';
import { recordVmDiscovery } from '../observe/vm_discovery.js';
import { GOLDEN_CLASSES, recipeFor, recipeHash, buildGolden, buildGlibcSeed } from '../vm/golden.js';
import { soulFor, ROOT_SOUL, TIER_SOULS } from '../souls/souls.js';
import { VmBackend } from '../backends/vm.js';
import { ModelRegistry } from '../models/registry.js';
import { runProbes } from '../models/probes.js';
import { groundProfile } from '../models/profile.js';
import { minimalFixtures } from '../models/probe_fixtures.js';
import { runAll } from '../../tests/runner.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const DEFAULT_PROJECT = join(REPO_ROOT, 'project');

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {};
  const rest = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { flags[a.slice(2)] = argv[++i]; }
      else flags[a.slice(2)] = true;
    } else rest.push(a);
  }
  return { cmd, flags, rest };
}

function projectRoot(flags) {
  return resolve(flags.project ?? flags.p ?? DEFAULT_PROJECT);
}

function loadConfig(root) {
  const p = join(root, 'config.yaml');
  if (!existsSync(p)) {
    // fall back to the repo default so a fresh project still has policy values
    const def = join(REPO_ROOT, 'config.yaml');
    if (existsSync(def)) return { path: def, doc: yaml.load(readFileSync(def, 'utf8')), hash: '' };
    return { path: null, doc: {}, hash: '' };
  }
  // The repo config is the policy source; the project copy is seeded at init.
  // Surface staleness instead of silently running (or receipting) old policy.
  const def = join(REPO_ROOT, 'config.yaml');
  if (existsSync(def) && statSync(def).mtimeMs > statSync(p).mtimeMs) {
    console.error(`warning: ${p} is older than ${def} — project config may be stale (policy edits land in the repo config; sync deliberately)`);
  }
  const raw = readFileSync(p, 'utf8');
  return { path: p, doc: yaml.load(raw), hash: createHash('sha256').update(raw).digest('hex') };
}

function ensureLayout(root) {
  for (const d of ['graph', 'blobs', 'assets', 'workspaces', 'memory', 'profiles', 'images', 'runs']) {
    mkdirSync(join(root, d), { recursive: true });
  }
  const cfg = join(root, 'config.yaml');
  if (!existsSync(cfg)) copyFileSync(join(REPO_ROOT, 'config.yaml'), cfg);
}

const commands = {
  init(flags) {
    const root = projectRoot(flags);
    ensureLayout(root);
    const cfg = loadConfig(root);
    const daemon = new GraphDaemon(root, {
      projectName: flags.name ?? 'graphene',
      fsyncBatch: cfg.doc?.graph?.fsync_batch ?? 32,
      jitter: cfg.doc?.graph?.sqlite_jitter_ms ?? [20, 150],
    }).open();

    if (daemon.nodeCount() === 0) {
      daemon.emit('project.created', { payload: { project: flags.name ?? 'graphene', root } });
      const inv = recordInventory(daemon, { configHash: cfg.hash });
      console.log(`inventory: ${inv.receipt.host.hostname} · ${inv.receipt.gpus.length} GPU(s) · kvm=${inv.receipt.kvm}`);
      daemon.snapshot();
    }
    console.log(`graph ready at ${join(root, 'graph')}`);
    console.log(`  events: ${daemon.state.seq} seq · nodes: ${daemon.nodeCount()} · config_hash: ${cfg.hash || '(none)'}`);
    daemon.close();
  },

  serve(flags) {
    const root = projectRoot(flags);
    if (!existsSync(join(root, 'graph'))) {
      console.error('no project here — run `graphene init` first');
      process.exit(1);
    }
    const port = Number(flags.port ?? 8067);
    const host = flags.host ?? '0.0.0.0'; // LAN, not localhost
    startServer({ projectRoot: root, publicDir: join(__dirname, '..', 'web', 'public'), port, host });
  },

  async test(flags) {
    const root = projectRoot(flags);
    ensureLayout(root);
    const cfg = loadConfig(root);
    const results = await runAll({
      projectRoot: root,
      configHash: cfg.hash,
      filter: flags.filter ?? flags.f ?? null,
      verbose: flags.verbose ?? false,
    });
    const runId = 'run_' + new Date().toISOString().replace(/[:.]/g, '-');
    const runDir = join(root, 'runs', runId);
    mkdirSync(runDir, { recursive: true });
    const passed = results.filter((r) => r.pass).length;
    const doc = {
      run_id: runId,
      ts_wall: Date.now(),
      config_hash: cfg.hash,
      project: root,
      passed,
      total: results.length,
      results,
    };
    writeFileSync(join(runDir, 'tests.json'), JSON.stringify(doc, null, 2));
    console.log(`\n${passed}/${results.length} passed · recorded to ${join(runDir, 'tests.json')}`);
    process.exitCode = passed === results.length ? 0 : 1;
  },

  status(flags) {
    const root = projectRoot(flags);
    const daemon = new GraphDaemon(root).open();
    const byKind = {};
    for (const n of Object.values(daemon.state.nodes)) byKind[n.kind] = (byKind[n.kind] || 0) + 1;
    console.log(JSON.stringify({
      project: root,
      seq: daemon.state.seq,
      nodes: daemon.nodeCount(),
      by_kind: byKind,
      edges: daemon.state.edges.length,
      artifacts: Object.keys(daemon.state.artifacts).length,
      messages: Object.keys(daemon.state.messages).length,
      leases: Object.values(daemon.state.leases).filter((l) => l.released_seq === null).length,
      mirror_seq: daemon.mirror.mirroredSeq(),
      last_events: daemon.events(Math.max(0, daemon.state.seq - 4)).map((e) => ({ seq: e.seq, kind: e.kind })),
    }, null, 2));
    daemon.close();
  },

  snapshot(flags) {
    const root = projectRoot(flags);
    const daemon = new GraphDaemon(root).open();
    const s = daemon.snapshot();
    console.log(`snapshot at seq ${s.seq} -> ${s.path} (${s.bytes} bytes)`);
    daemon.close();
  },

  replay(flags) {
    // T0.2 by hand: fold from a snapshot, compare to live projection.
    const root = projectRoot(flags);
    const daemon = new GraphDaemon(root).open();
    const graphDir = join(root, 'graph');
    const snaps = readdirSync(graphDir).filter((f) => f.startsWith('snapshot.') && f.endsWith('.json')).sort();
    if (!snaps.length) { console.error('no snapshots'); process.exit(1); }
    const last = snaps[snaps.length - 1];
    const doc = JSON.parse(readFileSync(join(graphDir, last), 'utf8'));
    const v = daemon.verifyReplay(doc);
    console.log(JSON.stringify({ snapshot: last, ...v, live: daemon.state.seq }, null, 2));
    daemon.close();
    process.exitCode = v.ok ? 0 : 1;
  },

  query(flags) {
    const root = projectRoot(flags);
    const sql = flags.rest.join(' ') || flags.sql;
    if (!sql) { console.error('usage: graphene query "SELECT ..."'); process.exit(1); }
    const daemon = new GraphDaemon(root).open();
    const rows = daemon.mirror.db.prepare(sql).all();
    console.log(JSON.stringify(rows, null, 2));
    daemon.close();
  },

  async soul(flags) {
    // graphene soul [tier] — the passed-down directive (root when no tier)
    const tier = flags.rest?.[0];
    if (!tier) {
      console.log(ROOT_SOUL);
      return;
    }
    const s = soulFor(tier);
    if (!s) {
      console.error(`no soul for tier '${tier}' — known: ${Object.keys(TIER_SOULS).join(', ')}`);
      process.exit(1);
    }
    console.log(`# SOUL — tier: ${s.tier} (${s.hash})\n\n${s.text}`);
  },

  async vm(flags) {
    // graphene vm discover | vm golden <class> | vm bringup <class>
    const [sub, arg] = flags.rest ?? [];
    const root = projectRoot(flags);
    ensureLayout(root);
    const cfg = loadConfig(root);
    const imagesDir = join(root, 'images');
    mkdirSync(imagesDir, { recursive: true });
    const fileHash = (p) => 'sha256:' + createHash('sha256').update(readFileSync(p)).digest('hex');

    if (!sub || sub === 'discover') {
      const daemon = new GraphDaemon(root).open();
      try {
        const { receipt, hash, gpu_pool } = recordVmDiscovery(daemon, { configHash: cfg.hash });
        console.log(JSON.stringify({
          receipt_id: receipt.receipt_id,
          hash,
          qemu: receipt.qemu.available ? receipt.qemu.version : receipt.qemu.error,
          kvm: receipt.kvm,
          iommu: {
            enabled: receipt.iommu.enabled,
            groups: receipt.iommu.groups,
            intel_iommu_on_cmdline: receipt.iommu.cmdline_intel_iommu,
          },
          vga: {
            cards: receipt.vga.cards.map((c) => `${c.card}:${c.vendor}`),
            passthrough_ready: receipt.vga.passthrough_ready,
            blocked_reason: receipt.vga.passthrough_blocked_reason,
          },
          disk_free_bytes: receipt.disk.free_bytes,
          gpu_pool,
        }, null, 2));
      } finally {
        daemon.close();
      }
      return;
    }

    if (sub === 'golden') {
      if (!arg || !GOLDEN_CLASSES.includes(arg)) {
        console.error(`usage: graphene vm golden <${GOLDEN_CLASSES.join('|')}>`);
        process.exit(1);
      }
      const t0 = Date.now();
      const g = buildGolden({ imagesDir, cls: arg });
      // persist the golden record (kernel/initrd/boot/seed) for bringup reuse
      writeFileSync(join(imagesDir, `${arg}.golden.json`), JSON.stringify(g, null, 2));
      console.log(JSON.stringify({ ...g, build_s: +((Date.now() - t0) / 1000).toFixed(1) }, null, 2));
      return;
    }

    if (sub === 'bringup') {
      if (!arg || !GOLDEN_CLASSES.includes(arg)) {
        console.error(`usage: graphene vm bringup <${GOLDEN_CLASSES.join('|')}>`);
        process.exit(1);
      }
      const daemon = new GraphDaemon(root).open();
      let backend = null;
      try {
        const { receipt } = recordVmDiscovery(daemon, { configHash: cfg.hash });
        mkdirSync(join(root, 'runs'), { recursive: true });
        if (!receipt.kvm.accessible) {
          const finding = { kind: 'vm_bringup', cls: arg, status: 'pending', reason: receipt.kvm.reason, ts: new Date().toISOString() };
          writeFileSync(join(root, 'runs', `vm_bringup_pending_${Date.now()}.json`), JSON.stringify(finding, null, 2));
          console.error(`bringup pending: ${receipt.kvm.reason}`);
          process.exit(2);
        }

        // golden: prefer the offline-baked record when present + hash-verified
        // (cloud-init NoCloud proved unreliable: DataSourceNone on jammy
        // cloud-init 26.1 despite a valid cidata seed), else the build record,
        // else build fresh. Baked goldens boot via the image's own GRUB.
        const recipe = recipeFor(arg);
        const bakedPath = join(imagesDir, `${arg}.baked.json`);
        const recPath = join(imagesDir, `${arg}.golden.json`);
        let golden = null;
        if (existsSync(bakedPath)) {
          const baked = JSON.parse(readFileSync(bakedPath, 'utf8'));
          if (existsSync(baked.baked_disk?.path) && fileHash(baked.baked_disk.path) === baked.baked_disk.hash) {
            golden = {
              class: arg, target_os: 'linux', recipe_hash: recipeHash(recipe),
              size_mib: recipe.size_mib, disk: baked.baked_disk,
            };
          }
        }
        if (!golden && existsSync(recPath)) {
          const rec = JSON.parse(readFileSync(recPath, 'utf8'));
          if (rec.recipe_hash === recipeHash(recipe) && existsSync(rec.disk?.path) && fileHash(rec.disk.path) === rec.disk.hash) {
            golden = rec;
          }
        }
        if (!golden) {
          golden = buildGolden({ imagesDir, cls: arg });
          writeFileSync(recPath, JSON.stringify(golden, null, 2));
        }
        const seed = arg === 'glibc-cloud'
          ? (existsSync(join(imagesDir, 'glibc-seed.img'))
              ? { path: join(imagesDir, 'glibc-seed.img') }
              : buildGlibcSeed({ imagesDir }))
          : null;

        backend = new VmBackend(daemon, { imagesDir, discovery: receipt });
        const taskId = `vm_${arg.replace(/[^a-z0-9]/g, '_')}`;
        // GPU lane: --gpu card0 (or --gpu 0000:03:00.0) attaches a dGPU leased
        // from the discovery pool via VFIO; without the flag the guest runs
        // on emulated VGA only.
        const gpuArg = flags.gpu;
        const gpu = gpuArg && gpuArg !== 'none'
          ? (gpuArg.startsWith('0000:') ? { pci: gpuArg } : { card: gpuArg })
          : 'none';
        const vm = await backend.boot({
          golden, taskId, seed, gpu,
          resources: { cpus: 2, memMib: arg === 'glibc-cloud' ? 3072 : 1024 },
          timeoutMs: 240_000,
        });
        console.error(`[${taskId}] booted (pid ${vm.proc.pid}) — waiting for guest agent…`);

        // wait for the guest agent (cloud-init first boot can take minutes)
        let state = null;
        const deadline = Date.now() + (arg === 'glibc-cloud' ? 420_000 : 150_000);
        while (Date.now() < deadline) {
          try { state = await backend.agentCall(taskId, 'guest.read_state', {}, 5_000); break; }
          catch { await new Promise((r) => setTimeout(r, 5_000)); }
        }

        // In-guest GPU visibility (§16.2): when a dGPU is passed through,
        // ask the guest what it sees — pci id + binding driver.
        let gpuGuest = null;
        if (gpu !== 'none' && state) {
          try {
            gpuGuest = await backend.agentCall(taskId, 'guest.run_tests', {
              cmd: ['sh', '-c', 'lspci -nnk | grep -B1 -A3 -i "nvidia\\|vga\\|3d" | head -20'],
              timeout_ms: 15_000,
            });
          } catch (e) {
            gpuGuest = { error: String(e?.message ?? e) };
          }
        }

        const cap1 = state ? await backend.capture(taskId) : null;
        // input: a harmless key through QMP send-key (control-path proof;
        // T6.4 live column includes input)
        const inputRes = state
          ? await backend.input(taskId, [{ qcode: 'esc' }]).catch((e) => ({ error: String(e?.message ?? e) }))
          : null;
        await backend.reset(taskId);
        await new Promise((r) => setTimeout(r, 15_000));
        const cap2 = state ? await backend.capture(taskId) : null;
        await backend.stop(taskId);
        backend.discardOverlay({ taskId });

        const rec = {
          kind: 'vm_bringup', cls: arg, task_id: taskId,
          agent: state, gpu: gpu === 'none' ? 'none' : { requested: gpu, in_guest: gpuGuest },
          capture_before_reset: cap1, input: inputRes, capture_after_reset: cap2,
          substrate: backend.substrate({ golden, gpu: gpu === 'none' ? 'none' : 'passthrough', receiptRef: receipt.receipt_id }),
          ts: new Date().toISOString(),
        };
        writeFileSync(join(root, 'runs', `vm_bringup_${Date.now()}.json`), JSON.stringify(rec, null, 2));
        console.log(JSON.stringify(rec, null, 2));
      } finally {
        try { await backend?.stopAll(); } catch { /* best effort */ }
        daemon.close();
      }
      return;
    }

    console.error('usage: graphene vm discover | graphene vm golden <class> | graphene vm bringup <class>');
    process.exit(1);
  },

  async probe(flags) {
    // On-demand capability measurement for a binding (plan §12.1). Expensive on
    // slow local tiers — minutes per call — so it never runs in the gate suite.
    // Grounds a ModelProfile from live evidence and persists it to
    // project/profiles/<binding>.json for the router.
    const root = projectRoot(flags);
    ensureLayout(root);
    const cfg = loadConfig(root);
    const models = cfg.doc?.models ?? {};
    const bindingId = flags.binding ?? flags.b ?? models.default_binding;
    const reg = new ModelRegistry(models, { timeoutMs: Number(flags['timeout-ms'] ?? 300_000) });
    const binding = reg.get(bindingId);
    if (!binding) { console.error(`no binding '${bindingId}' in models config`); process.exit(1); }

    const daemon = new GraphDaemon(root).open();
    try {
      const inv = recordInventory(daemon, { configHash: cfg.hash });
      const full = Boolean(flags.full);
      const fixtures = full ? undefined : minimalFixtures();
      console.log(`probing ${binding.id} → ${binding.endpoint.base_url} (${binding.endpoint.model}) [${full ? 'full' : 'minimal'} fixtures]`);
      const t0 = Date.now();
      const probeResults = await runProbes(binding.client, { config: models.probes ?? {}, fixtures });
      const wallMs = Date.now() - t0;
      const probeDrop = daemon.drop(Buffer.from(JSON.stringify(probeResults, null, 2)), { producer: binding.id, schema: 'probe_results' });
      const gpus = (inv.receipt.gpus || []).map((g) => (typeof g === 'string' ? g : (g.name ?? g.model ?? 'gpu'))).join('+') || 'no-gpu';
      const profile = await groundProfile({
        binding,
        cas: daemon.cas,
        runtimeInfo: {
          name: binding.endpoint.base_url,
          version: 'unreported',
          receipt_ref: `cas://sha256:${probeDrop.hash}`,
        },
        hardware: {
          signature: `${inv.receipt.host.cpu_model ?? 'cpu'}|${inv.receipt.host.cpus}cores|${gpus}`,
          counters_ref: `cas://sha256:${inv.hash}`,
        },
        probeResults,
        decodingConfig: binding.extraBody ?? {},
      });
      const doc = {
        binding_id: binding.id,
        profile,
        probe_results: probeResults,
        inventory: { receipt_id: inv.receipt.receipt_id, hash: inv.hash },
        measured_at: new Date().toISOString(),
        wall_ms: wallMs,
        config_hash: cfg.hash,
      };
      const out = join(root, 'profiles', `${binding.id}.json`);
      writeFileSync(out, JSON.stringify(doc, null, 2));
      console.log(`profile grounded in ${(wallMs / 1000).toFixed(1)}s → ${out}`);
      console.log(JSON.stringify({
        identity: profile.model_identity.value,
        context_limit: profile.context_limit.value,
        tool_call_validity: profile.capabilities.tool_call_validity,
        recall_at_depth: profile.capabilities.recall_at_depth,
        edit_reliability: profile.capabilities.edit_reliability,
        profile_key: profile.profile_key.slice(0, 19) + '…',
      }, null, 2));
    } finally {
      daemon.close();
    }
  },

  help() {
    console.log(`graphene — graph harness CLI

  init      [--project DIR] [--name NAME]   create/extend a project graph
  serve     [--project DIR] [--port N] [--host H]   web inspector (default 0.0.0.0:8067)
  test      [--project DIR] [--filter SUBSTR]       run the registered test suite
  status    [--project DIR]                 projection summary
  snapshot  [--project DIR]                 write snapshot.<seq>.json
  replay    [--project DIR]                 T0.2 snapshot+replay equality check
  query     [--project DIR] "SQL"           query the SQLite mirror
  probe     [--project DIR] [--binding ID] [--timeout-ms N] [--full]
                                            measure a binding's capabilities on demand;
                                            persists a grounded ModelProfile (slow tiers: minutes)
  soul      [tier]                              print the passed-down directive
                                            (root constitution, or a tier's own:
                                            host-proc | container | vm-cpu | vm-gpu)
  vm        discover | golden <class> | bringup <class>
                                            VM substrate: discovery receipt, golden-image
                                            build (alpine-musl | glibc-cloud), live bring-up
                                            (bringup needs /dev/kvm access — kvm group)
`);
  },
};

const { cmd, flags, rest } = parseArgs(process.argv.slice(2));
const fn = commands[cmd] ?? commands.help;
// Positional args travel as flags.rest (the convention query + vm use).
await fn({ ...flags, rest });