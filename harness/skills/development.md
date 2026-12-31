# Development — the task loop, from view to accepted

This skill is the working procedure for model-driven development inside the
harness: you receive a compiled view, act through tools, and are judged by a
non-worker.

## The loop

1. **Read the view.** It leads with the SOUL directive, then goal,
   constraints, acceptance criteria (with their `runner_ref`), tool hints,
   and a bounded recent-step window. The view is your entire brief — the
   acceptance list is the definition of done.
2. **Survey before writing.** `fs.read` the files the goal touches. Changes
   without reading the current content fail loudly, by design.
3. **Edit with `fs.apply_diff`.** Diffs are exact-context hunks: the removed
   lines must match the file byte-for-byte, at the first occurrence at/after
   the previous hunk's end. Multi-file diffs are rejected — one file per
   call. A failed diff is a normal event: re-read, tighten the context,
   retry.
4. **Run `run.tests` early and often.** The acceptance's runner executes in
   the workspace from a clean state; iterate until it exits as `expected`.
5. **Claim when done** (`update-claim`). The claim is not acceptance — a
   **non-worker runner** re-executes the acceptance from the receipt. Only
   its verdict completes the task.

## Receipts

- Every tool call is receipted (args, exit code, duration, output hash).
- Every mutation is receipted (`mutation.committed`).
- Full outputs live in CAS; the inline copy is an excerpt.
- The budget event (`budget.spent`) is authoritative — when it says
  exhausted, emit a **block** with the reason. Blocks with good reasons are
  successful outcomes.

## Repair discipline

- A parse/schema error in your step output becomes the next observation —
  fix the shape, don't restart the strategy.
- Identical repeated tool calls trigger a no-progress critique: vary the
  approach or claim a block.
- Acceptance failure feeds back as an observation, bounded — fix the code
  the failure points at, not the acceptance.
