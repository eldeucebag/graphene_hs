# Rust development in the harness

Working procedure for Rust tasks: prototype, debug, and visually verify
through a VM when the change touches anything a human sees.

## Prototype

1. Scaffold minimally: `cargo init --lib` (or `--bin`) inside the workspace;
   keep the first crate tiny — one module, one test.
2. Write the failing test first (`cargo test`), then the implementation.
3. Prefer `cargo check --message-format=short` for fast iteration; reserve
   `cargo build`/`cargo test` for acceptance-shaped moments.
4. Keep dependencies to std where possible; every dep is attack surface and
   build time in a receipted run.

## Debug

1. Reproduce with the smallest `cargo test -- --exact <name>` that fails.
2. Read the compiler first: rustc errors are usually the fix, not an obstacle.
3. For logic bugs, add `#[test]` cases that bracket the boundary; use
   `dbg!`/`eprintln!` sparingly and remove them before claiming.
4. Never paper over a borrow/panic with `.unwrap()` chains in library code;
   surface `Result` and let acceptance judge it.

## Visual verification via VM

When the task changes rendering, CLI output shape, or anything a user sees:

1. Run the work in a `vm-cpu` (or `vm-gpu`) tier so the host stays clean.
2. Build in-guest, run the binary, capture stdout/stderr and (for UI) a
   screenshot via the guest's capture path; attach both as drops.
3. Compare captured output against the expected shape from the acceptance
   criterion; a diff you cannot see is a diff you cannot claim.
4. Receipt the capture: the run is not done until the visual artifact exists.

## Pitfalls

- `cargo test` inside a container without a Rust toolchain image fails at
  step one — check the tier's toolchain before scaffolding.
- Lockfile drift: commit `Cargo.lock` for binaries, not for libs.
- Async runtime choice (tokio vs smol) changes acceptance timing; state it in
  the spec's constraints if it matters.
