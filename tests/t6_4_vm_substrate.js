// T6.4 — VM substrate (deterministic parts, plan §21/M8): golden recipe
// hashing + base pinning, overlay discipline (golden never written; reset =
// discard), discovery grounding (GPU pool derived from the receipt, empty +
// reason while IOMMU is off), substrate receipt completeness against the
// acceptance_receipt schema, and the guest matrix including the glibc guest
// by owner decision (2026-12-30 — not the T6.9 failure trigger).
//
// Live boot/capture/input/reset is the operational `graphene vm bringup`
// lane (needs /dev/kvm access — kvm group pending owner approval); this gate
// records that state as a finding rather than failing the suite on host
// access config ("failures recorded" doctrine, plan M8).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { probeVmInventory, recordVmDiscovery, gpuPool, applyGpuPolicy, GPU_PASSTHROUGH_POLICY } from '../harness/observe/vm_discovery.js';
import { recipeFor, recipeHash, GOLDEN_CLASSES, buildGlibcSeed, normHash } from '../harness/vm/golden.js';
import { VmBackend } from '../harness/backends/vm.js';
import { validate } from '../harness/contracts/registry.js';

const IMAGES_DIR = new URL('../project/images/', import.meta.url).pathname; // repo-relative

export default {
  id: 'T6.4',
  name: 'VM substrate: golden recipes, overlay discipline, discovery grounding',
  async run({ tmp }) {
    // --- matrix + recipes (owner decisions 2026-12-30) ---
    assert.ok(GOLDEN_CLASSES.includes('glibc-cloud'), 'glibc guest is in the matrix');
    assert.ok(GOLDEN_CLASSES.includes('alpine-musl'), 'alpine (musl) guest is in the matrix');
    assert.equal(recipeFor('glibc-cloud').libc, 'glibc');
    assert.equal(recipeFor('alpine-musl').libc, 'musl');

    // recipe hashing is deterministic + sensitive to any recipe change
    const r1 = recipeFor('glibc-cloud');
    assert.equal(recipeHash(r1), recipeHash(recipeFor('glibc-cloud')), 'same recipe doc -> same hash');
    const rChanged = recipeFor('glibc-cloud', { sha256: 'deadbeef' });
    assert.notEqual(recipeHash(rChanged), recipeHash(r1), 'recipe change -> hash change');
    assert.throws(() => recipeFor('windows-11'), /unknown golden class/);

    // base pins match the downloaded artifacts (when present on this host)
    const alpineTar = join(IMAGES_DIR, 'alpine-minirootfs-3.20.10-x86_64.tar.gz');
    if (existsSync(alpineTar)) {
      const h = execFileSync('sha256sum', [alpineTar], { encoding: 'utf8' }).split(' ')[0];
      assert.equal('sha256:' + h, normHash(recipeFor('alpine-musl').base.sha256), 'alpine base matches recipe pin');
    }
    const ubuntuImg = join(IMAGES_DIR, 'jammy-server-cloudimg-amd64.img');
    if (existsSync(ubuntuImg)) {
      const h = execFileSync('sha256sum', [ubuntuImg], { encoding: 'utf8' }).split(' ')[0];
      assert.equal('sha256:' + h, normHash(recipeFor('glibc-cloud').base.sha256), 'ubuntu base matches recipe pin');
    }

    const daemon = new GraphDaemon(join(tmp, 'p')).open();
    try {
      // --- overlay discipline (synthetic golden; no KVM needed) ---
      const goldenPath = join(tmp, 'fake-golden.qcow2');
      execFileSync('qemu-img', ['create', '-f', 'qcow2', goldenPath, '64M'], { encoding: 'utf8' });
      const goldenBefore = readFileSync(goldenPath);
      const fakeGolden = {
        class: 'test', target_os: 'linux',
        recipe_hash: 'sha256:' + 'a'.repeat(64), size_mib: 64,
        disk: { path: goldenPath, hash: 'sha256:' + 'b'.repeat(64), bytes: goldenBefore.length },
      };
      const backend = new VmBackend(daemon, { imagesDir: join(tmp, 'imgs') });
      const { overlay } = backend.createOverlay({ golden: fakeGolden, taskId: 'task_t64' });
      assert.ok(existsSync(overlay), 'overlay created from golden');
      const info = JSON.parse(execFileSync('qemu-img', ['info', '--output=json', overlay], { encoding: 'utf8' }));
      assert.equal(info['virtual-size'], 64 * 1024 * 1024, 'overlay sized from golden spec');
      assert.deepEqual(readFileSync(goldenPath), goldenBefore, 'golden untouched by overlay creation');
      // reset = discard overlay (§16.2); golden survives
      backend.discardOverlay({ taskId: 'task_t64' });
      assert.ok(!existsSync(overlay), 'overlay discarded on reset');
      assert.deepEqual(readFileSync(goldenPath), goldenBefore, 'golden survives discard');

      // --- discovery grounding ---
      const receipt = probeVmInventory();
      assert.ok(receipt.qemu.available, 'qemu present on this host');
      assert.ok(receipt.qemu_img.available, 'qemu-img present');
      assert.ok(Array.isArray(receipt.vga.cards), 'VGA topology enumerated');
      const { hash } = recordVmDiscovery(daemon, { configHash: 't64' });
      assert.ok(hash.startsWith('sha256:'), 'discovery receipt hashed into CAS');
      const pool = gpuPool(daemon);
      // pool derived from the receipt + owner policy (§1.3): empty when IOMMU
      // is off; on this host (IOMMU on, 1070 = 8 GiB) empty by VRAM policy.
      if (!receipt.iommu.enabled) {
        assert.equal(pool.pool.length, 0, 'GPU pool empty while IOMMU is off');
        assert.match(pool.reason ?? '', /IOMMU|iommu/, 'blocked reason recorded');
      } else {
        assert.equal(pool.pool.length, 0, 'policy: no ≤12GiB card is admissible on this host');
        assert.match(pool.reason ?? '', /policy.*(12 GiB|VRAM)/, 'policy exclusion reason recorded');
      }

      // --- owner policy gate (pure, 2026-12-30): >12GiB admitted, ≤12GiB and
      // unknown-VRAM excluded with recorded reasons ---
      assert.equal(GPU_PASSTHROUGH_POLICY.min_vram_bytes, 12 * 1024 ** 3);
      const vmap = new Map([
        ['0000:03:00.0', 8 * 2 ** 30],
        ['0000:04:00.0', 16 * 2 ** 30],
      ]);
      const gated = applyGpuPolicy(
        [
          { pci: '0000:03:00.0', vendor: '0x10de' },
          { pci: '0000:04:00.0', vendor: '0x10de' },
          { pci: '0000:05:00.0', vendor: '0x10de' },
        ],
        vmap,
      );
      assert.equal(gated.pool.length, 1, 'only the >12GiB card is admissible');
      assert.equal(gated.pool[0].pci, '0000:04:00.0');
      assert.equal(gated.pool[0].vram_bytes, 16 * 2 ** 30);
      assert.equal(gated.excluded.length, 2, 'sub-limit and unknown-VRAM cards excluded');
      assert.match(gated.excluded[0].reason, /policy: 8 GiB ≤ 12 GiB/);
      assert.match(gated.excluded[1].reason, /VRAM unknown/);
      assert.equal(typeof receipt.kvm.accessible, 'boolean', 'KVM access state recorded');
      if (!receipt.kvm.accessible) {
        assert.match(receipt.kvm.reason, /kvm group/, 'kvm-access finding recorded with the remedy');
      }

      // --- substrate receipt completeness (§4.6 via acceptance_receipt) ---
      const substrate = backend.substrate({ golden: fakeGolden, gpu: 'none', receiptRef: receipt.receipt_id });
      validate('acceptance_receipt', {
        acceptance_id: 'ac_vm', task_id: 'task_t64', kind: 'test',
        runner: { kind: 'deterministic', binding_ref: null, version: null },
        executed_by_node: 'runner_t64',
        substrate,
        result: 'pass', output_ref: null, counters: {}, repeats: 1, variance: null,
      });
      assert.equal(substrate.class, 'vm-cpu');
      assert.equal(substrate.image_hash, fakeGolden.disk.hash);
      assert.equal(substrate.recipe_hash, fakeGolden.recipe_hash);
      assert.equal(substrate.target_os, 'linux');
      assert.equal(substrate.gpu, 'none');
      assert.equal(substrate.host_receipt_ref, receipt.receipt_id);
      // gpu lane requires a pool lease — the owner policy excludes this card
      // (8 GiB ≤ 12 GiB) whether or not IOMMU is on
      assert.equal(
        backend.gpuLeases().pool.find((g) => g.pci === '0000:03:00.0'), undefined,
        'no GPU lease while the owner policy excludes the card');

      // --- NoCloud seed build (glibc lane; mkfs.ext4 + debugfs, no sudo) ---
      const seed = buildGlibcSeed({ imagesDir: tmp });
      assert.ok(existsSync(seed.path), 'seed image built');
      assert.equal(seed.label, 'cidata', 'seed carries the cidata label cloud-init scans');
      const labelOut = execFileSync('dumpe2fs', ['-h', seed.path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      assert.match(labelOut, /Filesystem volume name:\s*cidata/, 'cidata label on disk');
      // seed content: user-data + meta-data present via debugfs
      const lsOut = execFileSync('debugfs', ['-R', 'ls -l /', seed.path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      assert.match(lsOut, /user-data/, 'seed carries user-data');
      assert.match(lsOut, /meta-data/, 'seed carries meta-data');

      // --- guest agent works (host python3, stdio transport) ---
      const agentPath = new URL('../harness/vm/guest_agent.py', import.meta.url).pathname;
      const agentOut = execFileSync('python3', [agentPath], {
        input: [
          JSON.stringify({ id: 1, method: 'guest.read_state', params: {} }),
          JSON.stringify({ id: 2, method: 'guest.fs.write', params: { path: '../evil', content: 'x' } }),
          JSON.stringify({ id: 3, method: 'guest.run_tests', params: { cmd: ['true'] } }),
        ].join('\n') + '\n',
        encoding: 'utf8',
        env: { ...process.env, GRAPHENE_WORKSPACE: tmp },
      });
      const lines = agentOut.trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines[0].result.protocol, 'graphene-guest-agent/1', 'agent reports protocol');
      assert.ok(lines[1].error && /outside workspace/.test(lines[1].error), 'agent enforces workspace containment');
      assert.equal(lines[2].result.exit_code, 0, 'agent runs commands');
    } finally {
      daemon.close();
    }
  },
};