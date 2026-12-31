# Vibe-coding completion plan

Ordered steps from the 2026-12-31 harness review ("fully self-guided
vibe-coding harness with reports in the user-facing context and steering
injected from there"). Execute in order; each step ends with the gate suite
green and a targeted live check where the step is observable.

## 1. [DONE] Wire decomposition (plan → task tree)

The `decompose` step variant exists but is answered with "spawn gating not
wired". Make it real:

- `decompose` payload `{tasks: [{goal, acceptance_cmd?}]}` → loop emits
  `task.decomposed` (additive grammar kind) with child ids/specs and returns
  `{done: false, reason: 'decomposed', children}`.
- The server job wrapper spawns each child as its own task job (same launch
  path), depth-capped by the parent budget's `spawn_depth`.
- Children inherit the parent's session channel so reports land in one chat.

Exit: a decomposing run produces child tasks visible in the task list and
reports in the linked chat.

## 2. [DONE] Auto-review on done (proposal-only learning)

On `done`, the loop spawns a Review node and proposes a `skill.create`
distilled from the run (procedure that passed, pitfalls seen, commands),
citing the acceptance receipts as evidence. Curation stays human:

- new `GET /api/proposals` + a "pending proposals" section in the Skills view
  with publish / reject buttons (publish carries the proposal's first
  evidence ref — the gate's requirement).

Exit: a done run leaves a proposal; publishing it from the UI yields a
versioned skill.

## 3. [DONE] Rich end-of-run report

Milestone one-liners become a readable report on `done` / `blocked`:

- goal, status, step count, tool calls used (name → ok), acceptance results
  with exit codes, budget spend, workspace path, transcript drop ref.
- blocked reports include the last failing acceptance's output excerpt.

Exit: chat shows a multi-line report, not a ticker line.

## 4. [DONE] Visual-artifact automation

On `done`, scan the workspace for image artifacts (`*.png/jpg/jpeg/gif/svg/
webp`), store each as a CAS drop, and reference them in the report — "show
me" becomes automatic for anything visual the worker produced, tier-agnostic.

Exit: a run that leaves a PNG in its workspace reports the drop ref.

## 5. [DONE] Stall watchdog

Wrap each `generate` call in a stall window (`spec.stall_ms`, default 240s):
a model call that exceeds it blocks the run with a receipted reason and a
chat report instead of burning wall budget silently.

Exit: a hung model call ends the run blocked with a report.

## 6. [DONE] Worker binding knob (owner decision surfaced)

Config gains `models.worker_binding` (optional binding id). Task loops use
it when set, falling back to the default binding — the owner can point the
worker tier at a stronger model without touching chat's default.

Exit: launching with `worker_binding` set routes task steps through that
binding (visible in step receipts' `binding_id`).
