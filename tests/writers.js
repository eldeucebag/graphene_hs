#!/usr/bin/env node
// Concurrency helper for T0.4: applies a half-open event slice [from, to)
// from the event log into a shared SQLite mirror. Exits non-zero on failure
// so the parent test can await it.
import { readFileSync } from 'node:fs';
import { Mirror } from '../harness/graph/mirror.js';
import { parseFrames } from '../harness/graph/events.js';

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing ${name}`);
  return process.argv[i + 1];
}

const sqlitePath = arg('--sqlite');
const eventsPath = arg('--events');
const from = Number(arg('--from'));
const to = Number(arg('--to'));

const { events } = parseFrames(readFileSync(eventsPath));
const slice = events.filter((e) => e.seq > from && e.seq <= to);

const m = new Mirror(sqlitePath, { jitter: [5, 40], retries: 60 }).open();
try {
  m.applyEvents(slice);
} finally {
  m.close();
}
console.log(`writer pid=${process.pid} applied seq (${from}, ${to}] -> ${slice.length} events`);