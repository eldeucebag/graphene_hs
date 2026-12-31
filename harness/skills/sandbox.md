# Sandbox — deterministic execution vs real tiers

The harness separates **deterministic execution** from **real execution**.
Knowing which surface you are on (and which one your acceptance needs) is
half the job.

## The deterministic sandbox

- A QuickJS-WASM environment with **no wall-clock, no randomness, no
  network, no host I/O**. Same input → same output, byte for byte, forever.
- Used for: gate evaluation, projections' logic checks, anything the plan
  requires to be replay-identical.
- Receipts from it are reproducible — reruns cannot drift, which is why the
  registered gates run here.

## The real tiers (in increasing isolation)

1. **host-proc** — commands run directly on the harness host, synchronously,
   inside your task workspace. Fastest; least isolation. The host is shared
   infrastructure — leave no residue outside the workspace.
2. **container** — ephemeral podman/docker container around a workspace.
   Same tool surface as host-proc, but the filesystem dies with the lease.
   Engine is selectable — probe through the broker, never assume.
3. **vm-cpu** — a KVM guest from a pinned golden image. Everything is
   receipted through the guest agent over virtio-serial. Cold start from the
   golden is byte-identical; reset discards the overlay.
4. **vm-gpu** — vm-cpu plus a VFIO dGPU. Assigned only under the owner's
   policy (>12 GiB VRAM or an owner-granted exception). The dGPU is yours
   exclusively for the lease; the guest driver binds it from scratch.

## Choosing

- Acceptance that must be replay-identical → deterministic sandbox or a
  registered gate.
- File/tool work → host-proc or container (container when isolation or a
  clean environment matters).
- System-level or OS-specific verification → VM tiers.
- When the spec says which tier — it is not a suggestion; the substrate is
  receipted and compared.
