// Contract registry: JSON Schema + ajv at every boundary (plan §4, §1.3).
// Schemas live in ./schemas/*.json and are loaded once, compiled once.
// The registry is the single place a boundary is validated; nothing else
// instantiates ajv.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = join(__dirname, 'schemas');

const ajv = new Ajv({
  allErrors: true,
  strict: false,        // allow unknown keywords in fixtures; boundaries still enforced
  useDefaults: false,
  coerceTypes: false,
});

function loadSchemas() {
  const map = new Map();
  for (const f of readdirSync(SCHEMA_DIR).filter((f) => f.endsWith('.json'))) {
    const raw = JSON.parse(readFileSync(join(SCHEMA_DIR, f), 'utf8'));
    const name = f.replace(/\.json$/, ''); // contract name == schema filename
    const validate = ajv.compile(raw);
    map.set(name, { schema: raw, validate, file: f });
  }
  return map;
}

const SCHEMAS = loadSchemas();

export class ContractError extends Error {
  constructor(name, errors) {
    super(`contract ${name} violated: ` +
      errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; '));
    this.name = 'ContractError';
    this.contract = name;
    this.errors = errors;
  }
}

export function hasContract(name) {
  return SCHEMAS.has(name);
}

export function contractNames() {
  return [...SCHEMAS.keys()].sort();
}

export function getSchema(name) {
  const e = SCHEMAS.get(name);
  return e ? e.schema : null;
}

// Validate and return the data unchanged (throwing ContractError on failure).
export function validate(name, data) {
  const e = SCHEMAS.get(name);
  if (!e) throw new Error(`unknown contract: ${name}`);
  const ok = e.validate(data);
  if (!ok) throw new ContractError(name, e.validate.errors || []);
  return data;
}

// Non-throwing variant for verification tiers that must report, not crash.
export function check(name, data) {
  const e = SCHEMAS.get(name);
  if (!e) return { ok: false, errors: [{ message: `unknown contract: ${name}` }] };
  const ok = e.validate(data);
  return { ok: !!ok, errors: ok ? [] : (e.validate.errors || []) };
}

// The structural tier (plan §9) is just schema + ref/hash checks. This is
// the registry entry point a Verifier calls; higher tiers live in verify/.
export function structuralCheck(name, data) {
  const r = check(name, data);
  return {
    tier: 'structural',
    check_id: `chk.schema.${name}.v1`,
    result: r.ok ? 'pass' : 'fail',
    findings: r.errors.map((e, i) => ({
      code: 'schema_violation',
      field: e.instancePath || '/',
      detail: e.message,
    })),
  };
}