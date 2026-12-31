// VM backends (plan §16.2, M8): QEMU/KVM guests from hashed golden images.
//
// vm-cpu is the reachable lane now; vm-gpu requires VFIO passthrough, which
// this host blocks until IOMMU is enabled at boot (the discovery receipt
// records it — §1.3: the GPU pool is derived from that receipt, never from
// config). Overlays are per-task (qcow2 backing = golden); reset = discard
// overlay (§16.2: "Reset = discard overlay. Golden hash + event log
// reproduce the run"). QMP is the control channel; virtio-serial carries the
// guest agent (§16.2 guest agent: schema'd JSON-RPC, the verification
// chokepoint).
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { sha256, stableStringify, uuid } from '../util.js';
import { gpuPool } from '../observe/vm_discovery.js';

export class VmError extends Error {}

const QMP_HELLO_TIMEOUT_MS = 5_000;

// Minimal QMP client over a unix socket: greet, drive, collect events.
class QmpClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.proc = null;
    this.buffer = '';
    this.pending = new Map();
    this.events = [];
  }

  async connect(timeoutMs = QMP_HELLO_TIMEOUT_MS) {
    const net = await import('node:net');
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.socketPath);
      const timer = setTimeout(() => { sock.destroy(); reject(new VmError('QMP connect timeout')); }, timeoutMs);
      sock.once('connect', () => { clearTimeout(timer); this.sock = sock; resolve(); });
      sock.once('error', (e) => { clearTimeout(timer); reject(new VmError(`QMP connect: ${e.message}`)); });
      sock.on('data', (chunk) => this._onData(chunk));
    });
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event) { this.events.push(msg); continue; }
      if (msg.return !== undefined || msg.error) {
        // resolve the oldest pending command
        const key = this._waitQueue.shift();
        if (key) {
          const { resolve, reject } = this.pending.get(key) || {};
          this.pending.delete(key);
          if (msg.error) reject(new VmError(`QMP: ${msg.error.desc ?? JSON.stringify(msg.error)}`));
          else resolve(msg.return);
        }
      }
    }
  }

  _waitQueue = [];

  async command(execute, arguments_ = {}) {
    const key = uuid();
    this._waitQueue.push(key);
    return new Promise((resolve, reject) => {
      this.pending.set(key, { resolve, reject });
      this.sock.write(JSON.stringify({ execute, arguments: arguments_ }) + '\n');
    });
  }

  // QMP requires capabilities negotiation before any other command.
  async handshake() {
    // The greeting arrives as an event; drain it, then negotiate.
    await new Promise((r) => setTimeout(r, 120));
    return this.command('qmp_capabilities');
  }

  close() {
    try { this.sock?.destroy(); } catch { /* already gone */ }
  }
}

export class VmBackend {
  constructor(daemon, { imagesDir, discovery = null } = {}) {
    if (!imagesDir) throw new VmError('imagesDir required');
    this.daemon = daemon;
    this.imagesDir = imagesDir;
    this.discovery = discovery;
    this._vms = new Map();
  }

  // GPU leases derive from the discovery receipt (§1.3) — empty when
  // passthrough is blocked; the reason travels with the pool.
  gpuLeases() {
    return gpuPool(this.daemon);
  }

  // ---- overlay discipline --------------------------------------------------

  // Per-task qcow2 overlay backed by the golden. The golden is never written.
  createOverlay({ golden, taskId }) {
    if (!golden?.disk?.path || !existsSync(golden.disk.path)) {
      throw new VmError(`golden disk missing: ${golden?.disk?.path ?? '(none)'}`);
    }
    const work = join(this.imagesDir, 'tasks', taskId);
    mkdirSync(work, { recursive: true });
    const overlay = join(work, 'overlay.qcow2');
    if (existsSync(overlay)) rmSync(overlay);
    // stale sockets/logs from a killed run would block rebinding
    for (const f of ['qmp.sock', 'agent.sock', 'console.log', 'vm.pid']) {
      const p = join(work, f);
      if (existsSync(p)) rmSync(p);
    }
    execFileSync('qemu-img', [
      'create', '-f', 'qcow2',
      '-b', golden.disk.path,
      '-F', 'qcow2',
      overlay,
      `${golden.size_mib ?? 2048}M`,
    ], { encoding: 'utf8', timeout: 30_000 });
    return { overlay, work };
  }

  // Reset = discard overlay (§16.2). The golden survives untouched; the event
  // log + golden hash reproduce the run.
  discardOverlay({ taskId }) {
    const overlay = join(this.imagesDir, 'tasks', taskId, 'overlay.qcow2');
    if (existsSync(overlay)) rmSync(overlay);
    return { discarded: overlay };
  }

  // ---- substrate receipt (§4.6: mandatory, comparable only within identical
  // substrate + config hash) -------------------------------------------------

  substrate({ golden, gpu = 'none', exclusive = false, receiptRef = null }) {
    if (!golden?.disk?.hash) throw new VmError('substrate requires a golden disk hash');
    return {
      class: gpu === 'passthrough' ? 'vm-gpu' : 'vm-cpu',
      image_hash: golden.disk.hash,
      recipe_hash: golden.recipe_hash ?? null,
      target_os: golden.target_os ?? 'linux',
      gpu,
      host_receipt_ref: receiptRef ?? this.discovery?.receipt_id ?? null,
      exclusive: !!exclusive,
    };
  }

  // ---- boot ----------------------------------------------------------------

  async boot({ golden, taskId, seed = null, resources = { cpus: 2, memMib: 2048 }, gpu = null, exclusive = false, timeoutMs = 180_000 } = {}) {
    if (!this.discovery?.kvm?.accessible) {
      throw new VmError(`KVM not accessible: ${this.discovery?.kvm?.reason ?? 'no discovery receipt — run graphene vm discover'}`);
    }
    const { overlay, work } = this.createOverlay({ golden, taskId });
    const qmpSocket = join(work, 'qmp.sock');
    const agentSocket = join(work, 'agent.sock');
    const consoleLog = join(work, 'console.log');
    const pidFile = join(work, 'vm.pid');

    const args = [
      '-name', `graphene-${taskId}`,
      '-enable-kvm',
      '-m', String(resources.memMib ?? 2048),
      '-smp', String(resources.cpus ?? 2),
      // headless, but WITH a virtual VGA: QMP screendump needs a framebuffer
      // to capture (§16.1 capture doctrine). Serial carries the console log.
      '-display', 'none',
      '-vga', 'std',
      '-serial', `file:${consoleLog}`,
      '-monitor', 'none',
      '-qmp', `unix:${qmpSocket},server=on,wait=off`,
      '-drive', `file=${overlay},if=virtio,format=qcow2`,
      '-device', 'virtio-rng-pci',
      // guest agent channel (§16.2): virtio-serial port, host side a unix socket
      '-chardev', `socket,id=agent0,path=${agentSocket},server=on,wait=off`,
      '-device', 'virtio-serial-pci',
      '-device', 'virtserialport,chardev=agent0,name=org.graphene.agent',
      // user-mode networking for cloud-init package installs (glibc lane)
      '-netdev', `user,id=net0,hostfwd=tcp::${2200 + (parseInt(taskId.replace(/\D/g, '').slice(-3), 10) || 0)}-:22`,
      '-device', 'virtio-net-pci,netdev=net0',
      '-pidfile', pidFile,
    ];

    // GPU: passthrough requires a lease from the discovery pool; the cpu lane
    // passes gpu='none' and gets no VFIO device.
    let gpuPath = 'none';
    if (gpu && gpu !== 'none') {
      const leases = this.gpuLeases();
      const lease = leases.pool.find((g) => g.card === gpu.card || g.pci === gpu.pci);
      if (!lease) {
        throw new VmError(`GPU ${gpu.card ?? gpu.pci} not in discovery pool — passthrough blocked: ${leases.reason ?? 'no receipt'}`);
      }
      gpuPath = 'passthrough';
      const hostpci = gpu.pci ?? lease.pci;
      if (!hostpci) throw new VmError('passthrough requires a PCI address on the lease');
      // append at the END (splicing before the last element landed between
      // -pidfile and its value, which qemu parsed as a protocol spec)
      args.push('-device', `vfio-pci,host=${hostpci},x-no-kvm-ioeventfd=on`);
    }

    // Direct-kernel guests (alpine) boot with -kernel/-initrd/-append; disk
    // guests (cloud images) rely on their own bootloader inside the overlay.
    if (golden.kernel?.path && golden.initrd?.path) {
      args.unshift(
        '-kernel', golden.kernel.path,
        '-initrd', golden.initrd.path,
        '-append', golden.boot?.append ?? 'console=ttyS0 root=/dev/vda ro',
      );
    }
    if (seed?.path) {
      args.push('-drive', `file=${seed.path},if=virtio,format=raw,readonly=on`);
    }

    const proc = spawn('qemu-system-x86_64', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
    proc.stdout.on('data', (d) => process.stdout.write(`[vm:${taskId}] ${d}`));
    proc.stderr.on('data', (d) => process.stderr.write(`[vm:${taskId}:err] ${d}`));

    const vm = {
      taskId, proc, overlay, work, qmpSocket, agentSocket, consoleLog, pidFile,
      golden, gpu: gpuPath, exclusive,
      startedAt: Date.now(),
      qmp: null,
    };
    this._vms.set(taskId, vm);

    // Wait for the QMP socket, then handshake.
    await this._waitForSocket(qmpSocket, timeoutMs);
    const qmp = new QmpClient(qmpSocket);
    await qmp.connect(timeoutMs);
    await qmp.handshake();
    vm.qmp = qmp;

    const status = await qmp.command('query-status');
    if (status?.status !== 'running') {
      throw new VmError(`VM did not reach running state: ${JSON.stringify(status)}`);
    }

    return vm;
  }

  async _waitForSocket(path, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const workDir = dirname(path);
    while (Date.now() < deadline) {
      if (existsSync(path)) return;
      await new Promise((r) => setTimeout(r, 200));
      const vm = [...this._vms.values()].find((v) => v.work === workDir);
      if (vm?.proc?.exitCode !== null && vm?.proc?.exitCode !== undefined) {
        throw new VmError(`qemu exited early (code ${vm.proc.exitCode}) — see console log`);
      }
    }
    throw new VmError(`QMP socket never appeared: ${path}`);
  }

  // ---- guest agent RPC (§16.2: schema'd JSON-RPC over virtio-serial) -------

  async agentCall(taskId, method, params = {}, timeoutMs = 30_000) {
    const vm = this._vms.get(taskId);
    if (!vm) throw new VmError(`no such VM: ${taskId}`);
    const net = await import('node:net');
    return new Promise((resolve, reject) => {
      const sock = net.connect(vm.agentSocket);
      const timer = setTimeout(() => { sock.destroy(); reject(new VmError(`agent ${method} timeout`)); }, timeoutMs);
      let buf = '';
      sock.on('connect', () => {
        sock.write(JSON.stringify({ jsonrpc: '2.0', id: uuid(), method, params }) + '\n');
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          sock.destroy();
          try {
            const resp = JSON.parse(buf.slice(0, nl));
            if (resp.error) reject(new VmError(`agent ${method}: ${resp.error}`));
            else resolve(resp.result);
          } catch (e) { reject(new VmError(`agent ${method}: malformed response ${e.message}`)); }
        }
      });
      sock.on('error', (e) => { clearTimeout(timer); reject(new VmError(`agent connect: ${e.message}`)); });
    });
  }

  // ---- capture / input / reset / stop --------------------------------------

  // Capture doctrine (§16.1): on-demand guest capture for step verification;
  // QMP screendump is the host-side path for headless guests. Perf verdicts
  // never come from host capture timing.
  async capture(taskId) {
    const vm = this._vms.get(taskId);
    if (!vm?.qmp) throw new VmError(`no live VM: ${taskId}`);
    const outPath = join(vm.work, `capture-${Date.now()}.ppm`);
    // no device selector: QMP captures the active console's framebuffer
    await vm.qmp.command('screendump', { filename: outPath });
    if (!existsSync(outPath)) throw new VmError('screendump produced no file');
    const buf = readFileSync(outPath);
    const hash = 'sha256:' + createHash('sha256').update(buf).digest('hex');
    return { path: outPath, hash, bytes: buf.length, method: 'qmp-screendump' };
  }

  // Input via QMP (send-key / send-event) — the host-side path; the guest
  // agent's xdotool route needs a display server inside the guest.
  // QMP send-key takes the KeyValue union: {type:'qcode', data:'<qcode-name>'}
  // (qemu 6.2 rejects the legacy 'QEMU_EV_KEY' / number forms).
  async input(taskId, keys) {
    const vm = this._vms.get(taskId);
    if (!vm?.qmp) throw new VmError(`no live VM: ${taskId}`);
    if (!Array.isArray(keys) || !keys.length) throw new VmError('input requires a non-empty keys array');
    const QCODES = { 1: 'esc', 9: 'esc', 28: 'ret', 14: 'backspace', 57: 'spc' };
    const mapped = keys.map((k) => {
      if (typeof k === 'string') return { type: 'qcode', data: k };
      if (k?.qcode) return { type: 'qcode', data: k.qcode };
      return { type: 'qcode', data: QCODES[k?.code] ?? 'esc' };
    });
    await vm.qmp.command('send-key', { keys: mapped });
    return { sent: mapped.length, keys: mapped };
  }

  // In-guest reset via QMP. Host-side reset = discard overlay (§16.2).
  async reset(taskId) {
    const vm = this._vms.get(taskId);
    if (!vm?.qmp) throw new VmError(`no live VM: ${taskId}`);
    await vm.qmp.command('system_reset');
    return { reset: 'system_reset', taskId };
  }

  async stop(taskId) {
    const vm = this._vms.get(taskId);
    if (!vm) throw new VmError(`no such VM: ${taskId}`);
    try { await vm.qmp?.command('quit'); } catch { /* falling back to signal */ }
    if (vm.proc && vm.proc.exitCode === null) {
      vm.proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 1_000));
      if (vm.proc.exitCode === null) vm.proc.kill('SIGKILL');
    }
    vm.qmp?.close();
    this._vms.delete(taskId);
    return { stopped: taskId };
  }

  async stopAll() {
    for (const taskId of [...this._vms.keys()]) {
      try { await this.stop(taskId); } catch { /* best effort */ }
    }
  }
}