// Review nodes and the learning loop (plan §15, milestone M7).
//
// A Review node spawns post-task (inputs: transcript ref + acceptance
// receipts + spec — all must resolve in CAS) and produces PROPOSALS only:
// skill.create, skill.patch, memory.propose. The learning gate: every proposed
// lesson must cite an acceptance or test receipt, or be tagged
// unverified_lesson and barred from auto-attach and from publishing.
// Proposals -> root curation -> immutable published version. Ungated publish
// is impossible: curate() requires a Root node, a verified proposal, and an
// evidence ref on the decision itself. Review may run on a cheaper measured
// tier since it only proposes — that is a routing concern, not a gate concern.
import { uuid } from '../util.js';
import { AssetStore } from './store.js';
import { MemoryStore } from '../memory/entries.js';

export class LearningError extends Error {}

const PROPOSAL_KINDS = ['skill.create', 'skill.patch', 'memory.propose'];
const DROP_REF = /^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/;

export class Learning {
  constructor(daemon, { store = null, memory = null } = {}) {
    this.daemon = daemon;
    this.store = store ?? new AssetStore(daemon);
    this.memory = memory ?? new MemoryStore(daemon);
  }

  _requireRef(ref, what) {
    const m = DROP_REF.exec(ref ?? '');
    if (!m) throw new LearningError(`malformed ${what} ref: ${ref}`);
    if (this.daemon.cas.get(m[1]) === null) throw new LearningError(`${what} ref unresolved: ${ref}`);
  }

  // ---- review node --------------------------------------------------------
  spawnReview({ rootNode, taskId = null, transcriptRef, acceptanceRefs = [], specRef = null, bindingRef = null }) {
    const root = this.daemon.state.nodes[rootNode];
    if (!root || root.kind !== 'Root') throw new LearningError('review spawn requires a Root node');
    this._requireRef(transcriptRef, 'transcript');
    for (const r of acceptanceRefs) this._requireRef(r, 'acceptance');
    if (specRef) this._requireRef(specRef, 'spec');
    const reviewId = 'review_' + uuid();
    this.daemon.emit('node.created', {
      node_id: reviewId,
      payload: { kind: 'Review', parent: taskId ?? rootNode, status: 'running', spec: null, binding_ref: bindingRef },
    });
    this.daemon.emit('edge.created', { payload: { src: rootNode, dst: reviewId, kind: 'owns' } });
    return { reviewId, inputs: { transcript_ref: transcriptRef, acceptance_refs: acceptanceRefs, spec_ref: specRef } };
  }

  // ---- proposals (the learning gate) ---------------------------------------
  propose({ reviewNode, kind, payload, evidenceRefs = [], transcriptRef = null }) {
    const node = this.daemon.state.nodes[reviewNode];
    if (!node || node.kind !== 'Review') throw new LearningError('proposals come from Review nodes only');
    if (!PROPOSAL_KINDS.includes(kind)) throw new LearningError(`unknown proposal kind: ${kind}`);

    // Learning gate (§15): every proposed lesson must cite an acceptance or
    // test receipt — refs must resolve — or be tagged unverified_lesson and
    // barred from auto-attach/publish.
    const cited = (evidenceRefs ?? []).filter(Boolean);
    for (const r of cited) this._requireRef(r, 'evidence');
    const verified = cited.length > 0;

    const proposalId = 'prop_' + uuid();
    const doc = {
      proposal_id: proposalId,
      review_node: reviewNode,
      kind,
      payload: payload ?? {},
      evidence_refs: cited,
      transcript_ref: transcriptRef,
      verified,
      unverified_lesson: !verified,
      status: verified ? 'proposed' : 'proposed_unverified',
      memory_id: null,
    };
    if (kind === 'memory.propose') {
      // memory lessons delegate to the memory store's pending path; promotion
      // stays behind the existing root-curation gate.
      const draft = this.memory.propose({
        value: String(payload?.value ?? ''),
        producer: reviewNode,
        task: payload?.task ?? null,
        key: payload?.key ?? null,
        evidence_refs: cited,
        scope: 'task',
        confidence: payload?.confidence ?? 0.5,
        tags: payload?.tags ?? [],
      });
      doc.memory_id = draft.id;
    }
    const ev = this.daemon.emit('proposal.created', { node_id: reviewNode, payload: doc, refs: cited });
    return { ...doc, created_seq: ev.seq };
  }

  // ---- curation (the only path to a published version) ----------------------
  curate({ proposalId, rootId, decision, evidenceRef = null, reason = '' }) {
    const root = this.daemon.state.nodes[rootId];
    if (!root || root.kind !== 'Root') throw new LearningError('curation requires a Root node');
    if (!['publish', 'reject', 'merge'].includes(decision)) throw new LearningError(`unknown decision: ${decision}`);
    const prop = (this.daemon.state.proposals ?? {})[proposalId];
    if (!prop) throw new LearningError(`no such proposal: ${proposalId}`);
    if (['published', 'rejected', 'merged'].includes(prop.status)) {
      throw new LearningError(`proposal ${proposalId} already ${prop.status}`);
    }

    // Publish gate: verified proposals only, and the curation decision itself
    // carries an evidence ref. Ungated publish is impossible.
    let published = null;
    if (decision === 'publish' || decision === 'merge') {
      if (prop.unverified_lesson) {
        throw new LearningError(`proposal ${proposalId} is unverified_lesson — barred from publish/auto-attach; re-propose citing acceptance/test evidence`);
      }
      if (!evidenceRef) throw new LearningError('curation publish requires an evidence ref (no ungated publish)');
      this._requireRef(evidenceRef, 'curation evidence');

      if (prop.kind === 'memory.propose') {
        published = { kind: 'memory', entry: this.memory.promote(prop.memory_id, { rootId, evidence_ref: evidenceRef }) };
      } else {
        const pcore = { ...(prop.payload?.core ?? {}) };
        const origin = prop.payload?.origin ?? {};
        const supersedes = decision === 'merge'
          ? (this.daemon.state.assets[pcore.asset_id]?.version_hash ?? null)
          : (pcore.supersedes ?? null);
        published = {
          kind: 'asset',
          asset: this.store.register(pcore, prop.payload?.body, {
            author: origin.author ?? prop.review_node,
            license: origin.license ?? null,
            source_ref: origin.source_ref ?? null,
            supersedes,
            presetRefs: (prop.payload?.references ?? []).map((r) => ({ ref: r.ref, tokens: r.tokens ?? null })),
          }),
        };
      }
    }

    const ev = this.daemon.emit('mutation.committed', {
      node_id: rootId,
      payload: {
        type: 'proposal_curated', proposal_id: proposalId, decision,
        evidence_ref: evidenceRef, reason,
        published_asset: published?.kind === 'asset'
          ? { asset_id: published.asset.asset_id, version_hash: published.asset.version_hash }
          : null,
        published_memory: published?.kind === 'memory' ? { id: published.entry.id } : null,
      },
    });
    return { decision, published, event: ev };
  }
}