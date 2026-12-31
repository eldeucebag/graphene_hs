#!/usr/bin/env node
// Seed the harness skill library into a project's asset store.
//
// Sources live in-repo at harness/skills/*.md (version-controlled); this
// script registers each into the ledger (asset.registered + CAS bodies) so
// nodes, the webapp skills explorer, and future task specs can attach them.
// Idempotent: a skill whose latest registered version_hash equals the
// current body hash is skipped.
//
// Usage: node scripts/seed_skills.js [--project DIR]
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../harness/util.js';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { AssetStore } from '../harness/assets/store.js';
import { readEventsReadOnly } from '../harness/graph/events.js';

const HS = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const root = join(HS, flag('project', 'project'));

const SKILLS = [
  {
    id: 'skill://system-overview',
    file: 'harness/skills/system-overview.md',
    purpose: 'How the harness works: event graph, CAS, mirror, registry, workspaces, runs, config — and where each lives.',
    triggers: ['where', 'how does the harness', 'events.jsonl', 'workspaces', 'mirror', 'project layout'],
    required_tools: ['fs.read'],
  },
  {
    id: 'skill://drops-and-cas',
    file: 'harness/skills/drops-and-cas.md',
    purpose: 'Drops and the content-addressed store: identity, immutability, placement, creation and reads.',
    triggers: ['drop', 'cas', 'blob', 'body_ref', 'content address'],
    required_tools: ['fs.read'],
  },
  {
    id: 'skill://memory',
    file: 'harness/skills/memory.md',
    purpose: 'Memory entries: promotion through the review gate, placement, what never becomes memory.',
    triggers: ['memory', 'remember', 'promote', 'persist knowledge'],
    required_tools: ['fs.read'],
  },
  {
    id: 'skill://sandbox',
    file: 'harness/skills/sandbox.md',
    purpose: 'Deterministic sandbox vs real execution tiers (host-proc, container, vm-cpu, vm-gpu) and how to choose.',
    triggers: ['sandbox', 'deterministic', 'tier', 'container', 'vm', 'isolation'],
    required_tools: ['fs.read'],
  },
  {
    id: 'skill://command-line',
    file: 'harness/skills/command-line.md',
    purpose: 'Running commands inside every tier: host-proc spawn, container engine, VM guest agent — output to drops, timeouts.',
    triggers: ['command', 'shell', 'run command', 'execute', 'terminal'],
    required_tools: ['run.tests', 'fs.read'],
  },
  {
    id: 'skill://development',
    file: 'harness/skills/development.md',
    purpose: 'The development procedure: view → survey → apply_diff → run.tests → claim; receipts, budgets, repair discipline.',
    triggers: ['develop', 'fix', 'implement', 'apply_diff', 'task loop', 'acceptance'],
    required_tools: ['fs.read', 'fs.apply_diff', 'run.tests'],
  },
  {
    id: 'skill://dev-rust',
    file: 'harness/skills/dev-rust.md',
    purpose: 'Rust tasks: prototype test-first, debug via rustc/tests, visually verify through a VM tier.',
    triggers: ['rust', 'cargo', 'rustc', 'cargo test', 'prototype', 'debug'],
    required_tools: ['fs.read', 'fs.apply_diff', 'run.tests'],
  },
  {
    id: 'skill://dev-python',
    file: 'harness/skills/dev-python.md',
    purpose: 'Python tasks: prototype test-first, debug via pytest, visually verify through a VM tier.',
    triggers: ['python', 'pytest', 'pip', 'venv', 'prototype', 'debug'],
    required_tools: ['fs.read', 'fs.apply_diff', 'run.tests'],
  },
  {
    id: 'skill://dev-nodejs',
    file: 'harness/skills/dev-nodejs.md',
    purpose: 'Node.js tasks: prototype test-first (node --test), debug via stack traces, visually verify through a VM tier.',
    triggers: ['node', 'nodejs', 'npm', 'node --test', 'javascript', 'typescript', 'prototype', 'debug'],
    required_tools: ['fs.read', 'fs.apply_diff', 'run.tests'],
  },
];

const d = new GraphDaemon(root);
d.open();
try {
  // latest registered version_hash per asset id (idempotency)
  const { events } = readEventsReadOnly(join(root, 'graph', 'events.jsonl'));
  const latest = new Map();
  for (const e of events) {
    if (e.kind !== 'asset.registered') continue;
    const id = e.payload?.asset_id ?? e.payload?.manifest?.asset_id;
    const vh = e.payload?.manifest?.version_hash ?? e.payload?.version_hash;
    if (id && vh) latest.set(id, vh);
  }

  const store = new AssetStore(d);
  const results = [];
  for (const s of SKILLS) {
    const path = join(HS, s.file);
    if (!existsSync(path)) { results.push({ id: s.id, skipped: 'source missing: ' + s.file }); continue; }
    const body = readFileSync(path, 'utf8');
    const vh = 'sha256:' + sha256(Buffer.from(body, 'utf8'));
    if (latest.get(s.id) === vh) { results.push({ id: s.id, skipped: 'current version already registered' }); continue; }
    const rec = store.register(
      {
        asset_id: s.id, class: 'skill', scope: 'project',
        purpose: s.purpose, triggers: s.triggers, required_tools: s.required_tools,
      },
      body,
      { author: 'Tayste', source_ref: 'file://' + s.file, supersedes: latest.get(s.id) ?? null },
    );
    results.push({ id: s.id, registered: rec.version_hash, supersedes: latest.get(s.id) ?? null });
  }

  // the root constitution as a soul asset (the canonical SOUL.md text)
  const soulPath = join(HS, 'SOUL.md');
  if (existsSync(soulPath)) {
    const body = readFileSync(soulPath, 'utf8');
    const vh = 'sha256:' + sha256(Buffer.from(body, 'utf8'));
    const sid = 'soul://graphene-root';
    if (latest.get(sid) !== vh) {
      const rec = store.register(
        {
          asset_id: sid, class: 'soul', scope: 'project',
          purpose: 'The root constitution of the graphene harness — inherited by every node in every tier.',
          triggers: [], required_tools: [],
        },
        body,
        { author: 'Tayste', source_ref: 'file://SOUL.md', supersedes: latest.get(sid) ?? null },
      );
      results.push({ id: sid, registered: rec.version_hash });
    } else {
      results.push({ id: sid, skipped: 'current version already registered' });
    }
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  d.close();
}