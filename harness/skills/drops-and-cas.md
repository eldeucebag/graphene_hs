# Drops and CAS — content addressing in the harness

A **drop** is an immutable piece of content in the harness's
content-addressed store (CAS). Drops are how everything durable that isn't
an event is stored: chat message bodies, tool outputs, artifact versions,
skill bodies, receipts' payloads.

## Identity and placement

- Address = `sha256` of the content. Reference form: `drop://sha256:<hash>`.
- On disk: `project/blobs/<first-2>/<next-2>/<full-hash>` (e.g. blobs/4e/37/
  4e37fd0a…). Same content always lands on the same blob.
- **Drops are immutable.** To "change" a drop you write a **new** drop and
  reference the new hash; the old one remains (history is never rewritten).

## How drops get created

- Through the broker/API: `POST /api/cas {text}` returns
  `{hash, ref, bytes}`.
- Through task tools: bounded tool output is written to CAS automatically —
  you receive an inline excerpt plus a `full: drop://…` reference for the
  complete payload.
- Chat: every message body is CAS'd before its `message.appended` event.

## How to read one

- API: `GET /api/cas/<hash>` → `{hash, text}`.
- Tools: anything carrying a `drop://sha256:<hash>` ref can be resolved by
  the harness; the artifact explorer (web) and `fs`-style reads go through
  the same store.

## Rules

1. **Never construct a hash by hand** — hash tools compute it; a wrong hash
   is a dangling reference.
2. **Big outputs are normal** — the harness splits over-cap bodies into a
   core plus reference drops; follow the refs.
3. **A drop with no referring event is garbage** — the ledger gives drops
   meaning; an orphaned blob is reclaimable.
4. **Receipts point at drops; drops never point back** — content addressing
   is one-directional. To find what produced a drop, read the ledger.