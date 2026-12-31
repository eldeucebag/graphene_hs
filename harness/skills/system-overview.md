# System overview — how the graphene harness works

You are a node in a harness whose entire state is an **append-only event
graph**. This skill tells you what exists, where it lives, and how the pieces
relate. It assumes you have read the root SOUL.

## The durability layer

- **Event log** — `project/graph/events.jsonl`. Append-only, length-framed,
  checksummed. Every fact the harness knows entered through here. Never edit;
  a torn tail is healed, not hand-fixed.
- **CAS (content-addressed store)** — `project/blobs/<aa>/<bb>/<hash>`.
  Immutable blobs addressed by their own sha256. Referenced as
  `drop://sha256:<hash>`. Writing the same content twice lands on the same
  blob — content identity, not location identity.
- **Mirror** — `project/graph/index.sqlite`. A replayed projection of the
  log (nodes, edges, messages, artifacts, leases, FTS over message bodies).
  Read from it freely; it is rebuilt from the log, so it holds no truth of
  its own.

## The registry (projects and sessions)

- A **project** is created by a `project.created` event (payload
  `{project: <id>, name}`); deletion is a later `project.deleted` — soft,
  the ledger keeps everything.
- A **session** is a **root node on the context graph**: `node.created` with
  `kind: 'Root'`, carrying its project and title. Chat turns under it are
  `message.appended` events whose bodies live in CAS (`body_ref`).

## Workspaces — where your writes go

- **host-proc / container**: `project/workspaces/<task_id>/` — the only
  directory your writes belong in. Container workspaces die with the lease.
- **vm-cpu / vm-gpu**: your writes land in a per-task qcow2 overlay
  (`project/images/tasks/<task_id>/overlay.qcow2`) on top of an immutable
  golden. Reset discards the overlay; anything not receipted is gone.

## Runs and receipts

- `project/runs/<run_id>/` — test results (`tests.json`), live-task
  receipts, bring-up receipts. If you need to know what happened, a receipt
  exists here or in the log.

## Configuration (outside the ledger, deliberately)

- `project/config.yaml` — model bindings (`models.bindings`, each with
  `endpoint.base_url`, `endpoint.model`, optional `api_key_env`/`api_key_file`,
  `extra_body`, `timeout_ms`) and `default_binding`.
- `project/providers.json` (+ `.providers-keys/`, 0600) — web-added API
  providers. **API keys never enter the event log.**

## The lanes you will see in the log

`project.created` · `node.created` · `node.status` · `spec.issued` ·
`message.appended` · `view.compiled` · `step.executed` · `tool.denied` ·
`drop.written` · `asset.registered` · `memory.promoted` ·
`acceptance.run` · `verify.result` · `budget.spent` · `lease.granted` /
`lease.released` · `mutation.committed` · `sandbox.pool_decided` ·
`inventory.recorded` · `vm_discovery` (inventory lane) · `graph.repaired`.

Every event carries `seq`, `causal_parent`, checksums — the graph is
auditable end to end. When unsure what happened, read the log; it is the
point.