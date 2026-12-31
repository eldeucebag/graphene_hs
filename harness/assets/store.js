// Assets: soul / agent / skill (plan §6).
//
// Lifecycle: author -> lint -> measure -> register immutable version ->
// attach -> ablate -> retain/merge/archive. Archive, never delete.
//
// Three tiers: index metadata (always eligible) -> body (on invocation or
// trigger) -> references (explicit request). Costs are measured with the
// bound tokenizer estimate (§5.2 derivation); stale costs re-measure on
// binding change (M6 wires real tokenizers; the estimator hash records it).
//
// Attach lint is deterministic and blocking (§6 table). This module never
// mutates assets in place: a new version supersedes the old, both stay in
// the graph, and mutations write before/after manifests.
import { validate } from '../contracts/registry.js';
import { stableStringify, sha256, sha256Text, uuid } from '../util.js';
import { estimateTokens, TOKENIZER_HASH } from '../context/tokens.js';

export class AssetError extends Error {
  constructor(message, findings = []) {
    super(message);
    this.name = 'AssetError';
    this.findings = findings;
  }
}

// Per-class body caps from config (plan §6 size discipline): bodies above the
// cap split into core + references automatically at registration.
const DEFAULT_CLASS_CAPS = { soul: 1500, agent: 1500, skill_body: 2500 };

export class AssetStore {
  constructor(daemon, { classCaps = DEFAULT_CLASS_CAPS } = {}) {
    this.daemon = daemon;
    this.classCaps = { ...DEFAULT_CLASS_CAPS, ...classCaps };
  }

  // ---- registration -------------------------------------------------------

  // Register an immutable asset version. `core` is the manifest minus
  // version_hash/tiers (those are measured here). `body` is the markdown.
  // Returns the full AssetManifest (schema-validated).
  register(core, body, { author = 'unknown', license = null, source_ref = null, supersedes = null, presetRefs = null } = {}) {
    if (!core || typeof core !== 'object') throw new AssetError('asset core manifest required');
    if (typeof body !== 'string') throw new AssetError('asset body must be a string');
    if (!/^(soul|agent|skill):\/\//.test(core.asset_id ?? '')) {
      throw new AssetError(`asset_id must be soul://|agent://|skill:// — got ${core.asset_id}`);
    }

    // Body hash = version identity. CAS stores the body; existing hash = no-op.
    const bodyHash = 'sha256:' + sha256(Buffer.from(body, 'utf8'));
    const bodyDrop = this.daemon.cas.put(Buffer.from(body, 'utf8'));

    // Measure tiers with the bound tokenizer estimate.
    const index = renderIndex(core);
    const indexTokens = estimateTokens(index);
    const bodyTokens = estimateTokens(body);

    // Size discipline: over-cap bodies split into core + references.
    const cap = this.classCaps[core.class === 'skill' ? 'skill_body' : core.class] ?? 2500;
    let tiers = { index: { tokens: indexTokens } };
    let effectiveBody = body;
    let effectiveBodyTokens = bodyTokens;
    const references = [];
    if (bodyTokens > cap) {
      const split = splitAtTokenBoundary(body, cap);
      effectiveBody = split.core;
      effectiveBodyTokens = estimateTokens(split.core);
      for (const chunk of split.refs) {
        const d = this.daemon.cas.put(Buffer.from(chunk, 'utf8'));
        references.push({ ref: `drop://sha256:${d.hash}`, tokens: estimateTokens(chunk) });
      }
      // Re-hash the effective (core) body for the tier ref.
      const coreDrop = this.daemon.cas.put(Buffer.from(effectiveBody, 'utf8'));
      tiers.body = { ref: `drop://sha256:${coreDrop.hash}`, tokens: effectiveBodyTokens };
    } else {
      tiers.body = { ref: `drop://sha256:${bodyDrop.hash}`, tokens: bodyTokens };
    }
    if (references.length) tiers.references = references;
    // Pre-made references (e.g. distilled corpus topics) attach alongside
    // auto-split refs.
    if (Array.isArray(presetRefs) && presetRefs.length) {
      tiers.references = [...(tiers.references ?? []), ...presetRefs];
    }

    const manifest = {
      asset_id: core.asset_id,
      version_hash: bodyHash,          // identity = full authored body hash
      class: core.class,
      scope: core.scope ?? 'project',
      precedence: core.precedence ?? 100,
      purpose: core.purpose ?? '',
      triggers: core.triggers ?? [],
      required_tools: core.required_tools ?? [],
      conflicts_with: core.conflicts_with ?? [],
      depends_on: core.depends_on ?? [],
      tiers,
      tokenizer_hash: TOKENIZER_HASH,
      ablation_ref: null,
      origin: { author, license, source_ref },
      status: 'active',
      supersedes,
    };
    validate('asset_manifest', manifest);

    // Ledger commit precedes mutation: the registration event is the commit.
    const manifestHash = 'sha256:' + sha256(stableStringify(manifest));
    this.daemon.emit('asset.registered', {
      payload: { asset_id: manifest.asset_id, version_hash: manifest.version_hash, manifest, body_ref: tiers.body?.ref ?? null, manifest_hash: manifestHash, full_body_ref: `drop://sha256:${bodyDrop.hash}` },
      refs: [manifestHash, tiers.body?.ref].filter(Boolean),
    });

    return manifest;
  }

  get(assetId, versionHash = null) {
    const rec = this.daemon.state.assets[assetId];
    if (!rec) return null;
    if (versionHash && rec.version_hash !== versionHash) {
      throw new AssetError(`asset ${assetId}@${versionHash} not the registered version (have ${rec.version_hash})`);
    }
    return rec;
  }

  // ---- attach lint (§6, deterministic + blocking) --------------------------

  // Run all lint checks for attaching `manifest` to `nodeId`.
  // `grants` is a GrantBroker; `budgetFeasible(tokens)` optional callback.
  // Returns {ok, findings, reject} — reject carries the blocking finding list.
  lint(nodeId, manifest, { grants = null, node = null, budgetFeasible = null } = {}) {
    const findings = [];
    const node_ = node ?? this.daemon.state.nodes[nodeId];
    if (!node_) findings.push({ code: 'no_such_node', field: 'node_id', detail: `node ${nodeId} not in graph` });

    // 1. Manifest schema valid; body hash matches registered version.
    try {
      validate('asset_manifest', manifest);
    } catch (e) {
      findings.push({ code: 'manifest_schema_invalid', field: 'manifest', detail: String(e.message) });
    }
    const rec = this.daemon.state.assets[manifest.asset_id];
    if (rec && rec.version_hash !== manifest.version_hash) {
      findings.push({ code: 'version_hash_mismatch', field: 'version_hash', detail: `registered ${rec.version_hash}, got ${manifest.version_hash}` });
    }

    // 2. required_tools ⊆ node grants.
    if (grants) {
      for (const t of manifest.required_tools ?? []) {
        if (!grants.may(nodeId, t)) {
          findings.push({ code: 'tool_not_granted', field: 'required_tools', detail: `${nodeId} lacks ${t}` });
        }
      }
    }

    // 3. No conflicts_with among active attaches.
    const active = new Set((node_?.active_attaches ?? []).map((a) => a.asset_id));
    for (const c of manifest.conflicts_with ?? []) {
      if (active.has(c)) {
        findings.push({ code: 'conflict_active', field: 'conflicts_with', detail: `conflicts with active attach ${c}` });
      }
    }

    // 4. depends_on attached first (auto-attach handled by caller; lint flags).
    for (const d of manifest.depends_on ?? []) {
      if (!active.has(d)) {
        findings.push({ code: 'depends_on_missing', field: 'depends_on', detail: `${d} must be attached first (auto-attach or reject)` });
      }
    }

    // 5. Token costs measured with the node's tokenizer.
    const tokHash = manifest.tokenizer_hash;
    if (tokHash && tokHash !== TOKENIZER_HASH) {
      findings.push({ code: 'stale_token_costs', field: 'tokenizer_hash', detail: `measured under ${tokHash}, current ${TOKENIZER_HASH} — re-measure` });
    }

    // 6. Post-attach budget feasible.
    const attachTokens = (manifest.tiers?.index?.tokens ?? 0)
      + ((manifest.tiers?.body && (node_?.attach_with_body !== false)) ? (manifest.tiers.body.tokens ?? 0) : 0);
    if (typeof budgetFeasible === 'function') {
      const feasible = budgetFeasible(attachTokens);
      if (feasible === false) {
        findings.push({ code: 'budget_infeasible', field: 'tiers', detail: `post-attach ${attachTokens} tokens not feasible — overflow ladder` });
      }
    }

    // 7. Declared soul invariants not contradicted (a soul asset attached to a
    //    node that already carries a different soul is a contradiction).
    if (manifest.class === 'soul') {
      const existingSoul = (node_?.active_attaches ?? [])
        .map((a) => this.daemon.state.assets[a.asset_id])
        .find((r) => r && r.manifest.class === 'soul');
      if (existingSoul && existingSoul.version_hash !== manifest.version_hash) {
        findings.push({ code: 'soul_contradiction', field: 'class', detail: `node already carries soul ${existingSoul.manifest.asset_id}` });
      }
    }

    const blocking = findings.filter((f) => !['stale_token_costs'].includes(f.code));
    return { ok: blocking.length === 0, findings, reject: blocking.length ? blocking : null, attach_tokens: attachTokens };
  }

  // ---- attach / detach -----------------------------------------------------

  attach(nodeId, assetId, { reason = '', step = null, versionHash = null, withBody = true, grants = null, budgetFeasible = null, autoDepends = true } = {}) {
    const rec = this.get(assetId, versionHash);
    if (!rec) throw new AssetError(`asset not registered: ${assetId}`);
    // Archived assets are not attachable (archive, never delete — unarchive
    // via the lifecycle overlay first).
    const st = this.daemon.state.asset_status?.[assetId];
    if (st && st.status === 'archived') {
      throw new AssetError(`asset archived: ${assetId} — not attachable; unarchive via lifecycle first`);
    }
    const node = this.daemon.state.nodes[nodeId];
    if (!node) throw new AssetError(`node not in graph: ${nodeId}`);

    // depends_on: auto-attach deps first (logged), else lint rejects.
    if (autoDepends) {
      for (const dep of rec.manifest.depends_on ?? []) {
        if (!node.active_attaches.some((a) => a.asset_id === dep)) {
          this.attach(nodeId, dep, { reason: `auto-depends of ${assetId}`, step, grants, budgetFeasible });
        }
      }
    }

    const manifest = rec.manifest;
    const nodeForLint = { ...node, attach_with_body: withBody };
    const lintResult = this.lint(nodeId, manifest, { grants, node: nodeForLint, budgetFeasible });
    if (lintResult.reject) {
      throw new AssetError(`attach lint rejected ${assetId}: ` + lintResult.reject.map((f) => `${f.code}(${f.detail})`).join('; '), lintResult.reject);
    }

    const manifestHash = 'sha256:' + sha256(stableStringify(manifest));
    return this.daemon.emit('asset.attached', {
      node_id: nodeId,
      payload: {
        asset_id: assetId,
        version_hash: rec.version_hash,
        reason,
        step,
        with_body: withBody,
        manifest_hash: manifestHash,
      },
      refs: [manifestHash],
    });
  }

  detach(nodeId, assetId, { reason = '' } = {}) {
    const node = this.daemon.state.nodes[nodeId];
    if (!node) throw new AssetError(`node not in graph: ${nodeId}`);
    if (!node.active_attaches.some((a) => a.asset_id === assetId)) {
      throw new AssetError(`asset not attached: ${assetId}`);
    }
    return this.daemon.emit('asset.detached', {
      node_id: nodeId,
      payload: { asset_id: assetId, reason },
    });
  }

  // ---- reload pointers (ctx.fetch, T2.4) -----------------------------------

  // A reload pointer names an asset version; fetch restores the body and the
  // hash must match exactly. This is the rung-2 overflow escape hatch: the
  // index stays in context, the body comes back on demand.
  static pointerRef(assetId, versionHash) {
    return `ctx://fetch/${assetId}@${versionHash}`;
  }

  static parsePointer(ref) {
    if (typeof ref !== 'string' || !ref.startsWith('ctx://fetch/')) return null;
    const rest = ref.slice('ctx://fetch/'.length);
    const at = rest.lastIndexOf('@');
    if (at < 0) return null;
    return { assetId: rest.slice(0, at), versionHash: rest.slice(at + 1) };
  }

  // Resolve a reload pointer (or plain ref) to {content, hash}. The CAS path
  // is itself the integrity check (blobs live at their content hash); we also
  // recompute the hash and refuse to serve a body that does not match its ref.
  fetch(ref) {
    const parsed = AssetStore.parsePointer(ref);
    if (parsed) {
      const rec = this.get(parsed.assetId, parsed.versionHash);
      if (!rec) throw new AssetError(`pointer target not registered: ${ref}`);
      const bodyRef = rec.manifest.tiers?.body?.ref ?? rec.body_ref;
      const m = /^^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/.exec(bodyRef ?? '');
      if (!m) throw new AssetError(`asset ${parsed.assetId} has no resolvable body ref`);
      return this._fetchByHash(m[1], ref);
    }
    // drop:// or cas:// ref
    const m = /^^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/.exec(ref ?? '');
    if (!m) throw new AssetError(`unresolvable ref: ${ref}`);
    return this._fetchByHash(m[1], ref);
  }

  _fetchByHash(hash, originalRef) {
    const buf = this.daemon.cas.get(hash);
    if (buf === null) throw new AssetError(`CAS miss for ${originalRef}`);
    const got = 'sha256:' + sha256(buf);
    const expect = 'sha256:' + hash;
    if (got !== expect) {
      throw new AssetError(`CAS integrity failure for ${originalRef}: content hashes to ${got}, ref says ${expect}`);
    }
    return { content: buf.toString('utf8'), hash: got };
  }
}

// Index tier: always-eligible metadata line for selection/ranking.
function renderIndex(core) {
  const bits = [core.asset_id, `class=${core.class}`, `scope=${core.scope ?? 'project'}`];
  if (core.purpose) bits.push(`purpose="${core.purpose}"`);
  if (core.triggers?.length) bits.push(`triggers=[${core.triggers.join(',')}]`);
  return bits.join(' ');
}

// Split body at a line boundary nearest the token cap; remainder -> refs.
function splitAtTokenBoundary(body, capTokens) {
  const capChars = Math.max(16, (capTokens - 1) * 4);
  const lines = body.split('\n');
  let acc = 0;
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    acc += lines[i].length + 1;
    if (acc > capChars) { cut = Math.max(1, i); break; }
  }
  const core = lines.slice(0, cut).join('\n');
  const rest = lines.slice(cut).join('\n');
  const refs = rest.trim() ? [rest] : [];
  return { core, refs };
}

export { renderIndex };