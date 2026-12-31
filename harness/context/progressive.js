// Progressive local context (plan §5.5).
//
// Path-bearing tool calls discover workspace-local rule/asset files. When a
// tool touches a path, we walk up from that path looking for a local rules
// file (.graphene/rules.md). If found and not already attached, we register it
// as a task-scoped skill asset and attach it with a logged reason + trigger
// path, then append the material to the tool result. The pinned prefix does
// not churn: skills attach to non-pinned slots, so prefix_hash is stable.
//
// "Which local rule applied, when, why" becomes a ledger query: every attach
// is an asset.attached event carrying the trigger path in its reason.
import { readFileSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { normalizePath } from '../broker/grants.js';
import { stableStringify, sha256 } from '../util.js';

export const RULES_FILE = '.graphene/rules.md';
export const RULES_DIR = '.graphene';

export class ProgressiveError extends Error {}

// Walk up from a tool path's directory to the workspace root, returning the
// nearest directory that contains a local rules file (or null).
function findRulesDir(workspaceRoot, toolPath) {
  const rel = normalizePath(toolPath);          // rejects absolute + '..'
  const parts = rel.split('/');
  // toolPath names a file; its directory is everything but the last segment.
  const dirParts = parts.slice(0, -1);
  for (let i = dirParts.length; i >= 0; i--) {
    const dir = dirParts.slice(0, i);
    const candidate = join(workspaceRoot, ...dir, RULES_FILE);
    if (existsSync(candidate)) {
      const relDir = dir.length ? dir.join('/') : '.';
      return { dir: relDir, rulesPath: candidate };
    }
  }
  return null;
}

// Discover + attach local rules for a tool path. Idempotent per (node, rules
// dir): a second tool call in the same subtree does not re-attach.
export function discoverLocalRules(daemon, assets, { workspaceRoot, toolPath, nodeId, step = null, grants = null }) {
  const node = daemon.state.nodes[nodeId];
  if (!node) throw new ProgressiveError(`no such node: ${nodeId}`);

  const found = findRulesDir(workspaceRoot, toolPath);
  if (!found) return null;

  const relDir = found.dir === '.' ? 'root' : found.dir.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const assetId = `skill://local/${relDir}`;

  // Already attached? Return the existing attach (dedup by asset_id).
  const existing = (node.active_attaches ?? []).find((a) => a.asset_id === assetId);
  if (existing) {
    const rec = daemon.state.assets[assetId];
    let content = null;
    try { content = assets.fetch(bodyRefOf(daemon, rec)).content; } catch { content = null; }
    return {
      asset_id: assetId,
      trigger_path: toolPath,
      rules_dir: found.dir,
      version_hash: existing.version_hash,
      manifest_hash: existing.manifest_hash,
      deduped: true,
      content,
    };
  }

  // Read the rules content (workspace-confined by construction: we only ever
  // join inside workspaceRoot and normalizePath rejected escapes above).
  let content;
  try { content = readFileSync(found.rulesPath, 'utf8'); }
  catch (e) { throw new ProgressiveError(`rules file unreadable: ${found.rulesPath}: ${e.message}`); }

  // Register as a task-scoped skill, then attach with the trigger path logged.
  const manifest = assets.register({
    asset_id: assetId,
    class: 'skill',
    scope: 'task',
    precedence: 50,                              // local rules outrank generic skills
    purpose: `local rules for ${found.dir}`,
    triggers: ['file_modification', 'file_read'],
    required_tools: [],
  }, content, { author: 'progressive-discovery', source_ref: `workspace://${found.rulesPath}` });

  assets.attach(nodeId, assetId, {
    reason: `progressive-local-context:${toolPath}`,
    step,
    withBody: true,
    grants,
  });

  return {
    asset_id: assetId,
    trigger_path: toolPath,
    rules_dir: found.dir,
    version_hash: manifest.version_hash,
    manifest_hash: 'sha256:' + manifestHash(manifest),
    deduped: false,
    content,
  };
}

// Append discovered material to a tool result, bounded. Large bodies become a
// reload pointer (ctx.fetch) so the pinned prefix and inline budget hold.
export function wrapToolResult(resultText, discovery, { inlineCap = 512 } = {}) {
  if (!discovery) return resultText;
  if (discovery.deduped) return resultText;       // material already in context
  const body = discovery.content ?? '';
  const header = `\n[local rules attached: ${discovery.asset_id} (trigger ${discovery.trigger_path})]`;
  if (body.length > inlineCap) {
    const excerpt = body.slice(0, inlineCap);
    const pointer = `ctx://fetch/${discovery.asset_id}@${discovery.version_hash}`;
    return `${resultText}${header}${excerpt}\n…[truncated; full body via ${pointer}]`;
  }
  return `${resultText}${header}\n${body}`;
}

function bodyRefOf(daemon, rec) {
  return rec.manifest?.tiers?.body?.ref ?? rec.body_ref ?? null;
}

function manifestHash(manifest) {
  return sha256(stableStringify(manifest));
}