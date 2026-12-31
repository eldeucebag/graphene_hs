// T0.4 — mirror concurrency + FTS5. Four concurrent writer processes apply
// disjoint event slices to one SQLite mirror under jitter retry; afterwards
// mirrored_seq must equal the true tail, no rows may be lost or duplicated,
// and FTS5 recall must be correct.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { GraphDaemon } from '../harness/graph/daemon.js';
import { Mirror } from '../harness/graph/mirror.js';
import { readEventsReadOnly } from '../harness/graph/events.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WRITERS = 4;
const NODES = 40;
const MSGS = 60;

function seed(daemon) {
  daemon.emit('project.created', { payload: { project: 't04' } });
  for (let i = 0; i < NODES; i++) {
    daemon.emit('node.created', { node_id: `n_${i}`, payload: { kind: 'Task', status: 'queued' } });
  }
  for (let i = 0; i < MSGS; i++) {
    daemon.emit('message.appended', {
      node_id: `n_${i % NODES}`,
      payload: {
        id: `m_${i}`, node: `n_${i % NODES}`, step: i, role: 'assistant',
        body_ref: `drop://sha256:${'ab'.repeat(32)}`, tokens: 10 + i, compacted: 0,
        // distinctive body text so FTS has something real to match
        body: i % 3 === 0 ? `zebrafish algorithm step ${i}` : `kumquat harness note ${i}`,
      },
    });
  }
}

function runWriter(scriptPath, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [scriptPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`writer exit ${code}: ${err.slice(0, 400)}`))));
  });
}

export default {
  id: 'T0.4',
  name: 'mirror concurrency under jitter + FTS5 recall',
  async run({ tmp }) {
    const proj = join(tmp, 'project');
    const d1 = new GraphDaemon(proj, { projectName: 't04' }).open();
    seed(d1);
    const { events } = readEventsReadOnly(join(proj, 'graph', 'events.jsonl'));
    const total = events.length;
    d1.close();

    // Fresh mirror the writers will contend over.
    const mirrorPath = join(tmp, 'contended.sqlite');
    {
      const m = new Mirror(mirrorPath, { jitter: [5, 40], retries: 40 }).open();
      m.close();
    }

    // Disjoint slices, deliberately uneven and out of order on completion.
    const bounds = [];
    for (let i = 0; i <= WRITERS; i++) bounds.push(Math.floor((i * total) / WRITERS));
    const writerScript = join(__dirname, 'writers.js');
    assert.ok(existsSync(writerScript), 'writers.js helper present');

    const jobs = [];
    for (let w = 0; w < WRITERS; w++) {
      jobs.push(runWriter(writerScript, [
        '--sqlite', mirrorPath,
        '--from', String(bounds[w]),
        '--to', String(bounds[w + 1]),
        '--events', join(proj, 'graph', 'events.jsonl'),
      ]));
    }
    await Promise.all(jobs);

    // Verify convergence.
    const m = new Mirror(mirrorPath, { jitter: [5, 40], retries: 20 }).open();
    assert.equal(m.mirroredSeq(), total, 'mirrored_seq equals true tail');

    const nodeRows = m._retry(() => m.db.prepare('SELECT COUNT(*) c FROM nodes').get());
    assert.equal(nodeRows.c, NODES, 'no nodes lost or duplicated');

    const msgRows = m._retry(() => m.db.prepare('SELECT COUNT(*) c FROM messages').get());
    assert.equal(msgRows.c, MSGS, 'no messages lost or duplicated');

    // FTS5 recall: "zebrafish" appears on every third message.
    const expectZebra = Math.ceil(MSGS / 3);
    const hits = m.ftsSearch('zebrafish', 200);
    assert.ok(hits.length >= expectZebra, `FTS recall ${hits.length} >= ${expectZebra}`);
    const ids = new Set(hits.map((h) => h.id));
    for (let i = 0; i < MSGS; i += 3) assert.ok(ids.has(`m_${i}`), `zebrafish msg m_${i} recalled`);

    // A term that exists nowhere must return nothing (no phantom matches).
    assert.equal(m.ftsSearch('nonexistenttermzzz', 10).length, 0, 'no phantom FTS matches');
    m.close();
  },
};