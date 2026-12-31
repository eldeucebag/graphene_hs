# Command line — running commands inside every tier

The command line is the workhorse of every tier, but **how** you reach it is
tier-specific. All of it flows through the broker's grants-gated door —
there is no direct shell that bypasses receipts.

## host-proc

- Commands run synchronously inside your task workspace
  (`project/workspaces/<task_id>/`).
- Output discipline: bounded inline excerpt + the full output written to CAS
  (`full: drop://sha256:…`). Cite the drop, not your memory of it.
- Every run is a receipt (exit code, duration, output hash). Non-zero exits
  are data, not shame.

## container

- Same surface as host-proc, executed inside the ephemeral container.
- The engine (podman or docker) is selectable and probed at admission —
  never hardcode engine commands outside the broker.
- The container filesystem dies with the lease: anything you need afterward
  must be in the workspace or a drop before the lease ends.

## vm-cpu / vm-gpu

- Your channel is the **guest agent over virtio-serial**:
  `guest.run_tests {cmd: [...]}` executes inside the guest and returns
  `{exit_code, stdout, stderr, wall_ms, output_hash}`.
- The agent's `fs.read` / `fs.write` move files; `guest.capture` gives the
  harness a framebuffer image (QMP screendump), `guest.input` sends keys.
- The agent enforces **workspace containment** — paths outside the guest
  workspace are refused, and that refusal is correct.
- Cold guests boot from the pinned golden; wait for the agent
  (`guest.read_state`) before your first command instead of sleeping.

## Rules that hold in every tier

1. **Run through the broker/agent** — a side channel produces no receipt,
   and unreceipted execution is indistinguishable from imagination.
2. **Timeouts are part of the command** — a hung command burns budget;
   prefer tools that accept an explicit timeout and treat timeout as a
   recorded failure with a remedy.
3. **Output goes to drops** — inline excerpts are for reading now; the drop
   is for evidence.
4. **Tests are commands too** — the acceptance's `runner_ref` is a command
   run by a non-worker; make it runnable from a clean state.
