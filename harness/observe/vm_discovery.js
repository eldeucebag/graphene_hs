// VM host discovery receipt (plan §16.2, M8): QEMU/KVM capability, IOMMU
// state, VGA topology, disk headroom — the grounding for every VM/GPU
// decision. The GPU pool is derived from this receipt, never from config
// (§1.3): passthrough candidates require IOMMU groups + a bindable card;
// with IOMMU off the pool is empty and the reason is recorded.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync, statfsSync, realpathSync } from 'node:fs';
import { stableStringify, uuid } from '../util.js';

function sh(cmd, args, timeoutMs = 15_000) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] }).trim() };
  } catch (e) {
    return { ok: false, out: String(e?.message ?? e).slice(0, 160) };
  }
}

function readOrNull(p) {
  try { return readFileSync(p, 'utf8').trim(); } catch { return null; }
}

export function probeVmInventory() {
  const kvm = { device: existsSync('/dev/kvm'), accessible: false, reason: null };
  if (kvm.device) {
    kvm.accessible = sh('test', ['-r', '/dev/kvm', '-a', '-w', '/dev/kvm']).ok;
    if (!kvm.accessible) {
      kvm.reason = '/dev/kvm not r/w for this user — kvm group membership required (sudo usermod -aG kvm <user>, then restart sessions)';
    }
  } else {
    kvm.reason = '/dev/kvm absent — no KVM on this host';
  }

  const qemu = sh('qemu-system-x86_64', ['--version']);
  const qemuImg = sh('qemu-img', ['--version']);

  // IOMMU / VT-d state: groups exist only when the kernel enabled VT-d.
  let groups = 0;
  try { groups = readdirSync('/sys/kernel/iommu_groups').length; } catch { groups = 0; }
  const cmdline = readOrNull('/proc/cmdline') ?? '';
  const iommu = {
    enabled: groups > 0,
    groups,
    cmdline_intel_iommu: /(^|\s)intel_iommu=on(\s|$)/.test(cmdline),
    cmdline_amd_iommu: /(^|\s)amd_iommu=on(\s|$)/.test(cmdline),
  };

  // VGA topology: PCI display devices (the honest inventory — a vfio-bound
  // GPU has no DRM card but is still on the bus), with the DRM card name
  // attached when the device has one.
  const cards = [];
  try {
    const drmMap = new Map();
    try {
      for (const d of readdirSync('/sys/class/drm').filter((x) => /^card\d+$/.test(x)).sort()) {
        const real = realpathSync(`/sys/class/drm/${d}/device`);
        drmMap.set(real.replace(/^.*\//, ''), d);
      }
    } catch { /* no DRM sysfs */ }
    const pcil = sh('sh', ['-c', 'lspci -Dnnk 2>/dev/null || true']).out;
    let cur = null;
    for (const line of pcil.split('\n')) {
      const m = line.match(/^([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]) .* \[([0-9a-f]{4}):([0-9a-f]{4})\]/i);
      if (m) {
        if (cur && /VGA|3D|Display/.test(cur.cls)) cards.push(cur);
        cur = {
          pci: m[1], cls: line,
          vendor: '0x' + m[2], device_id: '0x' + m[3],
          driver: null, card: drmMap.get(m[1]) ?? null,
        };
      } else if (cur) {
        const dm = line.match(/Kernel driver in use: (.+)/);
        if (dm) cur.driver = dm[1].trim();
      }
    }
    if (cur && /VGA|3D|Display/.test(cur.cls)) cards.push(cur);
  } catch { /* lspci absent */ }
  const lspci = sh('sh', ['-c', 'lspci 2>/dev/null | grep -iE "vga|3d|display" || true']).out;

  const st = statfsSync('/');
  return {
    receipt_id: 'vmdisc_' + uuid(),
    kind: 'vm_discovery',
    ts_wall: Date.now(),
    qemu: { available: qemu.ok, version: qemu.ok ? qemu.out.split('\n')[0] : null, error: qemu.ok ? null : qemu.out },
    qemu_img: { available: qemuImg.ok, version: qemuImg.ok ? qemuImg.out.split('\n')[0] : null },
    kvm,
    iommu,
    vga: {
      cards,
      lspci: lspci ? lspci.split('\n') : [],
      // Passthrough readiness is recorded, never assumed (§16.2 bring-up
      // realities): IOMMU groups + a card the host does not need for display.
      passthrough_ready: iommu.enabled,
      passthrough_blocked_reason: iommu.enabled
        ? null
        : 'IOMMU groups absent — kernel cmdline lacks intel_iommu=on/amd_iommu=on; VFIO passthrough requires it plus a host reboot. With onboard video active (owner-reported), the dGPU can then be freed for assignment.',
    },
    disk: { path: '/', free_bytes: st.bavail * st.bsize },
    host: {
      hostname: readOrNull('/etc/hostname'),
      distro: (readOrNull('/etc/os-release') ?? '').match(/PRETTY_NAME="([^"]+)"/)?.[1] ?? null,
      arch: sh('uname', ['-m']).out || null,
      kernel: sh('uname', ['-r']).out || null,
    },
  };
}

// Owner GPU-passthrough policy (2026-12-30, verbatim): "Disable gpu
// passthrough, only allow it for non-local api use or on cards >12gb vram."
// Encoded: the pool admits only cards with >12 GiB VRAM; smaller or
// unknown-VRAM cards are excluded with the policy as the recorded reason.
// The non-local-API exception is owner-granted case-by-case (deviations
// log), never auto-detected.
export const GPU_PASSTHROUGH_POLICY = Object.freeze({
  min_vram_bytes: 12 * 1024 * 1024 * 1024,
  statement: 'passthrough only for non-local API use (owner-granted exception, deviations log) or cards with >12 GiB VRAM',
  decided: '2026-12-30',
});

// nvidia-smi PCI bus id -> total VRAM bytes (empty when the driver is absent).
function nvidiaVramByPci() {
  const out = sh('sh', ['-c', 'nvidia-smi --query-gpu=pci.bus_id,memory.total --format=csv,noheader 2>/dev/null || true']);
  const map = new Map();
  for (const line of out.out.split('\n')) {
    const m = line.match(/^([0-9A-Fa-f]{4}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}\.[0-9A-Fa-f]),\s*(\d+)\s*MiB/i);
    if (m) map.set(m[1].toLowerCase(), Number(m[2]) * 1024 * 1024);
  }
  return map;
}

// Pure policy application (exported for the deterministic gate): admits
// candidates with known VRAM above the policy line, excludes the rest with
// recorded reasons. Fail-closed on unknown VRAM.
export function applyGpuPolicy(candidates, vramByPci) {
  const pool = [];
  const excluded = [];
  for (const c of candidates) {
    const vram = vramByPci?.get?.(String(c.pci ?? '').toLowerCase()) ?? null;
    if (vram == null) {
      excluded.push({ pci: c.pci, vram_bytes: null, reason: `policy: VRAM unknown (fail-closed) — ${GPU_PASSTHROUGH_POLICY.statement}` });
    } else if (vram <= GPU_PASSTHROUGH_POLICY.min_vram_bytes) {
      excluded.push({ pci: c.pci, vram_bytes: vram, reason: `policy: ${(vram / 2 ** 30).toFixed(0)} GiB ≤ 12 GiB — ${GPU_PASSTHROUGH_POLICY.statement}` });
    } else {
      pool.push({ ...c, vram_bytes: vram });
    }
  }
  return { pool, excluded };
}

// Emit through the existing inventory lane (payload.kind discriminator — the
// event grammar stays closed; inventory.recorded is the inventory lane and
// carries no projection state, so this cannot clobber the host inventory).
export function recordVmDiscovery(daemon, { configHash = '' } = {}) {
  const receipt = probeVmInventory();
  const d = daemon.cas.put(Buffer.from(stableStringify(receipt), 'utf8'));
  const hash = 'sha256:' + d.hash;
  // GPU pool derived from the receipt + owner policy (§1.3) — never config.
  const candidates = receipt.iommu.enabled
    ? receipt.vga.cards
        .filter((c) => c.vendor === '0x10de' || c.vendor === '0x14e4' || c.vendor === '0x8086')
        .map((c) => ({ card: c.card, pci: c.pci, vendor: c.vendor, device_id: c.device_id, driver: c.driver }))
    : [];
  const { pool: gpuPool, excluded } = applyGpuPolicy(candidates, nvidiaVramByPci());
  const gpuPoolReason = !receipt.iommu.enabled
    ? receipt.vga.passthrough_blocked_reason
    : (excluded.length ? excluded.map((x) => `${x.pci}: ${x.reason}`).join('; ') : null);
  daemon.emit('inventory.recorded', {
    payload: {
      kind: 'vm_discovery',
      receipt_id: receipt.receipt_id,
      hash,
      config_hash: configHash || null,
      gpu_pool: gpuPool,
      gpu_pool_excluded: excluded,
      gpu_pool_policy: GPU_PASSTHROUGH_POLICY,
      gpu_pool_reason: gpuPoolReason,
      kvm: receipt.kvm,
      iommu: receipt.iommu,
    },
    refs: [hash.replace('sha256:', 'drop://sha256:')],
  });
  return { receipt, hash, gpu_pool: gpuPool, gpu_pool_excluded: excluded, gpu_pool_reason: gpuPoolReason };
}

// Latest GPU pool from the discovery ledger (empty + reason when blocked).
export function gpuPool(daemon) {
  const events = daemon.log.readAll(0);
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind === 'inventory.recorded' && (ev.payload || {}).kind === 'vm_discovery') {
      return {
        pool: ev.payload.gpu_pool ?? [],
        reason: ev.payload.gpu_pool_reason ?? null,
        receipt_id: ev.payload.receipt_id ?? null,
      };
    }
  }
  return { pool: [], reason: 'no vm_discovery receipt recorded yet', receipt_id: null };
}