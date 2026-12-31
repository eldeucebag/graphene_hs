// Golden VM images (plan §16.2, M8): scripted hashed recipes — base +
// packages + guest agent + lockdown. Recipe hash + disk hash enter every run
// receipt. Reset = discard overlay; golden + recipe reproduce the run.
//
// Two classes, per owner decisions (2026-12-30):
//   alpine-musl — Alpine minirootfs + chroot apk layer inside an unprivileged
//                 user namespace (no sudo, no loop devices), ext4 disk via
//                 mke2fs -d, direct kernel boot. The musl target.
//   glibc-cloud — Ubuntu jammy cloud image + NoCloud seed (cidata-labeled
//                 ext4 image built with mkfs.ext4 + debugfs — no ISO tooling,
//                 no sudo). The glibc guest is IN the matrix by owner
//                 approval, not the T6.9 failure trigger.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, statSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, stableStringify, uuid } from '../util.js';

export class GoldenError extends Error {}

const __dirname = dirname(fileURLToPath(import.meta.url));
const AGENT_PATH = join(__dirname, 'guest_agent.py');

export const GOLDEN_CLASSES = ['alpine-musl', 'glibc-cloud'];

export function recipeFor(cls, opts = {}) {
  if (cls === 'alpine-musl') {
    return {
      class: 'alpine-musl',
      target_os: 'linux',
      libc: 'musl',
      base: {
        kind: 'minirootfs',
        release: 'v3.20',
        url: 'https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-3.20.10-x86_64.tar.gz',
        sha256: '0d44a414245f043ae56872a23762e6c9bee585da2cbe4aa81cbd0331eaf53223',
      },
      kernel: { package: 'linux-lts', boot: 'direct (-kernel/-initrd/-append)' },
      packages: ['linux-lts', 'python3', 'xvfb', 'scrot', 'e2fsprogs', 'mkinitfs'],
      agent: { install: '/usr/local/bin/graphene-guest-agent', serial_port: 'org.graphene.agent', runtime: 'python3' },
      lockdown: { ssh: false, serial_console: 'ttyS0', console_autoroot: true, firmware: 'stripped (virtio-only guest)' },
      size_mib: 2048,
    };
  }
  if (cls === 'glibc-cloud') {
    return {
      class: 'glibc-cloud',
      target_os: 'linux',
      libc: 'glibc',
      base: {
        kind: 'cloud-img',
        distro: 'ubuntu-22.04-jammy',
        url: opts.url ?? 'https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img',
        sha256: opts.sha256 ?? '9d01286c70ac21a4ba3753e207d972644c4da213d1e71daa26e5544e94a25c91',
        format: 'raw',
      },
      seed: { kind: 'nocloud', label: 'cidata' },
      agent: { install: '/usr/local/bin/graphene-guest-agent', serial_port: 'org.graphene.agent', runtime: 'python3' },
      lockdown: { ssh: false, serial_console: 'ttyS0' },
      size_mib: 8192,
    };
  }
  throw new GoldenError(`unknown golden class: ${cls} (have: ${GOLDEN_CLASSES.join(', ')})`);
}

export function recipeHash(recipe) {
  return 'sha256:' + sha256(stableStringify(recipe));
}

// Hash pins may be written bare (sha256sum convention) or prefixed; compare
// on one canonical form.
export function normHash(h) {
  const s = String(h ?? '');
  return s.startsWith('sha256:') ? s : 'sha256:' + s;
}

function fileHash(path) {
  return 'sha256:' + createHash('sha256').update(readFileSync(path)).digest('hex');
}

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8', timeout: opts.timeoutMs ?? 900_000,
    stdio: ['ignore', 'pipe', 'pipe'], ...opts,
  });
}

// --- Alpine (musl) build ----------------------------------------------------
// minirootfs -> chroot apk (unprivileged userns) -> ext4 disk via mke2fs -d
// -> kernel + initrd straight out of the chroot. No sudo, no loop devices.
export function buildAlpineGolden({ imagesDir, recipe = null } = {}) {
  const r = recipe ?? recipeFor('alpine-musl');
  const rh = recipeHash(r);
  const build = join(imagesDir, 'build-alpine');
  const rootfs = join(build, 'rootfs');
  mkdirSync(rootfs, { recursive: true });

  const baseTar = join(imagesDir, 'alpine-minirootfs-3.20.10-x86_64.tar.gz');
  if (!existsSync(baseTar)) throw new GoldenError(`base missing: ${baseTar} (download first)`);
  const bh = fileHash(baseTar);
  if (bh !== normHash(r.base.sha256)) throw new GoldenError(`base sha256 mismatch: got ${bh}, recipe pins ${r.base.sha256}`);
  sh('tar', ['-xzf', baseTar, '-C', rootfs]);

  // Guest agent + busybox-init startup (host-side copies; no chroot needed
  // to place files). minirootfs has NO openrc — the kernel boots
  // /sbin/init -> busybox, which reads /etc/inittab, so the agent starts
  // from a bootwait entry rather than a service script.
  if (!existsSync(AGENT_PATH)) throw new GoldenError(`guest agent missing: ${AGENT_PATH}`);
  const binDir = join(rootfs, 'usr/local/bin');
  mkdirSync(binDir, { recursive: true });
  const agentDest = join(binDir, 'graphene-guest-agent');
  writeFileSync(agentDest, readFileSync(AGENT_PATH));
  chmodSync(agentDest, 0o755);
  const startScript = join(binDir, 'graphene-agent-start.sh');
  writeFileSync(startScript, [
    '#!/bin/sh',
    '# graphene agent startup: ensure virtio_console is loaded, create the port',
    '# node if mdev did not, then exec the agent. Diagnostics to /dev/kmsg.',
    'log() { echo "graphene-agent-start: $*" > /dev/kmsg; }',
    'log "starting (pid $$)"',
    'modprobe virtio_console 2>/dev/null && log "virtio_console loaded" || log "virtio_console modprobe failed"',
    'PORT=/dev/virtio-ports/org.graphene.agent',
    'i=0',
    'while [ ! -e "$PORT" ] && [ "$i" -lt 30 ]; do',
    '  for d in /sys/class/virtio-ports/*/; do',
    '    [ -e "$d/name" ] || continue',
    '    if [ "$(cat "$d/name" 2>/dev/null)" = "org.graphene.agent" ]; then',
    '      majmin=$(cat "$d/dev" 2>/dev/null)',
    '      maj=${majmin%%:*}; min=${majmin##*:}',
    '      mkdir -p /dev/virtio-ports',
    '      if [ ! -e "$PORT" ]; then',
    '        mknod "$PORT" c "$maj" "$min" 2>/dev/null && log "created $PORT ($majmin)"',
    '      fi',
    '    fi',
    '  done',
    '  sleep 1; i=$((i+1))',
    'done',
    'if [ -e "$PORT" ]; then',
    '  log "port present, exec agent"',
    '  exec /usr/local/bin/graphene-guest-agent --serial "$PORT"',
    'else',
    '  log "port never appeared after 30s"',
    '  exit 1',
    'fi',
    '',
  ].join('\n'));
  chmodSync(startScript, 0o755);
  const inittab = join(rootfs, 'etc/inittab');
  mkdirSync(dirname(inittab), { recursive: true });
  const existingInit = existsSync(inittab) ? readFileSync(inittab, 'utf8') : '';
  if (!existingInit.includes('graphene-agent-start')) {
    // sysinit + backgrounding: busybox 1.36 (alpine 3.20) rejects the
    // bootwait form ("Bad inittab entry") while sysinit entries parse and
    // run; the & keeps sysinit non-blocking while the script waits for the
    // virtio-ports device.
    writeFileSync(inittab, existingInit + '::sysinit:/usr/local/bin/graphene-agent-start.sh &\n');
  }

  // chroot apk layer inside an unprivileged user namespace. /dev is best-
  // effort (some kernels refuse devtmpfs binds in userns); apk needs /proc +
  // network + resolv.conf, which the shared netns and bind mounts provide.
  // /dev inside an unprivileged userns: try the rbind first; when it is
  // refused, bind the individual nodes apk needs (tar-as-user could not
  // create device nodes in the extracted rootfs).
  const devSetup = [
    `mkdir -p ${rootfs}/dev`,
    `mount --rbind /dev ${rootfs}/dev 2>/dev/null || true`,
    'for n in null zero urandom random tty full ptmx console; do',
    `  if [ ! -e ${rootfs}/dev/$n ] && [ -e /dev/$n ]; then`,
    `    mount --bind /dev/$n ${rootfs}/dev/$n 2>/dev/null || true`,
    '  fi',
    'done',
  ].join('\n');
  const script = [
    'set -eu',
    // proc/tmpfs/dev mounts are best-effort: some execution contexts (agent
    // sandboxes, Landlock) refuse unprivileged mounts even inside a fresh
    // userns+mountns. apk can complete without /proc if /dev nodes are
    // bindable; failures surface via the stderr capture below.
    `mount -t proc proc ${rootfs}/proc 2>/dev/null || echo "proc mount skipped (context restriction?)"`,
    devSetup,
    `mount -t tmpfs tmpfs ${rootfs}/tmp 2>/dev/null || true`,
    'cp /etc/resolv.conf ' + rootfs + '/etc/resolv.conf',
    `chroot ${rootfs} /sbin/apk add --no-cache ${r.packages.join(' ')}`,
    // kernel boots /sbin/init — minirootfs may lack the symlink
    `chroot ${rootfs} sh -c '[ -e /sbin/init ] || ln -s /bin/busybox /sbin/init'`,
    // kernel + initramfs: the linux-lts trigger may have generated the
    // initramfs already; otherwise build it from the vmlinuz-* naming
    // (alpine ships vmlinuz-lts, so the module-dir kver may not match).
    `chroot ${rootfs} sh -c 'if ls /boot/initramfs-* >/dev/null 2>&1; then echo "initramfs: package trigger"; else kv=$(ls /boot | sed -n "s/^vmlinuz-\\(.*\\)$/\\1/p" | head -1); if [ -n "$kv" ]; then mkinitfs -b /boot "$kv"; else echo "initramfs: NO vmlinuz found" >&2; exit 1; fi; fi; ls /boot/'`,
    `umount ${rootfs}/tmp 2>/dev/null || true`,
    `for n in null zero urandom random tty full ptmx console; do umount ${rootfs}/dev/$n 2>/dev/null || true; done`,
    `umount ${rootfs}/dev 2>/dev/null || true`,
    `umount ${rootfs}/proc 2>/dev/null || true`,
  ].join('\n');
  try {
    // -r AND -m: mounts require a mount namespace owned by the new user
    // namespace — unshare -r alone leaves the host mount ns (permission
    // denied on proc/tmpfs/binds).
    sh('unshare', ['-r', '-m', 'sh', '-c', script], { timeoutMs: 1_800_000 });
  } catch (e) {
    // stderr FIRST: e.message echoes the whole script and would eat the
    // budget before the diagnostic appears.
    const detail = [
      (typeof e?.stderr === 'string' ? e.stderr : e?.stderr?.toString?.()) ?? '',
      (typeof e?.stdout === 'string' ? e.stdout : e?.stdout?.toString?.()) ?? '',
      String(e?.message ?? e).slice(0, 120),
    ].filter(Boolean).join(' | ');
    throw new GoldenError(`alpine chroot build failed: ${detail.slice(0, 900)}`);
  }

  // Size discipline: firmware is useless in a virtio-only VM guest, and
  // linux-firmware alone eats ~400 MB (it overflowed the 2 GiB image at
  // first build). Strip it from the image rootfs; recorded in the recipe's
  // lockdown notes. The guest uses virtio-net/serial/VGA only.
  const firmwareDir = join(rootfs, 'lib/firmware');
  if (existsSync(firmwareDir)) rmSync(firmwareDir, { recursive: true, force: true });

  // ext4 disk from the populated rootfs tree (mke2fs -d: no loop, no sudo).
  const rawDisk = join(build, 'alpine.raw');
  const blocks = Math.floor((r.size_mib * 1024 * 1024) / 4096); // 4K blocks
  sh('mke2fs', ['-q', '-F', '-t', 'ext4', '-L', 'graphene-alpine', '-d', rootfs, rawDisk, String(blocks)]);
  const golden = join(imagesDir, 'alpine-golden.qcow2');
  if (existsSync(golden)) rmSync(golden);
  sh('qemu-img', ['convert', '-O', 'qcow2', rawDisk, golden]);
  rmSync(rawDisk);

  // kernel + initrd for direct boot
  const bootDir = join(rootfs, 'boot');
  const vmlinuz = join(bootDir, 'vmlinuz-lts');
  const initrdName = existsSync(join(bootDir, 'initramfs-lts'))
    ? 'initramfs-lts'
    : readdirSync(bootDir).find((f) => f.startsWith('initramfs-'));
  if (!existsSync(vmlinuz) || !initrdName) {
    throw new GoldenError('kernel/initrd missing from chroot boot dir');
  }
  const kernelOut = join(imagesDir, 'alpine-vmlinuz-lts');
  const initrdOut = join(imagesDir, 'alpine-initramfs.img');
  sh('cp', [vmlinuz, kernelOut]);
  sh('cp', [join(bootDir, initrdName), initrdOut]);

  return {
    class: 'alpine-musl',
    target_os: 'linux',
    libc: 'musl',
    recipe_hash: rh,
    size_mib: r.size_mib,
    disk: { path: golden, hash: fileHash(golden), bytes: statSync(golden).size },
    kernel: { path: kernelOut, hash: fileHash(kernelOut) },
    initrd: { path: initrdOut, hash: fileHash(initrdOut) },
    boot: {
      // dual console: tty0 feeds the virtual VGA (QMP screendump capture),
      // ttyS0 feeds the serial console log.
      append: 'modules=virtio virtio_ring virtio_blk virtio_pci virtio_net virtio_console ext4 console=tty0 console=ttyS0 root=/dev/vda rootfstype=ext4 ro',
      root: '/dev/vda',
    },
    agent: r.agent,
    built_at: new Date().toISOString(),
  };
}

// --- glibc cloud build ------------------------------------------------------
// Ubuntu jammy cloud image -> qcow2 golden + NoCloud seed (cidata ext4 image
// via mkfs.ext4 + debugfs). cloud-init installs the agent on first boot.
export function buildGlibcGolden({ imagesDir, recipe = null } = {}) {
  const r = recipe ?? recipeFor('glibc-cloud');
  const rh = recipeHash(r);
  const baseImg = join(imagesDir, 'jammy-server-cloudimg-amd64.img');
  if (!existsSync(baseImg)) throw new GoldenError(`base missing: ${baseImg} (download first)`);
  const bh = fileHash(baseImg);
  if (bh !== normHash(r.base.sha256)) throw new GoldenError(`base sha256 mismatch: got ${bh}, recipe pins ${r.base.sha256}`);

  const golden = join(imagesDir, 'glibc-golden.qcow2');
  if (!existsSync(golden)) {
    sh('qemu-img', ['convert', '-O', 'qcow2', baseImg, golden], { timeoutMs: 1_800_000 });
  }

  const seed = buildGlibcSeed({ imagesDir, recipe: r });

  return {
    class: 'glibc-cloud',
    target_os: 'linux',
    libc: 'glibc',
    recipe_hash: rh,
    size_mib: r.size_mib,
    disk: { path: golden, hash: fileHash(golden), bytes: statSync(golden).size },
    seed,
    agent: r.agent,
    boot: { root: 'cloud-init', first_boot_minutes: '~2 (apt + agent)' },
    built_at: new Date().toISOString(),
  };
}

// NoCloud seed: cidata-labeled ext4 image carrying user-data + meta-data.
// Built with mkfs.ext4 + debugfs (no mount, no ISO tooling, no sudo).
export function buildGlibcSeed({ imagesDir, recipe = null } = {}) {
  const r = recipe ?? recipeFor('glibc-cloud');
  const agentB64 = readFileSync(AGENT_PATH).toString('base64');
  const userData = [
    '#cloud-config',
    'hostname: graphene-guest',
    'ssh_pwauth: false',
    'package_update: false',
    'users:',
    '  - name: graphene',
    '    sudo: ALL=(ALL) NOPASSWD:ALL',
    '    shell: /bin/bash',
    '    lock_passwd: false',
    '    plain_text_passwd: graphene',
    'packages:',
    '  - python3',
    '  - xvfb',
    '  - scrot',
    'write_files:',
    '  - path: /usr/local/bin/graphene-guest-agent',
    "    permissions: '0755'",
    '    encoding: b64',
    `    content: ${agentB64}`,
    '  - path: /etc/systemd/system/graphene-agent.service',
    "    permissions: '0644'",
    '    content: |',
    '      [Unit]',
    '      Description=graphene guest agent (virtio-serial JSON-RPC)',
    '      After=network-online.target',
    '      [Service]',
    '      ExecStart=/usr/bin/python3 /usr/local/bin/graphene-guest-agent --serial /dev/virtio-ports/org.graphene.agent',
    '      Restart=always',
    '      RestartSec=2',
    '      [Install]',
    '      WantedBy=multi-user.target',
    'runcmd:',
    '  - [systemctl, enable, --now, graphene-agent.service]',
    '  - [systemctl, enable, --now, serial-getty@ttyS0.service]',
    '',
  ].join('\n');
  const metaData = [
    `instance-id: graphene-guest-${uuid()}`,
    'local-hostname: graphene-guest',
    '',
  ].join('\n');

  const udPath = join(imagesDir, '.seed-user-data.yml');
  const mdPath = join(imagesDir, '.seed-meta-data.yml');
  writeFileSync(udPath, userData);
  writeFileSync(mdPath, metaData);

  const seedPath = join(imagesDir, 'glibc-seed.img');
  if (existsSync(seedPath)) rmSync(seedPath);
  sh('truncate', ['-s', '16M', seedPath]);
  sh('mkfs.ext4', ['-q', '-F', '-L', 'cidata', seedPath]);
  // one debugfs invocation per file — repeated -R flags do not both execute
  sh('debugfs', ['-w', '-R', `write ${udPath} /user-data`, seedPath]);
  sh('debugfs', ['-w', '-R', `write ${mdPath} /meta-data`, seedPath]);

  return {
    path: seedPath,
    label: 'cidata',
    hash: fileHash(seedPath),
    user_data_hash: 'sha256:' + sha256(userData),
  };
}

export function buildGolden({ imagesDir, cls, recipe = null } = {}) {
  if (cls === 'alpine-musl') return buildAlpineGolden({ imagesDir, recipe });
  if (cls === 'glibc-cloud') return buildGlibcGolden({ imagesDir, recipe });
  throw new GoldenError(`unknown golden class: ${cls}`);
}