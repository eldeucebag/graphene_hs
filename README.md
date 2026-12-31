# Graphene Harness

**A governed substrate for model-driven work.** Graphene Harness gives AI
workers a place to do real tasks where *everything is receipted*: durable
state lives in an append-only event graph, context is a compiled query rather
than a chat window, authority comes from typed edges and policy, and "done"
means a non-worker verifier passed — never the worker's own report.

It ships with a **canonical webapp** (chat, projects, graph views, skills &
souls explorer, artifacts, operations, and agent-mode task launching) and a
**verified execution ladder**: host processes, containers, and KVM virtual
machines — including GPU passthrough under an owner-set policy.

```
you ──► webapp / CLI ──► task spec ──► model worker ──► brokered tools ──► workspace
                              │                                      │
                              ▼                                      ▼
                     compiled context view                receipts in the event graph
                     (soul-led, budgeted)                 (steps, drops, acceptance)
```

## Why it exists

Most agent tooling treats the conversation as the state and the model's
self-report as the result. Graphene Harness inverts both:

- **The ledger is the only truth.** Every fact enters through
  `project/graph/events.jsonl` — append-only, checksummed, replayable. The
  SQLite mirror and content-addressed store (CAS) are projections of it.
- **Context is a query result.** Each step of a task gets a compiled view:
  the tier's soul directive first, then goal, constraints, acceptance, tool
  hints, and a bounded recent-step window.
- **Authority is structural.** What a node may touch comes from grants and
  edge type + policy, not from confidence. Refusals are first-class outcomes.
- **Done is verified by someone else.** Acceptance runs on a separate runner
  node; self-report never completes a task.

## What you get

| Layer | What it is |
|---|---|
| **Durability** | Append-only event log, CAS (`project/blobs/…`), SQLite mirror with FTS, snapshot/replay with byte-identical folds, torn-tail repair |
| **Context compiler** | Soul-led views per tier, asset inclusion (skills/souls), compaction, view hashing |
| **Execution ladder** | `host-proc` → `container` (podman/docker, selectable) → `vm-cpu` → `vm-gpu` (VFIO passthrough, owner VRAM policy) |
| **Governance** | Grants-gated tool broker, budgets (tokens / tool calls / wall-clock), no-progress critiques, blocks as first-class outcomes |
| **Assets** | Versioned skills & souls in the ledger (register → supersedes → rollback), curated memory entries |
| **VM substrate** | Pinned golden images, per-task overlays, virtio-serial guest agent, discovery receipts, T-gated bring-up |
| **Webapp** | The canonical UI — everything the CLI can do, plus chat, projects, graph lenses, explorers, ops, agent mode |

## Quickstart

Requirements: Node ≥ 20. Optional: `qemu-system-*` + KVM (VM tiers),
`podman`/`docker` (container tier), a local OpenAI-compatible endpoint
(model tier).

```sh
# 1. initialize a project (ledger, mirror, CAS, workspaces)
node harness/cli/graphene.js init --project project

# 2. point the model stack at your endpoint (edit config.yaml: models.bindings)
#    or add providers at runtime in the webapp's Settings view

# 3. serve the canonical webapp (default :8067)
node harness/cli/graphene.js serve --project project --port 8067

# 4. prove the substrate: the registered gate suite
node harness/cli/graphene.js test          # 40/40 expected
```

Open `http://localhost:8067`. The landing view is **chat**; the hamburger
drawer holds every other lens.

## The webapp (canonical UI)

- **Chat** — one conversation per session; sessions are root nodes on the
  graph. Markdown, fenced code with highlighting, terminal blocks with their
  own highlighting, per-artifact copy/download, per-message retry.
- **Projects & sessions** — inventory with per-project menus; the drawer's
  *workspaces* tree groups sessions by project.
- **Tasks (agent mode)** — launch real task loops from the browser: goal +
  acceptance command → `TaskLoop` → brokered worker → non-worker acceptance.
  Live step/receipt polling while the loop runs.
- **Graph** — three lenses: *Debug* (the raw inspector + read-only SQL
  console), *Nodes* (the harness graph), *Context* (session-scoped tree:
  tasks → runners → attached skills & souls, with run oversight: soul
  directive, budget spend, steps, receipts).
- **Skills & souls** — explorer/editor over the asset store; edits register
  new versions (supersedes chain), history + rollback included; the root and
  per-tier soul directives are viewable here.
- **Artifacts** — CAS explorer; edits save as new drops (CAS is immutable).
- **Ops** — the CLI through the web: gate suite, snapshots, replay, model
  probes, VM discover/golden/bring-up — as background jobs with streamed logs.
- **Settings** — API providers (add/remove/activate); keys live in 0600
  files outside the ledger, never in events.

## Repository layout

```
harness/          the substrate: graph, context, broker, budgets, tiers, vm,
                  models, assets, souls, web (server + public SPA)
tests/            the registered gate suite (T0.x … T7.x), run by `graphene test`
scripts/          operational helpers: skill seeding, live traces, bakes
docs/             ENGINEERING_LOG.md (milestone log + deviations), WEBAPP.md
SOUL.md           the root constitution — inherited by every tier
config.yaml       model bindings + harness defaults (example values)
```

## Governance in one paragraph

Every node inherits the root constitution (`SOUL.md`) plus its tier's
directive. Five laws bind it: the ledger is the only truth; a node cannot
accept its own work; budgets are hard and exhaustion means a receipted block;
failures are recorded, never hidden; and anything hashed, replayed, or
compared is deterministic. Escalation is an outcome, not an embarrassment.

## Status

40/40 registered gates green. Live-verified lanes include the full task loop
on a local model (acceptance passed via a separate runner node), VM bring-up
on musl and glibc guests with the guest agent round-tripping over
virtio-serial, and GPU passthrough on a 1070 under the owner's policy. The
milestone-by-milestone engineering log and every documented deviation live in
[`docs/ENGINEERING_LOG.md`](docs/ENGINEERING_LOG.md).

## License

MIT — see [LICENSE](LICENSE).
