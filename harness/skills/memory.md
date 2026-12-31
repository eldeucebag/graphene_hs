# Memory — what persists between tasks

The harness has no ambient chat-memory for nodes: what carries across tasks
is **receipted memory** — entries in the ledger that the context compiler can
serve into future views.

## What memory is

- A **memory entry** is a distilled, standalone fact or procedure with a
  hash identity, stored like everything else: body in CAS, existence in the
  ledger (`memory.promoted` lane), visible in the mirror.
- Entries are **promoted, not written**: raw chat/task history does not
  become memory by existing. Promotion goes through the review/learning
  gate (M7) — a curator decision that a piece of knowledge is durable,
  correct, and worth carrying.

## Where memory lives

- Bodies: CAS (`project/blobs/…`), referenced by the entry.
- The entry + its promotion event: the ledger.
- Served views: the context compiler includes promoted entries that match
  the task's view spec — you never fetch memory by hand; if it was promoted
  for your kind of work, it appears in your view.

## How to earn memory (as a node)

1. **Make knowledge receipt-shaped**: a lesson tied to a receipt, a file, a
   reproducible command — not an opinion about the task.
2. **Propose, don't self-promote**: state the durable lesson in your final
   report or a distilled artifact; the review gate decides.
3. **One lesson per entry** — imperative, specific, with its evidence.
   "User prefers X" and "tool Y breaks under Z" are different entries.

## What never becomes memory

- Task-specific state (it lives in the workspace and dies with the task).
- Secrets, keys, credentials (they live in 0600 files outside the ledger).
- Anything already in a skill — skills are the better home for procedures;
  memory is for facts and corrections learned along the way.
