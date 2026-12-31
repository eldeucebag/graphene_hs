# Graphene Harness

**A workbench where AI models do real jobs — and nobody grades their own homework.**

Point an AI worker at a task ("fix this bug", "write these tests"). The
harness gives it a private workspace, a rulebook, and a small set of
permissions, watches what it does, and only calls the job done when an
independent checker re-runs the tests and passes. Every action leaves a
permanent, replayable record you can audit later.

## The problem this solves

AI coding agents are fast at saying "done". Often they aren't. They edit
files they never read, skip the tests, and report success on faith. And when
something goes wrong, there's usually no trustworthy record of what actually
happened — the chat log is the only trace, and chat logs get summarized,
truncated, and lost.

Graphene Harness changes the defaults:

- **Proof, not promises.** A task is "done" only when a separate test runner
  — a process the worker cannot touch — re-runs the acceptance criteria and
  passes. The worker's own report never counts.
- **A complete paper trail.** Every action (file read, edit, command,
  decision) is appended to an immutable log, like git history but for
  everything the worker does. You can replay any session step by step.
- **Small permissions, small budgets.** The worker gets only the tools you
  grant it (read a file, apply a patch, run tests), only inside its own
  workspace folder, only within a budget of tokens, calls and time. When the
  budget runs out it stops and reports — it doesn't improvise.
- **You can watch it work.** A built-in web app shows live chat, task
  graphs, what the worker did step by step, and the receipts.

## What a session looks like

1. You open the web app and start a chat or launch a task — say, "fix the
   off-by-one in `total()` so `test_sum.py` passes" — and you provide the
   acceptance command the independent checker will run.
2. The harness compiles a **briefing** for the model: its rulebook, the
   goal, constraints, the tools it may use, and a short window of what it
   did most recently.
3. The model works inside a workspace folder: reads files, applies patches,
   runs tests. Every action is recorded and budgeted.
4. When the model claims done, an **independent runner** re-runs the
   acceptance command. Pass → the task closes with a receipt. Fail → the
   failure goes back to the model as feedback and it tries again.
5. You can replay all of it later — in the web app's graph views, or by
   replaying the log.

## Where the work runs

From lightest to heaviest:

- **Your machine directly** — fastest, for trusted tasks.
- **A container** (Podman or Docker) — the workspace disappears when the
  task ends.
- **A virtual machine** (QEMU/KVM) — a fresh copy of a pinned golden image
  per task; the model's writes go into a throwaway overlay.
- **A VM with a GPU passed through** — for work that needs a real graphics
  card, gated by a policy you set (e.g. only cards with more than 12 GiB of
  video memory).

## The web app

Everything the command line can do, plus:

- **Chat** — talk to the model; sessions are saved as nodes in the task
  graph.
- **Tasks** — launch and watch agent runs live: steps, tool calls,
  receipts, budget spend.
- **Graph views** — a debug view (raw log + SQL console), a whole-graph
  view, and a per-session tree showing tasks, checkers, and the
  instruction documents attached to each run.
- **Skills & souls** — browse and edit the instruction documents workers
  receive; edits create new versions and old versions can be restored.
- **Artifacts** — a browser for stored content (outputs, patches, files).
- **Ops** — run test suites, rebuild indexes, probe models, build VM
  images — from the browser, as background jobs.
- **Settings** — manage API providers (keys stay in protected files, never
  in the log).

## Getting started

You need Node.js 20 or newer. Optionally: QEMU/KVM for virtual machines,
Podman or Docker for containers, and any OpenAI-compatible API endpoint for
the model.

```sh
# 1. create a project (the log, its indexes, and workspace folders)
node harness/cli/graphene.js init --project project

# 2. point the harness at your model endpoint
#    (edit config.yaml, or add providers in the web app's Settings view)

# 3. start the web app (default port 8067)
node harness/cli/graphene.js serve --project project --port 8067

# 4. check the harness itself: its built-in test suite
node harness/cli/graphene.js test          # 40/40 expected
```

Open `http://localhost:8067`. The landing view is **chat**; the menu button
(top left) holds everything else.

## The vocabulary, in plain words

The repo uses a few unusual names. Here's the translation:

| Term | What it means |
|---|---|
| **soul** | the rulebook document a worker starts with (one per execution environment) |
| **skill** | a how-to document attached to a task (e.g. "how to use the diff tool") |
| **drop** | a stored piece of content (a message, a patch, an output), saved once and referenced by its hash |
| **receipt** | a recorded proof of an action: what ran, when, and what came of it |
| **ledger / log** | the append-only record of everything that happened |
| **workspace** | the one folder a worker is allowed to write in |
| **acceptance** | the command an independent checker runs to decide if the work passes |

## Repository map

```
harness/   the harness itself: the log, briefing compiler, tool gateway,
           budgets, execution environments, models, web app
tests/     the built-in test suite (40 gates), run by `graphene test`
scripts/   helpers: seeding skills, live traces, VM image bakes
docs/      ENGINEERING_LOG.md (milestone log + design deviations), WEBAPP.md
SOUL.md    the root rulebook every worker inherits
config.yaml  model endpoints + harness defaults (example values)
```

## Model serving policy

PolyStrata (`strata-poly`, :8080) is the only inference stack for this fleet.
llama.cpp — the K0B0L `llama-server` router on :11434, OpenAI-compatible — is
the **optional backup** for models `strata-poly` cannot run: add it as a
binding in `config.yaml` (or a provider in the webapp's Settings) and the
router, task loops, and chat follow the same rules. **Ollama is never used**;
the :11434 endpoint is llama-server, not an ollama daemon.

## Status

40/40 built-in gates green. Verified live: full task loops on a local model
(acceptance passed via a separate runner), virtual-machine bring-up on two
guest types with the guest agent round-tripping, and GPU passthrough under
the owner's policy. The milestone-by-milestone engineering log and every
documented design deviation live in
[`docs/ENGINEERING_LOG.md`](docs/ENGINEERING_LOG.md).

## License

MIT — see [LICENSE](LICENSE).
