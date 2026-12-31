// Minimal registered test runner. Each tests/t*.js module default-exports
// {id, name, run(ctx)}. Results are recorded under <project>/runs/<run_id>/
// tests.json and surfaced by the web inspector at /api/tests.
import { readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKIP = new Set(['runner.js', 'writers.js', 'fixtures']);

export async function runAll({ projectRoot, configHash = '', filter = null, verbose = false } = {}) {
  const files = readdirSync(__dirname)
    .filter((f) => f.startsWith('t') && f.endsWith('.js') && !SKIP.has(f))
    .sort();

  const results = [];
  for (const f of files) {
    const mod = await import(pathToFileURL(join(__dirname, f)).href + '?t=' + Date.now());
    const t = mod.default;
    if (!t || typeof t.run !== 'function') continue;
    if (filter && !t.id.toLowerCase().includes(filter.toLowerCase())
        && !t.name.toLowerCase().includes(filter.toLowerCase())) continue;

    const tmp = join(projectRoot, 'runs', 'fixtures', t.id.replace(/\W+/g, '_'),
      'work-' + Date.now() + '-' + process.pid);
    mkdirSync(tmp, { recursive: true });

    const t0 = Date.now();
    let pass = false;
    let error = null;
    try {
      await t.run({
        projectRoot, tmp, configHash,
        log: (...a) => { if (verbose) console.log('   ', ...a); },
      });
      pass = true;
    } catch (e) {
      error = String((e && e.stack) ? e.stack.split('\n').slice(0, 4).join(' | ') : e);
    }
    const duration_ms = Date.now() - t0;
    results.push({ id: t.id, name: t.name, pass, error, duration_ms });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${t.id.padEnd(6)} ${t.name}${error ? '\n      :: ' + error : ''}  (${duration_ms}ms)`);
  }
  return results;
}