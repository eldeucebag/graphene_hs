# WEBAPP — Graphene webchat + explorer (plan v1)

Owner direction (2026-12-30): expand the web layer into a full webchat
landing page with a hamburger-driven category menu, built on the existing
durability layer. Everything reads (and where it writes, receipted) from the
ledger — the webapp is a view over the graph, never a side database.

## Views (hamburger categories)

1. **Chat** (landing) — one chat per session. Sessions are **root nodes on
   the context graph** (`node.created` kind=Root, grouped by `project`);
   projects group sessions. Messages are `message.appended` events with
   bodies in CAS (`body_ref`).
   - Rendering: markdown, fenced code with language highlighting, separate
     terminal/command blocks (monofaced, prompt-aware), inline math kept
     literal.
   - Per-artifact buttons: **copy / download** on every code + terminal +
     markdown block; **retry** on assistant messages (re-generates from the
     same history); copy on user messages.
2. **Projects** — inventory listing (name, sessions, created, last-active)
   + per-row `…` menu (open / rename / delete) + **new**. Delete is a
   ledgered `project.deleted` (soft: events stay, the project leaves the
   registry — staleness is a flag, never deletion).
3. **Graph → Debug** — the original inspector (events table, mirror stats,
   contracts, inventory, leases). Retained as-is.
4. **Graph → Nodes** — node-graph view of the active graph: nodes laid out by
   kind (deterministic layered layout), edges drawn from the mirror, click →
   expandable detail panel (full event payload, status, project, refs).
5. **Skills** — explorer/editor over the M7 asset store (`asset.registered`
   lane): list (name, version, hash, tags), view, edit → save registers a
   **new version** (CAS + ledgered; assets are immutable, edits supersede).
6. **Artifacts** — explorer/editor over CAS drops: list from the mirror
   artifacts table, fetch by hash, edit text → **save-as-new-drop**
   (CAS semantics: never overwrite), download.
7. **Settings → API providers** — add/remove/select API providers
   (name, base_url, model, api_key, params). Stored in
   `project/providers.json` (0600, **outside the ledger** — keys never enter
   events). One provider is **active**; the chat proxy uses it, falling back
   to the config's `default_binding`.

## Data model (ledger lanes; grammar additions are additive + deviations-logged)

| Event | Used for | Status |
|---|---|---|
| `project.created` | project registry (payload `{project, name, op}`) | exists |
| `project.deleted` | soft delete (payload `{project}`) | **added to enum** |
| `node.created` | session = Root node (`node_id`, payload `{kind:'Root', project, title}`) | exists |
| `message.appended` | chat turns (payload `{id, node, role, body_ref, tokens}`) | exists |

Writes go through short-lived `GraphDaemon` opens inside the web server
(append-only + mirror; the M1 conditional-seq guards make multi-writer appends
safe — documented deviation from strict single-writer, same pattern as the CLI).

## API surface (server.js v2)

Read (existing, kept): `/api/health /api/events /api/graph /api/artifacts
/api/messages /api/leases /api/contracts /api/inventory /api/tests
/api/config`.

New:
- `GET  /api/web/projects` — derived registry
- `POST /api/web/projects` `{name}` · `PATCH /api/web/projects/:id` `{name}`
  · `DELETE /api/web/projects/:id`
- `GET  /api/web/sessions?project=ID` · `POST /api/web/projects/:id/sessions`
  `{title}` · `DELETE /api/web/sessions/:id` (soft, `node.status` ended)
- `GET  /api/web/messages?session=ID`
- `POST /api/web/chat` `{session, content}` — ledger user turn → active
  provider via ModelClient → ledger assistant turn → returns both
- `GET  /api/cas/:hash` · `POST /api/cas` `{text}` · `GET /api/cas-index`
- `GET  /api/skills` · `GET /api/skills/:ref` · `PUT /api/skills/:ref`
- `GET  /api/providers` (keys redacted) · `POST /api/providers` ·
  `DELETE /api/providers/:id` · `POST /api/providers/activate` `{id}`

## Frontend

Single-page `public/index.html` (+ `app.css`, `app.js`), no framework, no
build step — plain DOM. Visual language unchanged (sleek modern cyberpunk:
black, cyan invariant / amber variant, 20px grid paper, ghost blur, glass
panels, neon). Hash-based routing (`#/chat/<session>`, `#/projects`,
`#/graph/debug`, `#/graph/nodes`, `#/skills`, `#/artifacts`, `#/settings`).

## Phases

1. **P1 (this commit)** — chat + projects + sessions + graph debug/nodes +
   providers + CAS/skills explorers, markdown/code/terminal rendering with
   per-artifact actions.
2. **P2 — DONE (2026-12-31)** — SSE live tail (`/api/events/stream`),
   agent task runs with a chosen tier (host-proc / container; VM tiers
   gated behind Ops bring-up) with reports + steering on a linked session,
   progressive per-turn context view, multi-model side-by-side compare.
