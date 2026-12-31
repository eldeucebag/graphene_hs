// Asset lifecycle, mutations, rollback (plan §6, milestone M7).
//
// Lifecycle: author -> lint -> measure -> register immutable version ->
// attach -> ablate -> retain/merge/archive. Archive, never delete. Status is
// a ledger overlay on immutable versions — manifests never change, so every
// transition is a committed mutation carrying from/to + reason.
//
// Mutations write before/after manifests with per-file hashes; the ledger
// commit (the event append) gates the mutation — if the append fails, nothing
// is referenced and the asset stays as it was.
//
// Rollback is itself an append-only mutation: single-mutation rollback
// restores the exact prior manifest + body hash by re-registering the
// immutable prior version (CAS is content-addressed, so the restore is a
// no-op write); snapshot rollback replays the log to a seq and restores that
// snapshot's current version. Nothing is ever deleted to roll back.
//
// Staged-write TOCTOU guard (§9): approvals record the target's full-body
// hash at staging; applying re-computes it and refuses if the target changed
// since (StaleApprovalError), ledgering the refusal.
import { stableStringify, sha256, uuid } from '../util.js';
import { AssetStore } from './store.js';

export class LifecycleError extends Error {}
export class StaleApprovalError extends LifecycleError {
  constructor(message) { super(message); this.name = 'StaleApprovalError'; }
}

const DROP_REF = /^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/;

export class AssetLifecycle {
  constructor(daemon, { store = null } = {}) {
    this.daemon = daemon;
    this.store = store ?? new AssetStore(daemon);
  }

  // ---- history & current -------------------------------------------------

  // Full version history reconstructed from the event log (source of truth):
  // every asset.registered appends a version (re-registrations from rollbacks
  // dedupe by version_hash, keeping the original seq); status overlays apply
  // on top. Deterministic — same log, same history.
  history(assetId) {
    const seen = new Map();
    for (const ev of this.daemon.log.readAll(0)) {
      if (ev.kind !== 'asset.registered') continue;
      const p = ev.payload || {};
      if (p.asset_id !== assetId) continue;
      if (!seen.has(p.version_hash)) {
        seen.set(p.version_hash, {
          seq: ev.seq,
          version_hash: p.version_hash,
          manifest: p.manifest,
          manifest_hash: p.manifest_hash,
          body_ref: p.body_ref ?? null,
          full_body_ref: p.full_body_ref ?? null,
          status: 'active',
        });
      }
    }
    const st = (this.daemon.state.asset_status ?? {})[assetId];
    const out = [...seen.values()].sort((a, b) => a.seq - b.seq);
    for (const v of out) if (st && st.version_hash === v.version_hash) v.status = st.status;
    return out;
  }

  current(assetId) {
    const rec = this.daemon.state.assets[assetId];
    if (!rec) return null;
    const hist = this.history(assetId);
    // Match the CURRENT version's own history record — after a rollback
    // re-registration the fold points at an older version while the log's
    // last entry is a newer one; taking "latest by seq" would return the
    // wrong version's body refs.
    const match = hist.find((v) => v.version_hash === rec.version_hash) ?? hist[hist.length - 1] ?? null;
    const st = (this.daemon.state.asset_status ?? {})[assetId];
    return {
      version_hash: rec.version_hash,
      manifest: rec.manifest,
      body_ref: rec.body_ref,
      full_body_ref: match?.full_body_ref ?? null,
      manifest_hash: match?.manifest_hash ?? null,
      seq: rec.seq,
      status: st ? st.status : (rec.manifest.status ?? 'active'),
    };
  }

  // ---- mutations (before/after manifests, ledger-gated) ------------------

  // Patch an asset: register a new immutable version (supersedes), then
  // commit the before/after audit with per-file hashes. Order matters: the
  // registration event is the ledger commit; the audit records it.
  mutate({ assetId, core, body, reason = '', references = null }) {
    const before = this.current(assetId);
    if (!before) throw new LifecycleError(`asset not registered: ${assetId}`);
    if (before.status === 'archived') {
      throw new LifecycleError(`asset archived: ${assetId} — archive, never delete; unarchive before mutating`);
    }
    if (!core || core.asset_id !== assetId) {
      throw new LifecycleError(`mutate core must carry asset_id ${assetId}`);
    }
    const after = this.store.register(
      { ...core, asset_id: assetId, supersedes: before.version_hash },
      body,
      {
        author: core.origin?.author ?? 'unknown',
        license: core.origin?.license ?? null,
        source_ref: core.origin?.source_ref ?? null,
        supersedes: before.version_hash,
        presetRefs: references,
      },
    );
    const afterManifestHash = 'sha256:' + sha256(stableStringify(after));
    const afterFullRef = `drop://sha256:${after.version_hash.slice('sha256:'.length)}`;
    return this.daemon.emit('mutation.committed', {
      payload: {
        type: 'asset_mutate', asset_id: assetId, reason,
        from_version: before.version_hash, to_version: after.version_hash,
        before: {
          version_hash: before.version_hash, manifest: before.manifest,
          manifest_hash: before.manifest_hash, body_ref: before.body_ref,
          full_body_ref: before.full_body_ref, files: this._files(before.manifest),
        },
        after: {
          version_hash: after.version_hash, manifest: after,
          manifest_hash: afterManifestHash, body_ref: after.tiers?.body?.ref ?? null,
          full_body_ref: afterFullRef, files: this._files(after),
        },
      },
    });
  }

  _files(manifest) {
    const list = [];
    if (manifest?.tiers?.body?.ref) list.push({ file: 'body', hash: manifest.tiers.body.ref });
    for (const r of manifest?.tiers?.references ?? []) list.push({ file: 'reference', hash: r.ref });
    return list;
  }

  // ---- rollback (append-only; nothing is deleted) ------------------------

  // Single-mutation rollback: restore the exact prior manifest + body hash
  // recorded in the mutation's before block. The restore re-registers the
  // immutable prior version (CAS no-op write; the fold makes it current),
  // then commits the rollback as its own mutation.
  rollback({ assetId, mutationEventId, reason = '' }) {
    if (!mutationEventId) throw new LifecycleError('rollback requires mutationEventId');
    let mut = null;
    for (const ev of this.daemon.log.readAll(0)) {
      if (ev.event_id === mutationEventId) { mut = ev; break; }
    }
    const p = mut?.payload ?? {};
    if (!mut || mut.kind !== 'mutation.committed' || p.type !== 'asset_mutate' || p.asset_id !== assetId) {
      throw new LifecycleError(`no asset_mutate mutation ${mutationEventId} for ${assetId}`);
    }
    const target = p.before;
    if (!target?.manifest) throw new LifecycleError('mutation before block lacks manifest');
    this._reRegister(assetId, target);
    return this.daemon.emit('mutation.committed', {
      payload: {
        type: 'asset_rollback', asset_id: assetId, reason,
        restored_version: target.version_hash, restored_manifest_hash: target.manifest_hash,
        via_mutation: mut.event_id, prior_version: p.from_version,
      },
    });
  }

  // Snapshot rollback: replay the log to `seq` (a snapshot is the projection
  // at a seq — T0.2 proves replay determinism) and restore that snapshot's
  // current version for the asset.
  rollbackToSnapshot({ assetId, seq, reason = '' }) {
    if (!Number.isInteger(seq) || seq < 0) throw new LifecycleError('snapshot seq must be a non-negative integer');
    let target = null;
    for (const ev of this.daemon.log.readAll(0)) {
      if (ev.seq > seq) continue;
      if (ev.kind === 'asset.registered' && (ev.payload || {}).asset_id === assetId) target = ev.payload;
    }
    if (!target?.manifest) throw new LifecycleError(`no registration for ${assetId} at or before seq ${seq}`);
    const prior = this.current(assetId);
    this._reRegister(assetId, {
      version_hash: target.version_hash, manifest: target.manifest,
      manifest_hash: target.manifest_hash, body_ref: target.body_ref ?? null,
      full_body_ref: target.full_body_ref ?? null,
    });
    return this.daemon.emit('mutation.committed', {
      payload: {
        type: 'asset_rollback', asset_id: assetId, reason,
        restored_version: target.version_hash, restored_manifest_hash: target.manifest_hash,
        via_mutation: null, snapshot_seq: seq, prior_version: prior?.version_hash ?? null,
      },
    });
  }

  _reRegister(assetId, target) {
    this.daemon.emit('asset.registered', {
      payload: {
        asset_id: assetId,
        version_hash: target.version_hash,
        manifest: target.manifest,
        body_ref: target.body_ref ?? target.manifest?.tiers?.body?.ref ?? null,
        manifest_hash: target.manifest_hash,
        full_body_ref: target.full_body_ref,
        rollback_restore: true,
      },
      refs: target.manifest_hash ? [target.manifest_hash] : [],
    });
  }

  // ---- status lifecycle (overlay; manifests never change) -----------------

  markStale({ assetId, versionHash = null, reason = '', signal = 'manual' }) {
    return this._setStatus({ assetId, versionHash, to: 'stale', reason, signal });
  }

  // Archive, never delete: the version, its CAS body, and its history all
  // remain; archived assets are not attachable (store.attach guard).
  archive({ assetId, versionHash = null, reason = '' }) {
    return this._setStatus({ assetId, versionHash, to: 'archived', reason, signal: 'curation' });
  }

  unarchive({ assetId, versionHash = null, reason = '' }) {
    return this._setStatus({ assetId, versionHash, to: 'active', reason, signal: 'curation' });
  }

  // Retention verdicts (M6 ablation deltas) feed the same overlay: retention
  // authority is measured marginal value; time-based staleness is secondary.
  applyRetention({ assetId, versionHash = null, retain, delta = null, receiptRef = null, reason = '' }) {
    const note = `ablation delta ${delta}${receiptRef ? ` (${receiptRef})` : ''}`;
    if (retain) {
      return this._setStatus({ assetId, versionHash, to: 'active', reason: reason || `retained: ${note}`, signal: 'ablation' });
    }
    return this._setStatus({ assetId, versionHash, to: 'archived', reason: reason || `archived: ${note}`, signal: 'ablation' });
  }

  _setStatus({ assetId, versionHash, to, reason, signal }) {
    const cur = this.current(assetId);
    if (!cur) throw new LifecycleError(`asset not registered: ${assetId}`);
    const vh = versionHash ?? cur.version_hash;
    if (!['active', 'stale', 'archived'].includes(to)) throw new LifecycleError(`unknown status: ${to}`);
    return this.daemon.emit('mutation.committed', {
      payload: { type: 'asset_status', asset_id: assetId, version_hash: vh, from: cur.status, to, reason, signal },
    });
  }

  // ---- staged approvals (TOCTOU hash guard, plan §9) ----------------------

  // Stage a pending mutation: records the target's full-body hash NOW. The
  // approval lives in CAS + the ledger; applying re-computes the hash and
  // refuses if the target changed since staging (stale-approval rejection).
  stageMutation({ assetId, stagedBy = 'root_1', note = '' }) {
    const cur = this.current(assetId);
    if (!cur) throw new LifecycleError(`asset not registered: ${assetId}`);
    const targetHash = this._fullBodyHash(cur);
    const approval = {
      approval_id: 'appr_' + uuid(),
      asset_id: assetId,
      target_hash: targetHash,
      staged_by: stagedBy,
      staged_seq: null,
      note,
      status: 'staged',
    };
    const doc = this.daemon.cas.put(Buffer.from(stableStringify(approval), 'utf8'));
    approval.doc_ref = `drop://sha256:${doc.hash}`;
    const ev = this.daemon.emit('mutation.committed', { payload: { type: 'approval_staged', approval } });
    approval.staged_seq = ev.seq;
    return approval;
  }

  // Apply a staged approval: guard first (target hash must still match),
  // then mutate through the normal ledger-gated path, then record the outcome.
  applyStaged({ approvalId, core, body, reason = '' }) {
    const appr = (this.daemon.state.approvals ?? {})[approvalId];
    if (!appr) throw new LifecycleError(`no such approval: ${approvalId}`);
    if (appr.status !== 'staged') throw new LifecycleError(`approval ${approvalId} is ${appr.status}, not staged`);
    const cur = this.current(appr.asset_id);
    if (!cur) throw new LifecycleError(`approval target vanished: ${appr.asset_id}`);
    const nowHash = this._fullBodyHash(cur);
    if (nowHash !== appr.target_hash) {
      this.daemon.emit('mutation.committed', {
        payload: { type: 'approval_rejected_stale', approval_id: approvalId, asset_id: appr.asset_id, staged_hash: appr.target_hash, current_hash: nowHash },
      });
      throw new StaleApprovalError(
        `stale approval ${approvalId}: target ${appr.asset_id} changed since staging (${appr.target_hash} -> ${nowHash}) — re-stage`,
      );
    }
    const mut = this.mutate({ assetId: appr.asset_id, core, body, reason: reason || `staged approval ${approvalId}` });
    this.daemon.emit('mutation.committed', {
      payload: { type: 'approval_applied', approval_id: approvalId, asset_id: appr.asset_id, to_version: mut.payload.to_version },
    });
    return mut;
  }

  _fullBodyHash(cur) {
    const m = DROP_REF.exec(cur.full_body_ref ?? '');
    if (!m) throw new LifecycleError(`asset ${cur.manifest?.asset_id} has no resolvable full-body ref`);
    const buf = this.daemon.cas.get(m[1]);
    if (buf === null) throw new LifecycleError('CAS miss for full body');
    return 'sha256:' + sha256(buf);
  }
}