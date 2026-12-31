// Context compiler (plan §5). Context is a query result: a deterministic,
// budgeted graph compilation that emits a manifest (§0 invariant 2).
//
//   compile(node, step):
//     snap  = graph.pin_snapshot()             # immutable for this step
//     pins  = resolve_pins(node, snap)         # re-read from disk, hash-checked
//     avail = budget(node) - tokens(pins) - reserves
//     for slot in order:
//         cands = rank(select(slot, snap), step, spec)
//         fill(slot, cands, min(slot.cap, avail)); avail -= used(slot)
//     emit ContextManifest(...)
//     if overflow: descend ladder (§5.4)
//
// Cache-stability rules (§5.3): no timestamps/random IDs/volatile strings in
// the pinned prefix; fixed slot order; deterministic intra-slot ordering
// (sort by hash/ID, never dict iteration); prefix_hash logged per step.
// Pins are never dropped (§0 invariant 7); pins alone exceeding budget is a
// spec/routing failure surfaced immediately (§5.4).
import { validate } from '../contracts/registry.js';
import { stableStringify, sha256, sha256Text } from '../util.js';
import { estimateTokens, tokenAccounting } from './tokens.js';
import { parseViewSpec, defaultViewSpec, viewspecHash } from './viewspec.js';
import { AssetStore } from '../assets/store.js';

export class SpecRoutingError extends Error {
  constructor(message, detail = null) {
    super(message);
    this.name = 'SpecRoutingError';
    this.detail = detail;
  }
}

const DEFAULT_SLOT_CAP_FRACTIONS = {
  soul: null,            // governed by asset_class_caps
  agent: null,
  spec: null,            // pinned; must fit or hard-fail
  skill_index: 0.05,
  skill_body: null,      // governed by asset_class_caps
  state: 0.15,
  evidence: 0.25,
  inbox: 0.10,
  recent: 0.30,
};

export class ContextCompiler {
  constructor(daemon, {
    config = {},
    viewspec = null,
    grants = null,
    assets = null,
    contextLimit = 32768,   // measured context limit of the bound model (M6 grounds this)
  } = {}) {
    this.daemon = daemon;
    this.config = config ?? {};
    const b = this.config.budgets ?? {};
    this.contextUseRatio = b.context_use_ratio ?? 0.70;
    this.outputReserve = b.output_reserve ?? 4096;
    this.toolReserve = b.tool_reserve ?? 2048;
    this.slotCapFractions = { ...DEFAULT_SLOT_CAP_FRACTIONS, ...(b.slot_caps ?? {}) };
    this.assetClassCaps = b.asset_class_caps ?? { soul: 1500, agent: 1500, skill_body: 2500 };
    this.contextLimit = contextLimit;
    this.viewspec = viewspec ? parseViewSpec(viewspec) : defaultViewSpec();
    this.assets = assets ?? new AssetStore(daemon, { classCaps: this.assetClassCaps });
    this.grants = grants;
    // Extra selectors can be registered: compiler.selectors['name'] = fn(node, snap, vs) -> [items]
    this.selectors = {};
  }

  // §5.2 budget derivation: measured_context_limit × ratio − reserves.
  budgetTokens() {
    return Math.max(0, Math.floor(this.contextLimit * this.contextUseRatio) - this.outputReserve - this.toolReserve);
  }

  // ---- content resolution --------------------------------------------------

  // Resolve a ref to {content, hash}. Handles drop://, cas://, virtual://
  // (content carried inline on the item), and ctx://fetch reload pointers.
  resolveRef(ref, inlineContent = null) {
    if (ref && ref.startsWith('virtual://')) {
      const content = inlineContent ?? '';
      return { content, hash: 'sha256:' + sha256(Buffer.from(content, 'utf8')) };
    }
    if (ref && ref.startsWith('ctx://fetch/')) {
      const r = this.assets.fetch(ref);
      return { content: r.content, hash: r.hash };
    }
    const m = /^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/.exec(ref ?? '');
    if (m) {
      const buf = this.daemon.cas.get(m[1]);
      if (buf === null) return null;
      return { content: buf.toString('utf8'), hash: 'sha256:' + sha256(buf) };
    }
    return null;
  }

  // ---- slot selection (deterministic; §5.3 ordering rules) -----------------

  select(slotName, node, vs) {
    if (this.selectors[slotName]) return this.selectors[slotName](node, this.daemon.state, vs, this);
    switch (slotName) {
      case 'soul': return this._selectAttachedClass(node, 'soul', vs, true);
      case 'agent': return this._selectAttachedClass(node, 'agent', vs, true);
      case 'spec': return this._selectSpec(node);
      case 'skill_index': return this._selectSkillIndex(node);
      case 'skill_body': return this._selectAttachedClass(node, 'skill', vs, true, true);
      case 'state': return this._selectState(node);
      case 'evidence': return this._selectEvidence(node);
      case 'inbox': return this._selectInbox(node);
      case 'recent': return this._selectRecent(node, vs);
      default: return [];
    }
  }

  _attachedAssets(node, predicate) {
    const out = [];
    for (const a of node.active_attaches ?? []) {
      const rec = this.daemon.state.assets[a.asset_id];
      if (!rec || rec.version_hash !== a.version_hash) continue; // stale attach
      if (!predicate(rec, a)) continue;
      out.push({ rec, attach: a });
    }
    // Deterministic: sort by asset_id then version_hash — never dict order.
    out.sort((x, y) => (x.rec.manifest.asset_id < y.rec.manifest.asset_id ? -1
      : x.rec.manifest.asset_id > y.rec.manifest.asset_id ? 1
        : (x.rec.version_hash < y.rec.version_hash ? -1 : 1)));
    return out;
  }

  _selectAttachedClass(node, cls, vs, withBody, skillBodies = false) {
    const items = [];
    const attached = this._attachedAssets(node, (rec, a) => rec.manifest.class === cls && (!skillBodies || a.with_body !== false));
    for (const { rec, attach } of attached) {
      const bodyRef = rec.manifest.tiers?.body?.ref ?? rec.body_ref;
      if (!bodyRef) continue;
      const resolved = this.resolveRef(bodyRef);
      if (!resolved) continue;
      items.push({
        ref: bodyRef,
        hash: resolved.hash,
        tokens: estimateTokens(resolved.content),
        _content: resolved.content,
        _asset_id: rec.manifest.asset_id,
        _version_hash: rec.version_hash,
        _volatile: false,
      });
    }
    return items;
  }

  _selectSpec(node) {
    if (!node.spec) return [];
    const content = stableStringify(node.spec);
    return [{
      ref: 'virtual://spec',
      hash: 'sha256:' + sha256(Buffer.from(content, 'utf8')),
      tokens: estimateTokens(content),
      _content: content,
      _volatile: false,
    }];
  }

  _selectSkillIndex(node) {
    const items = [];
    for (const { rec } of this._attachedAssets(node, (r) => r.manifest.class === 'skill')) {
      const m = rec.manifest;
      const line = `- ${m.asset_id}@${rec.version_hash} purpose="${m.purpose}" triggers=[${(m.triggers ?? []).join(',')}] index_tokens=${m.tiers?.index?.tokens ?? '?'}`;
      items.push({
        ref: `virtual://skill_index/${m.asset_id}`,
        hash: 'sha256:' + sha256Text(line),
        tokens: estimateTokens(line),
        _content: line,
        _asset_id: m.asset_id,
        _volatile: false,
      });
    }
    return items;
  }

  _selectState(node) {
    const st = this.daemon.state;
    const lines = [`node ${node.id} kind=${node.kind} status=${node.status}`];
    if (node.parent && st.nodes[node.parent]) {
      const p = st.nodes[node.parent];
      lines.push(`parent ${p.id} kind=${p.kind} status=${p.status}`);
    }
    const childEdges = st.edges.filter((e) => e.src === node.id).sort((a, b) => a.seq - b.seq);
    for (const e of childEdges) {
      lines.push(`edge ${e.kind} -> ${e.dst} (seq ${e.seq})`);
    }
    const parentEdges = st.edges.filter((e) => e.dst === node.id).sort((a, b) => a.seq - b.seq);
    for (const e of parentEdges) {
      lines.push(`edge ${e.src} -${e.kind}-> (seq ${e.seq})`);
    }
    // Deterministic, volatile-free: no heartbeats, no timestamps (§5.3).
    const content = lines.join('\n');
    return [{
      ref: 'virtual://state',
      hash: 'sha256:' + sha256(Buffer.from(content, 'utf8')),
      tokens: estimateTokens(content),
      _content: content,
      _volatile: true,
    }];
  }

  _selectEvidence(node) {
    const st = this.daemon.state;
    const arts = Object.values(st.artifacts)
      .sort((a, b) => (b.event_seq - a.event_seq) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
    return arts.map((a) => {
      const line = `- ${a.hash} schema=${a.schema ?? '?'} producer=${a.producer ?? '?'} bytes=${a.bytes}`;
      return {
        ref: a.hash.startsWith('cas://') ? a.hash : `cas://sha256:${a.hash.replace(/^sha256:/, '')}`,
        hash: a.hash.startsWith('sha256:') ? a.hash : 'sha256:' + a.hash,
        tokens: estimateTokens(line),
        _content: line,
        _refOnly: `evidence ref ${a.hash} (${a.schema ?? 'unknown'})`,
        _volatile: true,
      };
    });
  }

  _selectInbox(node) {
    return (node.inbox ?? [])
      .filter((u) => !u.consumed)
      .sort((a, b) => a.seq - b.seq)
      .map((u) => {
        const line = `[inbox ${u.id}] from=${u.from ?? '?'} type=${u.type}: ${u.summary}`;
        return {
          ref: `virtual://inbox/${u.id}`,
          hash: 'sha256:' + sha256Text(line),
          tokens: estimateTokens(line),
          _content: line,
          _volatile: true,
        };
      });
  }

  _selectRecent(node, vs) {
    const window = vs.windows?.recent ?? 20;
    const st = this.daemon.state;
    const msgs = Object.values(st.messages)
      .filter((m) => m.node === node.id && !m.compacted)
      .sort((a, b) => b.seq - a.seq)   // recency first, deterministic by seq
      .slice(0, window)
      .sort((a, b) => a.seq - b.seq);  // emit oldest->newest for reading order
    const items = [];
    for (const m of msgs) {
      const resolved = m.body_ref ? this.resolveRef(m.body_ref) : null;
      const content = resolved ? resolved.content : `[message ${m.id} body unavailable]`;
      items.push({
        ref: m.body_ref ?? `virtual://message/${m.id}`,
        hash: resolved ? resolved.hash : 'sha256:' + sha256Text(content),
        tokens: estimateTokens(content),
        _content: content,
        _message_id: m.id,
        _seq: m.seq,
        _volatile: true,
      });
    }
    return items;
  }

  // ---- caps ----------------------------------------------------------------

  slotCap(slotName, budget) {
    const frac = this.slotCapFractions[slotName];
    if (frac != null) return Math.floor(budget * frac);
    if (slotName === 'soul' || slotName === 'agent') return this.assetClassCaps[slotName] ?? 1500;
    if (slotName === 'skill_body') return this.assetClassCaps.skill_body ?? 2500;
    return Math.floor(budget * 0.1);
  }

  // ---- pins ----------------------------------------------------------------

  // §5.2: pins re-read from disk, hash-checked. §0.7: never silently dropped.
  resolvePins(node, vs) {
    const pins = [];
    for (const slot of vs.slots) {
      if (!slot.pin) continue;
      const cands = this.select(slot.name, node, vs);
      for (const item of cands) {
        if (item.ref.startsWith('drop://') || item.ref.startsWith('cas://')) {
          const resolved = this.resolveRef(item.ref);
          if (!resolved) throw new SpecRoutingError(`pin unresolvable: ${slot.name} ${item.ref}`);
          if (resolved.hash !== item.hash) {
            throw new SpecRoutingError(`pin hash mismatch in ${slot.name}: manifest ${item.hash}, disk ${resolved.hash}`);
          }
        }
        pins.push({ slot: slot.name, item });
      }
    }
    return pins;
  }

  // ---- the compile ---------------------------------------------------------

  compile(nodeId, { step = 1, viewspec = null } = {}) {
    const node = this.daemon.state.nodes[nodeId];
    if (!node) throw new SpecRoutingError(`no such node: ${nodeId}`);
    const vs = viewspec ? parseViewSpec(viewspec) : this.viewspec;
    const vsHash = viewspecHash(vs);
    const snapSeq = this.daemon.state.seq;          // pinned snapshot for this step
    const budget = this.budgetTokens();

    // 1. Full deterministic selection per slot.
    const full = new Map();
    for (const slot of vs.slots) {
      full.set(slot.name, {
        slot,
        cands: this.select(slot.name, node, vs),
        cap: this.slotCap(slot.name, budget),
      });
    }

    // 2. Pins: re-read + hash-check; pins alone over budget = immediate failure.
    const pins = this.resolvePins(node, vs);
    const pinTokens = pins.reduce((s, p) => s + p.item.tokens, 0);
    if (pinTokens > budget) {
      throw new SpecRoutingError(
        `pins alone exceed budget (${pinTokens} > ${budget}) — spec/routing failure`,
        { pinTokens, budget },
      );
    }

    // 3. Overflow ladder (§5.4) — ordered, deterministic, receipted. Cycles
    //    rungs 1–5 while any rung still reduces the total; a rung that cannot
    //    reduce further is marked exhausted. Rungs 6–7 are process actions
    //    (proposal / escalation request) that run before the rung-8 block.
    const overflow = [];
    const totalOf = () => {
      let t = pinTokens;
      for (const [, e] of full) {
        if (e.slot.pin) continue;
        t += Math.min(sumTokens(e.cands), e.cap);
      }
      return t;
    };
    const ladderCtx = { full, vs, node, overflow, pins };
    const exhausted = new Set();
    let progress = true;
    while (totalOf() > budget && progress) {
      progress = false;
      for (let rung = 1; rung <= 5; rung++) {
        if (exhausted.has(rung)) continue;
        const before = totalOf();
        this._applyRung(rung, ladderCtx);
        if (totalOf() < before) progress = true;
        else exhausted.add(rung);
      }
    }
    if (totalOf() > budget) {
      this._applyRung(6, ladderCtx);   // decompose proposal (receipted)
      this._applyRung(7, ladderCtx);   // escalation request (receipted)
      const err = new SpecRoutingError('overflow ladder exhausted — task must block with report (rung 8)', {
        budget, total: totalOf(), overflow,
      });
      err.ladder = overflow;
      throw err;
    }

    // 4. Fill with budget accounting (fixed order; deterministic).
    const slotsOut = [];
    const omitted = [];
    const rendered = {};
    const reloadPointers = [];
    let avail = budget - pinTokens;
    for (const slot of vs.slots) {
      const e = full.get(slot.name);
      // Pins are never dropped (§0.7): a pinned slot's cap is raised to cover
      // its full selection; resolvePins already hard-failed if pins alone
      // exceed the budget. Unpinned slots fill to min(cap, remaining avail).
      if (slot.pin) e.cap = Math.max(e.cap, sumTokens(e.cands));
      const cap = slot.pin ? e.cap : Math.min(e.cap, Math.max(0, avail));
      let used = 0;
      const items = [];
      const contentParts = [];
      for (const item of e.cands) {
        if (used + item.tokens <= cap) {
          items.push(thinItem(item));
          used += item.tokens;
          contentParts.push(item._content ?? '');
          if (item.ref.startsWith('ctx://fetch/')) reloadPointers.push(item.ref);
        } else {
          omitted.push({ ref: item.ref, reason: 'budget' });
        }
      }
      rendered[slot.name] = contentParts.join('\n');
      slotsOut.push({
        name: slot.name,
        selector_hash: 'sha256:' + sha256Text(slot.select),
        items,
        cap: e.cap,
        used,
      });
      if (!slot.pin) avail -= used;
    }

    // 5. Manifest (§4.9) — complete, schema-validated, CAS-dropped, ledgered.
    const prefixSlots = vs.slots.filter((s) => s.pin);
    const prefixCanonical = stableStringify(prefixSlots.map((s) => {
      const e = full.get(s.name);
      return { name: s.name, items: e.cands.map((i) => ({ ref: i.ref, hash: i.hash, tokens: i.tokens })) };
    }));
    const prefixHash = 'sha256:' + sha256(Buffer.from(prefixCanonical, 'utf8'));

    const manifest = {
      step_ref: `${nodeId}:step:${step}`,
      view_spec_hash: vsHash,
      graph_snapshot_seq: snapSeq,
      slots: slotsOut,
      omitted,
      pins: pins.map((p) => p.item.ref),
      prefix_hash: prefixHash,
      token_accounting: tokenAccounting(),
      cache_counters: { read: null, write: null },
    };
    validate('context_manifest', manifest);

    const manifestText = stableStringify(manifest);
    const drop = this.daemon.cas.put(Buffer.from(manifestText, 'utf8'));
    const manifestRef = `cas://sha256:${drop.hash}`;
    const tokensTotal = pinTokens + slotsOut.reduce((s, x) => s + x.used, 0);

    this.daemon.emit('view.compiled', {
      node_id: nodeId,
      payload: {
        step,
        manifest_ref: manifestRef,
        prefix_hash: prefixHash,
        tokens_total: tokensTotal,
        budget,
        overflow,
        reload_pointers: reloadPointers,
      },
      refs: [manifestRef],
    });

    return {
      manifest,
      manifest_ref: manifestRef,
      prefix_hash: prefixHash,
      rendered,
      overflow,
      reload_pointers: reloadPointers,
      tokens_total: tokensTotal,
      budget,
      snapSeq,
    };
  }

  // ---- overflow ladder rungs (§5.4) ----------------------------------------

  _applyRung(rung, ctx) {
    const { full, overflow, node } = ctx;
    switch (rung) {
      case 1: {
        // Evidence excerpts → refs only, lowest-ranked first.
        const e = full.get('evidence');
        if (!e) return;
        if (!e._refsOnly) {
          e.cands = e.cands.map((i) => ({
            ...i,
            tokens: estimateTokens(i._refOnly ?? i.ref),
            _content: i._refOnly ?? i.ref,
            _refsOnly: true,
          }));
          e._refsOnly = true;
          overflow.push({ rung: 1, action: 'evidence_to_refs', detail: `${e.cands.length} excerpts reduced to refs` });
        } else {
          // Still over: drop lowest-ranked (tail of ranked order) one at a time.
          if (e.cands.length) {
            const dropped = e.cands.pop();
            e._dropped = e._dropped ?? [];
            e._dropped.push(dropped);
            overflow.push({ rung: 1, action: 'evidence_dropped', detail: dropped.ref });
          }
        }
        break;
      }
      case 2: {
        // Attached skill bodies → reload pointers (index retained; body via ctx.fetch).
        const e = full.get('skill_body');
        if (!e || e._pointered) return;
        e.cands = e.cands.map((i) => {
          const pointer = AssetStore.pointerRef(i._asset_id, i._version_hash);
          const line = `[reload pointer] ${pointer} (body via ctx.fetch)`;
          return {
            ref: pointer,
            hash: i.hash,
            tokens: estimateTokens(line),
            _content: line,
            _pointer: true,
            _volatile: false,
          };
        });
        e._pointered = true;
        overflow.push({ rung: 2, action: 'skill_bodies_to_reload_pointers', detail: `${e.cands.length} bodies replaced` });
        break;
      }
      case 3: {
        // Compact the unpinned recent span: halve the window, oldest first.
        const e = full.get('recent');
        if (!e || !e.cands.length) return;
        const keep = Math.ceil(e.cands.length / 2);
        const dropped = e.cands.slice(0, e.cands.length - keep);
        e.cands = e.cands.slice(e.cands.length - keep);
        e._dropped = (e._dropped ?? []).concat(dropped);
        overflow.push({ rung: 3, action: 'recent_span_compacted', detail: `dropped ${dropped.length} oldest messages` });
        break;
      }
      case 4: {
        // Graph slice → delta since last step.
        const e = full.get('state');
        if (!e || e._delta) return;
        const node2 = this.daemon.state.nodes[node.id];
        const line = `[state delta] ${node2.id} status=${node2.status} attaches=${(node2.active_attaches ?? []).length} inbox=${(node2.inbox ?? []).filter((u) => !u.consumed).length}`;
        e.cands = [{
          ref: 'virtual://state/delta',
          hash: 'sha256:' + sha256Text(line),
          tokens: estimateTokens(line),
          _content: line,
          _volatile: true,
        }];
        e._delta = true;
        overflow.push({ rung: 4, action: 'state_to_delta', detail: 'graph slice reduced to delta line' });
        break;
      }
      case 5: {
        // Detach non-required assets (logged, re-attachable).
        const required = new Set((node.spec?.required_assets ?? []).map((r) => r.split('@')[0]));
        const detachable = (node.active_attaches ?? [])
          .filter((a) => {
            const rec = this.daemon.state.assets[a.asset_id];
            return rec && rec.manifest.class === 'skill' && !required.has(a.asset_id);
          });
        if (!detachable.length) return;
        for (const a of detachable) {
          this.assets.detach(node.id, a.asset_id, { reason: 'overflow-rung5' });
          overflow.push({ rung: 5, action: 'asset_detached', detail: a.asset_id });
        }
        // Rebuild skill slots from the (now smaller) attach list.
        const vs = ctx.vs;
        full.set('skill_index', { slot: vs.slots.find((s) => s.name === 'skill_index'), cands: this.select('skill_index', this.daemon.state.nodes[node.id], vs), cap: full.get('skill_index')?.cap ?? 0 });
        full.set('skill_body', { slot: vs.slots.find((s) => s.name === 'skill_body'), cands: this.select('skill_body', this.daemon.state.nodes[node.id], vs), cap: full.get('skill_body')?.cap ?? 0 });
        break;
      }
      case 6: {
        // Decompose into subtasks with narrower views (proposal; spawn is M5).
        if (ctx._decomposed) return;
        this.daemon.emit('proposal.created', {
          node_id: node.id,
          payload: { type: 'decompose', reason: 'context_overflow', detail: 'subtasks with narrower views proposed' },
        });
        ctx._decomposed = true;
        overflow.push({ rung: 6, action: 'decompose_proposed', detail: 'proposal.created emitted' });
        break;
      }
      case 7: {
        // Route to a larger-context binding whose measured profile qualifies (M6).
        if (ctx._routed) return;
        this.daemon.emit('route.decided', {
          node_id: node.id,
          payload: { decision: 'context_escalation_requested', reason: 'overflow_ladder', alternatives: [], binding: null },
        });
        ctx._routed = true;
        overflow.push({ rung: 7, action: 'route_escalation_requested', detail: 'route.decided emitted; router lands in M6' });
        break;
      }
      default:
        break;
    }
  }
}

function sumTokens(items) {
  return items.reduce((s, i) => s + i.tokens, 0);
}

// Manifest items are thin: ref/hash/tokens only (§4.9).
function thinItem(item) {
  return { ref: item.ref, hash: item.hash, tokens: item.tokens };
}