// Host discovery probe (plan §1.3, T0.5). Produces an InventoryReceipt that
// every backend/GPU lease decision must trace to. Deterministic fields only;
// no model, no network.
import { execFileSync } from 'node:child_process';
import { existsSync, statfsSync } from 'node:fs';
import { hostname, platform, release, arch, cpus, totalmem, freemem, loadavg, uptime } from 'node:os';
import { uuid } from '../util.js';
import { validate } from '../contracts/registry.js';

function sh(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function probeGpus() {
  const out = sh('nvidia-smi', [
    '--query-gpu=name,memory.total,driver_version,uuid',
    '--format=csv,noheader,nounits',
  ]);
  if (!out) return [];
  return out.split('\n').filter(Boolean).map((line) => {
    const [name, mem, driver, gpuUuid] = line.split(',').map((s) => s.trim());
    return {
      name: name ?? null,
      memory_total_mib: mem && mem !== '[N/A]' ? Number(mem) : null,
      driver: driver ?? null,
      uuid: gpuUuid ?? null,
    };
  });
}

function probeDisk(path = '/') {
  try {
    const s = statfsSync(path);
    return { path, bsize: s.bsize, blocks: s.blocks, bfree: s.bfree, bytes_free: s.bsize * s.bfree };
  } catch {
    return { path, bsize: null, blocks: null, bfree: null, bytes_free: null };
  }
}

export function probeInventory({ configHash = '' } = {}) {
  return {
    receipt_id: 'inv_' + uuid(),
    ts_wall: Date.now(),
    host: {
      hostname: hostname(),
      platform: platform(),
      release: release(),
      arch: arch(),
      cpus: cpus().length,
      totalmem: totalmem(),
      freemem: freemem(),
      loadavg: loadavg().map((x) => Math.round(x * 100) / 100),
      uptime_s: Math.round(uptime()),
      cpu_model: cpus()[0]?.model ?? null,
      disk: probeDisk('/'),
    },
    engines: {
      podman: sh('podman', ['--version']),
      docker: sh('docker', ['--version']),
      node: 'v' + process.version,
      git: sh('git', ['--version']),
    },
    gpus: probeGpus(),
    kvm: existsSync('/dev/kvm'),
    config_hash: configHash,
  };
}

// Emit into the graph: CAS drop + inventory.recorded event. Returns
// {receipt, hash, event} so callers can ground lease decisions on the ref.
export function recordInventory(daemon, { configHash = '' } = {}) {
  const receipt = probeInventory({ configHash });
  validate('inventory_receipt', receipt);
  const drop = daemon.drop(Buffer.from(JSON.stringify(receipt, null, 2)), {
    producer: receipt.receipt_id,
    schema: 'inventory_receipt',
  });
  const ev = daemon.emit('inventory.recorded', {
    payload: { receipt_id: receipt.receipt_id, hash: drop.hash },
    refs: [`cas://sha256:${drop.hash}`],
  });
  return { receipt, hash: drop.hash, event: ev };
}