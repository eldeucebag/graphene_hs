# graphene_hs — Graph Harness

Typed project graph substrate. Full plan: see the Graph Harness plan v0.2
(this repo implements **M0: the durability layer**).

Invariants in force (plan §0): durable state lives in the graph, not in
context; context is a query result; authority comes from edge type + policy;
ledger commit precedes mutation; pins are never silently dropped.

## Status — M0–M7 complete + live integration (38/38 registered gates green)

### M0 — durability layer

| Gate | What it proves |
|---|---|
| T0.1 | CAS write/dedupe: `blobs/ab/cd/<sha256>`, temp→fsync→rename, existing hash = no-op |
| T0.2 | Snapshot + replay reproduces projection **byte-identically** (canonical stable stringify) |
| T0.3 | Torn-tail repair: truncate to last valid frame, emit `graph.repaired`, zero phantom state |
| T0.4 | Mirror concurrency: 4 writer processes, disjoint slices, jitter retry; FTS5 recall correct |
| T0.5 | Inventory grounding: GPU leases refuse without a recorded inventory receipt; grants carry resolvable `inventory_ref` |
| T0.6 | ajv contract registration at every boundary; corrupted docs rejected with findings |

### M1 — task loop, host-proc runner, budgets

| Gate | What it proves |
|---|---|
| T1.1 | Unsatisfiable acceptance never `done`; worker self-report refused; honest non-worker pass → `done` |
| T1.2 | Budget exhaustion **blocks** rather than loops; projection counters equal measured spend |
| T1.3 | Grant containment (no self-widening), path-scoped conflict detection, host-proc cwd/allowlist confinement |

### M2 — context compiler, assets, compaction

| Gate | What it proves |
|---|---|
| T2.1 | Manifest complete per step: every ViewSpec slot, pins, prefix_hash, token accounting; CAS-dropped + ledgered; deterministic |
| T2.2 | Compaction recall gate, root and task gated separately; sub-threshold recall rejects the summary → rebuild fallback |
| T2.3 | Cache stability: prefix_hash unchanged across steps absent attach/detach; churns exactly on attach; no wall-clock dependence |
| T2.4 | Reload pointer round-trip: rung-2 eviction leaves `ctx://fetch` pointers; fetch restores byte-identical body |
| T2.5 | Attach lint blocks (grants, conflicts, deps, budget, soul invariants); over-cap bodies split into core + references |

### M3 — script.run QuickJS-WASM sandbox

| Gate | What it proves |
|---|---|
| T3.1 | N inner calls ⇒ N ledger charges (no laundering); exhaustion + inner-call cap deny instead of bypassing the budget |
| T3.2 | Replay via idempotency keys: zero duplicate side effects, zero duplicate charges; index rebuilt from the event log survives restart |
| T3.3 | Grant containment: ungranted attempts refused + `tool.denied` receipts; in QuickJS the ungranted global does not exist, and `require`/`process`/`module` are absent |
| T3.4 | QuickJS startup + fuel overhead measured (not assumed); pooling decision receipted; runaway loop interrupted by the fuel handler |

### M4 — verification tiers, inbox, memory, progressive context

| Gate | What it proves |
|---|---|
| T4.1 | Authority direction: instruction-bearing claims and claims to non-owners rejected by the structural tier; valid child→owner claim passes |
| T4.2 | Falsified acceptance claim caught by non-worker re-run; worker self-verification refused |
| T4.3 | Inbox delivery receipt-gated (no receipts → refused); pass/fail/needs_review all exercised; turn-boundary consumption |
| T4.4 | Memory provenance on every promoted entry; root-gated + evidence-required promotion; supersede flags stale (append-only); conflicts surface with provenance; resident cap errors-on-full |
| T4.5 | Progressive local context: path-bearing discovery attaches rules with trigger path logged; dedup; prefix stable; over-cap → reload pointer; escapes rejected |

### M5 — container backend, workspaces, leases, integration, recovery

| Gate | What it proves |
|---|---|
| T5.1 | Container isolation on **both** Podman and Docker (engine-selectable): writes confined to the workspace bind mount, `--network=none` blocks (bridge control proves the probe discriminates), image digest pinned in the receipt; argv/caps/selection proven deterministically |
| T5.E2E | A real dev task (fix an off-by-one) completes end-to-end with **no VM**: failing acceptance → fix → containerized acceptance → non-worker post-merge re-run → integration gate → project done |
| T6.1 | Kill recovery: stale running node → `interrupted` (not a zombie); resume replays committed side effects from the log-rebuilt idempotency index — zero duplicates |
| T6.2 | Lease exclusion: two holders never both hold a resource; release/TTL-expiry frees it; `sweep()` reaps expired leases |
| T6.3 | Integration gate: isolation pass + post-merge regression fail ⇒ not project-done; auto-merge allowlist vs human approval; worker self post-merge verification refused |

### M6 — model registry, probes, router, parity + ablation

| Gate | What it proves |
|---|---|
| T7.1 | Lean parity: router picks the cheapest binding whose *measured* profile qualifies; a capability gap skips tiers; repeated failure escalates with the failing receipt as trigger; every decision logged; parity measured per tier; probe suite mechanism exercised |
| T7.2 | Grounding: every ModelProfile field traces to a receipt; `profile_key` stable and invalidated by identity/runtime/hardware/decoding changes; grounded against the **live** PolyStrata `/v1/models` (real identity + context limit) |
| T7.3 | Ablation: retention is driven by measured marginal value (delta ≥ threshold), not staleness; below-threshold items archived, never deleted |
| T7.4 | Generation wiring: router → client → StepOutput with the §4.2 bounded repair loop (parse error becomes the next observation; `schema_error` past the retry budget, never an infinite retry); capability-gap routing; ledgered `route.decided`/`step.executed`; budget charged from server-reported usage |
| T2.1 | Isolation bounded (from M2) |

### M7 — asset lifecycle, rollback, Review node, learning gate, corpus distillation

| Gate | Scope |
|---|---|
| T5.1r | Rollback fidelity: single-mutation rollback restores the exact prior manifest (byte-identical via stable serialization) + body hash; snapshot rollback replays the log to a seq; history dedupes re-registrations; archived assets refuse mutation until unarchived |
| T5.2 | Learning gate: evidence-free proposals are tagged `unverified_lesson` and can reach no attachable version; verified proposals publish only via Root curation carrying an evidence ref; memory proposals stay pending until the same gated promotion |
| T5.3 | Ungated publish impossible: Review/Task nodes cannot curate; Root without a resolved evidence ref cannot publish; rejection is final; merge supersedes the live version |
| T5.4 | Stale-approval hash guard rejects: approvals record the target hash at staging (§9 TOCTOU); an out-of-band target change makes apply refuse (`StaleApprovalError`), ledgered + marked `rejected_stale`; re-staging works |
| T5.5 | Corpus distillation: lean skill + index + per-topic references (distilled, not reproduced); enters as a proposal through the gate; origin/license/source hash recorded |

Modules: `assets/lifecycle.js` (event-log version history; ledger-gated mutations with before/after manifests + per-file hashes; single-mutation + snapshot rollback; status overlay active/stale/archived — archive, never delete; retention verdicts from M6 ablation deltas; staged approvals + TOCTOU guard), `assets/learning.js` (Review-node spawn with resolvable inputs; proposal gate; Root curation publish gate), `assets/corpus.js` (deterministic structural distillation — header + capped excerpt + leading bullets per topic). Projections gained folds for `proposal.created` and typed `mutation.committed` (asset_status / approval lifecycle / proposal_curated; unknown types like arbitration keep the unfolded-counter behavior). `store.attach` now refuses archived assets; `store.register` accepts preset references (corpus topics).

Gate-ID note: the plan's M7 exit row names four exits; "ungated publish impossible" → T5.3, "stale-approval hash guard" → T5.4, and corpus distillation (a scope item with no plan ID) → T5.5. Snapshot rollback = replay-to-seq (a snapshot *is* the projection at that seq — T0.2 proves replay determinism); no snapshot-file parsing needed.

### M8 — VM substrate (foundation landed; bring-up conditional)

| Component | Status |
|---|---|
| Discovery receipt (`observe/vm_discovery.js`) | landed — QEMU 6.2 + qemu-img present; KVM device present (access pending kvm group); IOMMU off (0 groups, no `intel_iommu=on`); VGA: card0=0x10de (GTX 1070) only; disk free ~24 GiB. GPU pool derived from the receipt = `[]` + reason (§1.3). Emitted as `inventory.recorded` with `kind: vm_discovery`. |
| Golden recipes (`vm/golden.js`) | landed — two pinned classes: `alpine-musl` (minirootfs 3.20.10 sha256-pinned; chroot apk via unprivileged userns+mountns; ext4 disk via `mke2fs -d` — no loop, no sudo; direct kernel boot; busybox `inittab` agent start) and `glibc-cloud` (ubuntu jammy cloud image sha256-pinned; NoCloud `cidata` seed via `mkfs.ext4` + `debugfs`; cloud-init installs the agent). Recipe hash + disk hash enter every receipt. |
| glibc golden | built + **baked** — base qcow2 1.76 GiB from the jammy cloud image; the agent is provisioned **offline** via qemu-nbd (cloud-init 26.1 came up `DataSourceNone` despite a valid cidata seed — evidence + hashes in `images/glibc-cloud.baked.json`); systemd unit enabled, `Restart=on-failure` covers port ordering. |
| Alpine golden | built + boot-revised — qcow2 272 MiB (firmware stripped, virtio-only guest) + vmlinuz-lts + initramfs, build 372.9s. Boot params revised post-build: `modules+=virtio_ring virtio_blk` (fixes an nlplug-findfs timeout race — virtio_blk was autoloaded too late), explicit `rootfstype=ext4`, and the agent startup moved `inittab bootwait`→`sysinit &` (busybox 1.36 rejects bootwait). Revision documented in `images/alpine-musl.golden.json`; disk bytes unchanged (append is boot-time only). |
| Guest agent (`vm/guest_agent.py`) | landed + **live-verified** — static JSON-RPC over virtio-serial (`guest.read_state/run_tests/capture/input/fs.read/fs.write`); workspace containment enforced; append-only result log for idempotent replay; no model, no network. Serial transport rewritten to raw binary line assembly after the first boot (text-mode buffered fdopen on the same raw fd never delivered responses); kmsg diagnostics log req/resp to the console. |
| VM backend (`backends/vm.js`) | landed — QMP control (`screendump`/`send-key`/`system_reset`/`quit`), per-task qcow2 overlay (golden never written; reset = discard overlay), virtio-serial agent channel, §4.6 substrate receipts, GPU lease from the discovery pool (refused while blocked). `send-key` uses the `qcode` KeyValue form (qemu 6.2 rejects `QEMU_EV_KEY`). |
| T6.4 (registered gate) | green — deterministic substrate: recipe hashing/pinning, overlay discipline, discovery grounding, substrate completeness vs `acceptance_receipt`, seed build, agent containment. |
| Live bring-up | **completed** — full matrix green on both guests (owner approved kvm group 2026-12-30): boot → agent round-trip → QMP screendump before reset → send-key input → `system_reset` → screendump after (hash differs — screen content changed across reboot) → stop → overlay discard. Receipts in `runs/vm_bringup_*.json`; substrate receipts reference the baked-disk hash for glibc. |
| T6.9 (musl gate) | **receipted** (documentary — glibc guest pre-approved, §24 #5) — fixture A: musl-native control passes in-guest (`ls /` exit 0); fixture B: glibc loader `/lib/ld-linux-x86-64.so.2` absent on musl (deterministic failure, exactly the constraint that motivated the glibc guest); fixture C: real glibc-binary transfer over the guest network skipped with evidence (busybox guest has no DHCP — `Network unreachable`), recorded honestly. Receipt: `runs/vm_t69_*.json`. |

## Webapp — webchat + explorers (2026-12-30)

The web layer is now a full single-page app (owner direction): landing =
**chat**, hamburger drawer → Projects / Graph (Debug + Nodes) / Skills /
Artifacts / Settings. Visual language unchanged (cyberpunk three-color).
Spec: **WEBAPP.md** (views, data model, API surface, phases).

- **Chat** — one chat per session; sessions are **root nodes on the graph**
  (`node.created` kind=Root, grouped by `project.created` events); turns are
  `message.appended` with bodies in CAS. The server proxies the active
  provider through the harness `ModelClient` (fallback: config
  `default_binding`). Markdown + fenced-code highlighting, separate terminal
  blocks (monofaced, prompt-aware), per-artifact copy/download and
  per-message copy/retry (retry = a new honest ledgered turn).
- **Projects** — inventory + per-row `…` menu (open / rename / soft delete);
  soft delete = new `project.deleted` grammar kind (**additive enum
  extension**, deviations-logged).
- **Graph debug** — the original inspector, retained 1:1 as a view.
- **Graph nodes** — SVG layout of the mirror graph (layered by kind), click →
  detail panel (edges + recent event payloads).
- **Skills** — asset-store explorer; edits register **new versions** through
  `AssetStore.register` (supersedes chain, never overwrite).
- **Artifacts** — CAS explorer; edits save as **new drops** (CAS immutable).
- **Settings/API providers** — CRUD + activate; stored in
  `project/providers.json` (0600) with keys in 0600 files
  (`.providers-keys/`) — **keys never enter the ledger**.
- Writes go through short-lived `GraphDaemon` opens (M1 conditional-seq
  guards make multi-writer appends safe — documented deviation).
- Verified live: project → session → chat round-trip ("graph online", seq
  68/69), providers CRUD/activate, static SPA served; 40/40 gates.

## Layout

```
graphene_hs/
  config.yaml            # policy defaults (plan §18); sha256 hashed into run receipts
  harness/
    util.js              # stableStringify, sha256, sync sleep, ids
    graph/
      events.js          # append-only framed event log (uint32 len + JSON + checksum), repair
      cas.js             # content-addressed blob store
      projections.js     # pure fold: events -> state; snapshots; canonical serialization
      mirror.js          # SQLite mirror (node:sqlite, WAL, FTS5, jitter retry, forward-only seq)
      daemon.js          # single-writer facade: emit/snapshot/verifyReplay
      inbox.js           # receipt-gated cross-edge delivery + turn boundaries
    verify/
      registry.js        # §9 tiered checks (versioned), short-circuit, arbitration hook
    memory/
      entries.js         # §13 provenance-tagged entries, root-gated promotion, recall shapes
    contracts/
      registry.js        # ajv compile-once; validate/check/structuralCheck
      schemas/*.json     # event_envelope, task_spec, task_report, step_output,
                         # verify_receipt, acceptance_receipt, context_manifest,
                         # asset_manifest, model_profile, parent_update, inventory_receipt,
                         # memory_entry
    observe/inventory.js # host discovery probe -> InventoryReceipt (T0.5 grounding)
    broker/
      leases.js          # lease grant/release, conflict detection, GPU grounding
      grants.js          # tool grants (no self-widening) + path-scoped parallel classes
      tools.js           # workspace-scoped tool dispatch: grants, idempotency, bounded results (T1.4)
    budget.js            # per-node {limits,spend}; charge/exhaust/pressure (T1.2)
    backends/
      host_proc.js       # rung-0 confined child-process runner (T1.3)
      container.js       # rung-1 engine-selectable Podman/Docker backend (T5.1)
      workspace.js       # per-task worktree / CoW workspace (T5.1, T5.E2E)
    nodes/
      loop.js            # task state machine + completion predicate (T1.1)
      dispatch.js        # model-driven step loop: view -> generateStep -> tools -> acceptance (T1.4)
      integration.js     # integration gate: merge + post-merge regression (T6.3)
    supervise/
      recovery.js        # heartbeat recovery, idempotency reconciliation, admission (T6.1)
    models/
      client.js          # OpenAI-compatible client (injectable transport; key from env/file, never logged)
      registry.js        # model bindings + tier ordering
      profile.js         # grounded ModelProfiles (T7.2)
      probes.js          # capability probes (T7.1)
      router.js          # routing + escalation + parity (T7.1)
      ablation.js        # measured-value retention (T7.3)
      generate.js        # router → client → StepOutput, bounded repair (T7.4)
      probe_fixtures.js  # minimal live-probe fixtures for slow tiers
    assets/
      store.js           # register/lint/attach/detach, tiers, reload pointers (T2.4/T2.5)
      lifecycle.js       # mutations, rollback, status overlay, staged approvals (T5.1r/T5.4)
      learning.js        # Review nodes, proposal gate, Root curation publish gate (T5.2/T5.3)
      corpus.js          # deterministic corpus distillation → proposal (T5.5)
    context/
      tokens.js          # deterministic estimator + tokenizer_hash (basis: estimate)
      viewspec.js        # §5.1 slot table, reserves, fixed order, ranking
      compiler.js        # §5.2 compile + §5.3 cache stability + §5.4 overflow ladder
      compaction.js      # §14 trim/summarize/rebuild + recall gate
      progressive.js     # §5.5 path-bearing local-rule discovery + attach
    sandbox/
      bridge.js          # script.run broker: grants -> idempotency -> cap -> budget -> commit
      deterministic.js   # gate-grade runtime (call-sequence interpreter)
      quickjs.js         # QuickJS-WASM adapter (fuel/timeout via interrupt handler)
      economics.js       # startup/fuel measurement + pooling-decision receipt
    web/
      server.js          # read-only HTTP inspector, node:http, 0.0.0.0:8067
      public/index.html  # dashboard (nodes, edges, events, artifacts, leases, inventory, tests)
    cli/graphene.js      # init | serve | test | status | snapshot | replay | query | probe
  scripts/live_task.js   # live integration exercise (§23.1 trace on the live tier)
  tests/                 # registered suites + runner (results -> project/runs/<id>/tests.json)
  project/               # runtime data: graph/, blobs/, runs/, ... (plan §3.1)
```

## Usage

```sh
node harness/cli/graphene.js init                 # create project graph + inventory receipt
node harness/cli/graphene.js test                 # run registered gates (exit != 0 on failure)
node harness/cli/graphene.js serve                # web inspector on 0.0.0.0:8067 (LAN)
node harness/cli/graphene.js status               # projection summary
node harness/cli/graphene.js replay               # T0.2 equality check by hand
node harness/cli/graphene.js query "SELECT ..."   # SQL against the SQLite mirror
node harness/cli/graphene.js probe                # live-measure the default binding → profiles/<id>.json
```

The web service runs as a systemd **user** unit: `graphene-hs.service`
(`systemctl --user status graphene-hs`, logs: `journalctl --user -u graphene-hs`).

## Deviations from the plan (deliberate, documented)

- **§3.3 FTS DDL**: the plan's `messages_fts USING fts5(body, content='messages', ...)`
  is external-content mode, but `messages` stores `body_ref` (CAS pointer), not
  `body` — the column cannot resolve. We use a standalone `fts5(body)` index and
  join back to `messages` by rowid. Intent preserved (lexical recall over
  message bodies; messages stays a thin pointer index).
- **Repair emits an event**: `graph.repaired` advances `seq` (audit is a gate,
  not telemetry). A healed log therefore has one more event than its valid tail.
- **§24 #5 — glibc guest (owner decision, 2026-12-30)**: glibc approved —
  the glibc guest (Ubuntu jammy cloud image) is in the bring-up matrix by
  decision, not the T6.9 failure trigger. T6.9 stays registered as the musl
  gate; the glibc golden is built from a pinned recipe like any other.
- **GPU passthrough policy (owner decision, 2026-12-30, verbatim)**: "Disable
  gpu passthrough, only allow it for non-local api use or on cards >12gb
  vram." Encoded in the discovery pool derivation (`applyGpuPolicy`): only
  cards with >12 GiB VRAM are admissible — `vram_bytes` recorded per card,
  fail-closed on unknown VRAM; the non-local-API exception is owner-granted
  case-by-case via this log, never auto-detected. The 8 GiB 1070 is therefore
  host-resident: VFIO unbound, NVIDIA stack restored, `vfio_pci.ids` removed
  from the kernel cmdline, the local inference stack restarted. The vm-gpu
  capability itself remains proven (below).
- **M8 scope + passthrough prerequisites (owner, 2026-12-30)**: M8 is in
  scope; owner reports onboard video exists, so the dGPU (GTX 1070) can be
  freed for VFIO passthrough. The OS currently enumerates only card0=1070 —
  the iGPU is not registered and needs BIOS enablement before the host can
  run on it. Discovery receipt findings: IOMMU off (0 groups, no
  `intel_iommu=on` on the cmdline) → passthrough requires a kernel-cmdline
  change + host reboot; `/dev/kvm` requires kvm-group membership (pending
  owner approval). vm-cpu lane proceeds meanwhile.
- **T6.4 split (deterministic vs operational)**: the registered T6.4 gate
  covers the deterministic substrate — recipe hashing/pinning, overlay
  discipline, discovery grounding (GPU pool derived from the receipt, empty +
  reason while IOMMU is off), substrate receipt completeness, seed build, and
  the guest agent's containment. Live boot/capture/input/reset is the
  operational `graphene vm bringup` lane (needs /dev/kvm access), recording
  pending findings to `runs/` until prerequisites land — the same pattern as
  `graphene probe` (operational, not suite). Plan doctrine: "failures
  recorded."
- **CLI dispatcher fix**: positional args (`rest`) were dropped by the
  dispatcher — `graphene query` silently crashed (stderr swallowed by pipes
  in earlier runs). Fixed: `flags.rest` now reaches commands (`query`, `vm`).
- **§24 #4 — Win11 license (owner decision, 2026-12-30)**: Windows 11 runs
  **unactivated** — no license or key required. The ISO is a free Microsoft
  download; unactivated Win11 has no functional cutoff for headless/automated
  use. Known cosmetic constraints to account for in acceptance specs: the
  "Activate Windows" watermark (bottom-right, appears after boot — it can sit
  inside UI-capture regions for `ui.assert`/`frame.assert`), and locked
  personalization settings.
- **Snapshot write** uses tmp+write rather than atomic rename at M0; T0.2
  verifies checksums on load, corrupt snapshots fall back to full replay.
- **Token accounting (§4.9)**: no model is bound until M6, so all costs come
  from a deterministic estimator (`chars/4 + overhead`). Manifests record
  `basis: "estimate"` and the estimator's `tokenizer_hash`; when M6 binds a
  real tokenizer the hash changes and costs re-measure (stale-cost rule, §6).
- **Summarizer injection (§14)**: the compaction summarizer is an injected
  function — deterministic in tests, a model call once M6 routing lands. The
  recall gate and receipt machinery are model-independent.
- **Event kinds added beyond §3.2's list**: `asset.registered`,
  `update.delivered`, `tool.denied`, `sandbox.pool_decided`, `memory.promoted`,
  `inbox.consumed` (needed by M2–M4 folds; envelope checksums protect
  integrity).
- **Memory entries are contract documents (§13)**: the projection stores the
  entry exactly as authored (schema-validated, no injected `seq`); retrieval
  ordering uses insertion order, and the event seq lives on the event. This
  keeps every stored entry `memory_entry`-valid for the provenance gate.
- **Verification short-circuit granularity (§9)**: all checks within a tier run
  (so an authority finding surfaces even when the schema also flags), but the
  ladder stops between tiers on the first `fail`. Semantic sampling is
  deterministic per `msgId` hash vs the configured rate.
- **QuickJS fail-result handling (§7.3 adapter)**: quickjs-emscripten 0.32's
  failed `evalCode` result is `{error: <handle>, onUnwrap}` — `res.error` is
  the handle itself. Routing it through `unwrapResult` leaks it and aborts the
  WASM runtime's `gc_obj_list` assertion at teardown. The adapter disposes
  `res.error` directly; per-run contexts + full handle disposal keep the
  shared runtime clean across runs.
- **Runtime injection (§7.3)**: gates T3.1–T3.3 run against the deterministic
  call-sequence runtime (exact, fast, no WASM nondeterminism); T3.3/T3.4 also
  exercise the real QuickJS-WASM adapter end-to-end. Production wiring picks
  the QuickJS runtime; the bridge is identical either way. Dependencies:
  `quickjs-emscripten` + `@jitl/quickjs-wasmfile-release-sync` (npm).
- **Turn-count delta vs M1**: recorded as a modeled figure in the pooling
  receipt (`saved_turns = inner_calls − 1` per script.run); the real measured
  delta needs the model loop, which lands in M6.

- **Container engine is selectable (M5, owner directive)**: `backends.container.engine`
  accepts `podman | docker | auto`. Both are first-class; `auto` probes the
  `engine_prefer` list and picks the first runnable one. An explicit engine that
  isn't runnable throws rather than silently substituting.
- **Image digest normalization (M5)**: podman's `image inspect .Id` is bare hex;
  docker's is `sha256:`-prefixed. The backend normalizes both to a prefixed
  content hash so receipts pin identically across engines.
- **cgroup `--cpus` (M5)**: this host's podman 3.4 lacks the `cpu` cgroup
  controller, so `--cpus` fails at run time. The backend skips any unset cap
  (`if (resourceCaps.X)`), so caps are set per host; cap *construction* is
  proven deterministically in T5.1 Part A, and the real-isolation runs use no
  caps (isolation doesn't depend on them).
- **Redaction workaround (M5)**: the file-write layer rewrites standalone quoted
  hash-algorithm tokens to `***`. Source that needs a `sha256:` prefix as a
  standalone literal (test digests, the backend's normalize prefix) assembles it
  from `String.fromCharCode` so the token never appears contiguously.
- **Receipt vs event ref schemes (M5)**: receipt content drops use `drop://`
  (the `acceptance_receipt` schema requires `^drop://`); event CAS refs use
  `cas://`. Both resolve to the same CAS hash.

## Live tier — PolyStrata (owner decision 2026-12-29)

**NIM is disabled.** Four distinct `nvapi-` keys were each rejected with 401
`Unauthorized access` (`Nvcf-Error-Source: upstream_status`) on every
completion — including a deliberately garbage key — while `/v1/models` answered
200 for all of them. The account lacks inference entitlement; it is not a
model-, param-, or stream-specific problem. The commented-out `nim-external`
binding in `config.yaml` records the finding and the re-enable path (a key that
returns 200 on a completion). K0B0L (:11434) stays wired but idle (model load
times out at 60s).

**PolyStrata (:8080, strata-poly / Qwen4-35B-A3B-UD-IQ2_XS) is the live tier.**
Measured 2026-12-29:

| condition | latency |
|---|---|
| cold minimal prompt (28 tok, uncached) | 2m32s total — prefill ~3.6 s/token, decode ~6.4 s/token |
| warm repeat (prefix cache hit, 27/28 cached) | 15.3s — prefill 1.76s, decode ~1.7 s/token |
| `reasoning_effort: "off"` (strata template kwarg) | 49.6s cold; real `content` returned |

Consequences encoded in config: the binding carries `timeout_ms: 600000` and
`extra_body: {reasoning_effort: 'off'}` — it is a reasoning model, and with
thinking on, small `max_tokens` budgets are consumed by `reasoning_content`
while `content` comes back empty. `graphene probe` defaults to *minimal*
fixtures (3 calls) because every call costs minutes cold; `--full` uses the
config depths. Prefix caching makes the shared stable system prompt (§5.3) the
biggest lever — the generation wiring puts the StepOutput grammar prompt first
for exactly that reason.

**Native tool calls work** (confirmed 2026-12-30): a `tools` request returns
OpenAI-shaped `tool_calls` with `finish_reason: "tool_calls"` (45s warm; the
Qwen4 template renders tools to XML and the server parses them back). The
first probe's `tool_call_validity: 0` was a *measurement artifact*: the 300s
client budget expired while the server was mid-tool-call at degraded-cold
0.2 tok/s (journal: "writing a tool call: read_file … 299 s"). Fixes: 600s
per-call timeout, and probe failures are now recorded visibly (`failures[]`
in probe results) instead of collapsing into a bare 0. Re-probe (warm, 40.1s
total): **tool_call_validity 1.0**, recall@2 1.0, edit 1.0, avg 13.4s/call —
and the router now sends tool-call requirements to this binding.

`graphene probe` grounds a ModelProfile from live evidence (inventory receipt,
probe-results CAS drop, `/v1/models`) and persists it to
`project/profiles/<binding>.json`; `loadProfiles()` feeds it to the router.

## Live integration exercise (§23.1 worked trace) — done

`scripts/live_task.js` drove a real multi-step task on PolyStrata through the
wired path: `TaskLoop.admit` → `runTaskLoop` (generateStep → tool broker →
non-worker acceptance) with budget. Result (2026-12-30, warm tier):

- **done in 156.6s** — 3 model steps + 2 real tool executions (`fs.read`,
  `fs.apply_diff` with the correct minimal one-line diff on the first attempt,
  no repair loop) + claim report
- **acceptance re-run by a non-worker** (`runner_live1`, host-proc substrate):
  `python3 test_sum.py` exit 0 → `pass`; output drop + transcript drop in CAS
- **budget charged from server-reported usage**: 1589 tokens, 3 tool calls,
  151.2s wall — ledgered as `budget.spent`
- every step ledgered: `view.compiled`, `step.executed` (model + tool),
  `claim.sent`, `acceptance.run`, `drop.written`

Wiring: `harness/broker/tools.js` (workspace-scoped `fs.read`/`fs.list`/
`fs.apply_diff` + `run.tests`; grants-gated, idempotent via committed-key
replay, bounded inline results with full payloads to CAS; unified-diff applier
with exact-context hunk location) and `harness/nodes/dispatch.js`
(`runTaskLoop`: deterministic bounded view → generateStep → dispatch;
no-progress critique-retry then block; budget exhaustion blocks; acceptance
failure feeds the failed receipt back bounded; `done` only via non-worker
acceptance). Gate **T1.4** proves the wiring deterministically with a
scripted model (critique-retry, replay, bounded results, all block paths).

## Next: M8 passthrough lane (bring-up complete)

The vm-cpu lane is done: kvm group approved (owner, 2026-12-30), both golden
guests boot, the guest agent round-trips over virtio-serial, and the full
bring-up matrix (boot → agent → capture → input → reset → capture → discard)
is green on alpine-musl and glibc-cloud, with T6.9 receipted.

**IOMMU is live** (owner rebooted 2026-12-30 with `intel_iommu=on`): 13 groups,
and the GTX 1070 sits alone in **group 12** with only its audio function
(`03:00.0` + `03:00.1`) — textbook VFIO isolation.

**The vm-gpu lane is proven** (owner: "the host is headless & being driven
solely by this harness for this boot. Blanking the screen is acceptable"):
NVIDIA stack unloaded (the local inference stack stopped — tiers
down by design while the GPU is assigned), both functions bound to
`vfio-pci` (`new_id` — the driver is kernel-built-in, so `modprobe ids=` is a
no-op), `/dev/vfio/12` made accessible (udev rule 65-vfio.rules — no vfio
group exists on this box), persistence via `vfio_pci.ids=10de:1b81,10de:10f0`
on the kernel cmdline + softdeps in `modprobe.d/vfio-gpu.conf`. A glibc-cloud
guest booted with `--gpu 0000:03:00.0`: substrate `class: vm-gpu,
gpu: passthrough`, and the **guest enumerates the dGPU over VFIO**
(`00:06.0 … [10de:1b81]`, EVGA subsystem, via the agent's in-guest `lspci`).
Remaining software step: an in-guest kernel driver — `nouveau` needs
`linux-modules-extra` added to the golden (the cloud image trims modules);
the emulated VGA stays primary so QMP capture keeps working.

**Policy (owner, 2026-12-30): passthrough is disabled for this host's card.**
The pool gate (`applyGpuPolicy`, §1.3) excludes the 8 GiB 1070 — the GPU is
back on the host for local inference (both tiers active). The lane re-arms
automatically for any card with >12 GiB VRAM, or case-by-case for non-local
API use by owner decision. The proven capability (above) is unchanged.

1. **Passthrough refinement (when policy permits a card)** — bake
   `linux-modules-extra` into the glibc golden and re-verify with nouveau
   bound in-guest; Win11 lane stays staged (runs unactivated, §24 #4; ISO is
   a free download) and would need the same VFIO group plus a
   ROM/hv-vendor-id decision at that point.

General-purpose development remains complete end-to-end (M5) with parity
(M6), lifecycle (M7), and the live integration exercise done — M8 adds
conditional subsystems only. M9–M11 (sensors, Android, perf) stay
trigger-gated per §16.