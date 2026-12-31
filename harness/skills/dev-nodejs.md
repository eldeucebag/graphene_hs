# Node.js development in the harness

Working procedure for Node.js tasks: prototype, debug, and visually verify
through a VM when the change touches anything a human sees.

## Prototype

1. Single-file scripts first; promote to a package only when the task needs
   one. `node --input-type=module` for throwaway ESM checks.
2. Write the failing test first (`node --test`), then the implementation.
3. Zero-dependency where possible; every dep is install time and audit
   surface in a receipted run.
4. ESM by default (`"type": "module"`); CommonJS only when interop demands.

## Debug

1. Reproduce with the smallest `node --test --test-name-pattern <name>` that
   fails; keep it green before widening.
2. `node --stack-trace-limit=50` for deep recursion; read the first frame
   you own, not the first frame the runtime owns.
3. For async state bugs, add awaits/ordering asserts rather than sleeps;
   sleeps make acceptance flaky and receipts untrustworthy.
4. No `console.log` left in claimed code; no swallowed rejections
   (`.catch(() => {})` hides the bug you are chasing).

## Visual verification via VM

When the task changes rendering, CLI output shape, or anything a user sees:

1. Run the work in a `vm-cpu` (or `vm-gpu`) tier so the host stays clean.
2. Install only what the acceptance needs, run, capture stdout/stderr and
   (for UI) a screenshot via the guest capture path; attach both as drops.
3. Compare captured output against the acceptance's expected shape; a diff
   you cannot see is a diff you cannot claim.
4. Receipt the capture: the run is not done until the visual artifact exists.

## Pitfalls

- Node-version drift between host and guest: state the version in the spec's
  constraints when behaviour depends on it (`node --version` in the receipt).
- ESM/CJS mismatch breaks `require` of your own module; keep one module
  system per package.
- `--test` runner discovery follows filename patterns; name test files so
  the runner finds them.
