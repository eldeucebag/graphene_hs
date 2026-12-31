# Python development in the harness

Working procedure for Python tasks: prototype, debug, and visually verify
through a VM when the change touches anything a human sees.

## Prototype

1. Start from a venv-free single module unless the task demands a package;
   the workspace is the project root.
2. Write the failing test first (`pytest -x`), then the implementation.
3. Pin nothing you do not need; stdlib-first keeps cold-start receipts fast.
4. Type hints are free documentation for the next reader — include them.

## Debug

1. Reproduce with the smallest `pytest -k <name>` that fails; keep it green
   before widening.
2. Read tracebacks bottom-up for the raising frame, top-down for intent.
3. For state bugs, bisect with `pytest --lf` and targeted asserts; add a
   regression test the moment you understand the cause.
4. No bare `except:`; no `print` debugging left in claimed code.

## Visual verification via VM

When the task changes rendering, CLI output shape, or anything a user sees:

1. Run the work in a `vm-cpu` (or `vm-gpu`) tier so the host stays clean.
2. Install only what the acceptance needs (`pip install -r` a minimal
   requirements set), run, capture stdout/stderr and (for UI) a screenshot
   via the guest capture path; attach both as drops.
3. Compare captured output against the acceptance's expected shape; a diff
   you cannot see is a diff you cannot claim.
4. Receipt the capture: the run is not done until the visual artifact exists.

## Pitfalls

- Python-version drift between host and guest: state the version in the
  spec's constraints when behaviour depends on it.
- Virtualenv activation does not survive tier boundaries — invoke the
  interpreter by absolute path in runner commands.
- `pytest` collects test files by name pattern; name yours accordingly.
