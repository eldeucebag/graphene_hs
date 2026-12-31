// Corpus distillation (plan §15, milestone M7): ingest a corpus into a lean
// skill + index + per-topic references — distilled, not reproduced — entering
// as a PROPOSAL through the learning gate. Origin, license, and hashes are
// recorded; nothing publishes without root curation + evidence.
//
// Distillation is structural and deterministic (no model calls): per topic,
// keep the header + first substantive paragraph (capped) + leading bullets.
// A model tier may later rewrite the synopsis through the same proposal gate.
import { Learning } from './learning.js';

export class CorpusError extends Error {}

const DROP_REF = /^(?:drop|cas):\/\/sha256:([0-9a-f]{64})$/;
const EXCERPT_CAP = 220;

export function distillSections(text) {
  const topics = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    const m = /^(#{1,3})\s+(.+)$/.exec(line);
    if (m) {
      cur = { title: m[2].trim(), level: m[1].length, lines: [] };
      topics.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  if (!topics.length && String(text).trim()) topics.push({ title: 'untitled', level: 1, lines: String(text).split('\n') });
  return topics.map((t) => {
    const substantive = t.lines.map((l) => l.trim()).filter(Boolean);
    const para = substantive[0] ?? '';
    const excerpt = para.length > EXCERPT_CAP ? para.slice(0, EXCERPT_CAP - 1) + '…' : para;
    const headers = substantive.filter((l) => /^[-*]\s+/.test(l)).slice(0, 6);
    const distilled = [t.title, excerpt, ...headers].filter(Boolean).join('\n');
    return { title: t.title, excerpt, headers, distilled, tokens_estimate: Math.ceil(distilled.length / 4) };
  });
}

export class CorpusIngest {
  constructor(daemon, { learning = null } = {}) {
    this.daemon = daemon;
    this.learning = learning ?? new Learning(daemon);
  }

  // Ingest → proposal (never direct publish). `corpusRef` is a CAS drop of
  // the raw corpus (provenance); the distilled per-topic references are new
  // drops; the skill body is the lean index.
  ingest({ reviewNode, assetId = 'skill://corpus-digest', corpusRef, origin = {}, purpose = null }) {
    const m = DROP_REF.exec(corpusRef ?? '');
    if (!m) throw new CorpusError('corpus_ref must be a sha256 drop ref');
    const buf = this.daemon.cas.get(m[1]);
    if (buf === null) throw new CorpusError('corpus_ref unresolved');
    const raw = buf.toString('utf8');
    const topics = distillSections(raw);
    if (!topics.length) throw new CorpusError('corpus distilled to zero topics');

    const refs = topics.map((t, i) => {
      const d = this.daemon.cas.put(Buffer.from(t.distilled, 'utf8'));
      return { topic: t.title, ref: `drop://sha256:${d.hash}`, tokens: t.tokens_estimate, index: i };
    });

    const indexLines = topics.map((t) => `- ${t.title} (${t.tokens_estimate} tok)`).join('\n');
    const body = [
      `# ${assetId.replace(/^skill:\/\//, '')}`,
      '',
      `Distilled from ${topics.length} corpus topics. Per-topic references carry the detail; this body is the index.`,
      '',
      indexLines,
      '',
    ].join('\n');

    const core = {
      asset_id: assetId,
      class: 'skill',
      scope: 'project',
      precedence: 100,
      purpose: purpose ?? `corpus digest: ${topics.length} topics`,
      triggers: ['recall'],
      required_tools: ['ctx.fetch'],
      conflicts_with: [],
      depends_on: [],
    };

    // enters as a PROPOSAL through the learning gate — the corpus drop itself
    // is the cited evidence; origin/license/hash recorded (§15).
    const proposal = this.learning.propose({
      reviewNode,
      kind: 'skill.create',
      payload: {
        core,
        body,
        references: refs.map((r) => ({ ref: r.ref, tokens: r.tokens })),
        topics: refs.map((r) => ({ topic: r.topic, index: r.index })),
        corpus: { ref: corpusRef, topics: topics.length, raw_hash: corpusRef },
        origin: { author: origin.author ?? 'corpus-ingest', license: origin.license ?? null, source_ref: corpusRef },
      },
      evidenceRefs: [corpusRef],
    });
    return { proposal, topics, refs, body, raw_tokens: Math.ceil(raw.length / 4) };
  }
}