// Inbox delivery (plan §4.4, §0.4, §9).
//
// Cross-edge messages (claims, updates) reach a parent ONLY with their
// verification receipt set attached — deliverUpdate() refuses a message with
// no receipts. Delivery is queued and surfaces at the parent's turn boundary
// (beginTurn), never mid-generation. Parents consume inbox items explicitly;
// consumed items drop out of the compiler's inbox slot.
import { uuid } from '../util.js';
import { verifyMessage } from '../verify/registry.js';

export class InboxError extends Error {}

// Emit a cross-edge message, run the verification ladder over it, and — only
// if at least one receipt came back — deliver it to the target's inbox queue.
// Returns {messageEvent, receipts, result, delivered}.
export function submitMessage(daemon, {
  from, to, kind = 'report', payload, spec = null,
  verifierNode, runner = null, semanticVerifier = null,
  tiers, samplingRate = 0.10, messageId = null, deliver = true,
}) {
  if (!from || !to) throw new InboxError('submitMessage requires from + to');
  const msgId = messageId ?? ('msg_' + uuid());

  // The message itself is a ledger event first (durable, checksummed).
  const messageEvent = daemon.emit('claim.sent', {
    node_id: from,
    payload: { id: msgId, from, to, kind, task_id: payload.task_id ?? null, acceptance_results: payload.acceptance_results ?? [], receipt_refs: [] },
  });

  // Verification ladder — receipts are produced before any delivery.
  const { receipts, result } = verifyMessage(daemon, {
    messageEvent, msgId, from, to, kind, payload, spec,
    verifierNode, runner, semanticVerifier, tiers, samplingRate,
  });

  // §0.4 invariant: no receipts, no inbox entry.
  if (!receipts.length) {
    return { msgId, messageEvent, receipts, result, delivered: false, refused: 'no receipts produced' };
  }

  let deliveredEvent = null;
  if (deliver) {
    deliveredEvent = daemon.emit('update.delivered', {
      node_id: null,
      payload: {
        id: msgId,
        to_node: to,
        from_node: from,
        kind,
        type: kind === 'update' ? 'status' : 'artifact_ready',
        summary: String(payload.summary ?? payload.result ?? payload.goal ?? msgId).slice(0, 200),
        receipts: receipts.map((r) => ({ receipt_id: r.receipt.receipt_id, check_id: r.receipt.check_id, tier: r.receipt.tier, result: r.receipt.result, event_ref: `event://${r.event_id}` })),
        result,
        actionable: result !== 'fail',
      },
      refs: receipts.map((r) => `event://${r.event_id}`),
    });
  }

  return { msgId, messageEvent, receipts, result, delivered: !!deliveredEvent, deliveredEvent };
}

// Turn boundary: the set of unconsumed inbox items a node may act on.
// Mid-generation messages stay queued until the next beginTurn call.
export function beginTurn(daemon, nodeId) {
  const node = daemon.state.nodes[nodeId];
  if (!node) throw new InboxError(`no such node: ${nodeId}`);
  return (node.inbox ?? []).filter((u) => !u.consumed);
}

// Consume one inbox item at a turn boundary (ledgered).
export function consumeItem(daemon, nodeId, itemId) {
  const node = daemon.state.nodes[nodeId];
  if (!node) throw new InboxError(`no such node: ${nodeId}`);
  const item = (node.inbox ?? []).find((u) => u.id === itemId && !u.consumed);
  if (!item) throw new InboxError(`inbox item not found or already consumed: ${itemId}`);
  return daemon.emit('inbox.consumed', { node_id: nodeId, payload: { id: itemId } });
}

// Receipt-set completeness check for an inbox item: every receipt ref must
// resolve to a verify.result event whose payload validates.
export function inboxItemReceipted(daemon, item) {
  if (!Array.isArray(item.receipts) || item.receipts.length === 0) {
    return { ok: false, reason: 'no receipts attached' };
  }
  for (const r of item.receipts) {
    const evId = (r.event_ref ?? '').replace(/^event:\/\//, '');
    const ev = daemon.log.readAll(0).find((e) => e.event_id === evId);
    if (!ev || ev.kind !== 'verify.result') return { ok: false, reason: `receipt ${r.receipt_id} does not resolve to a verify.result event` };
    if (!ev.payload || ev.payload.receipt_id !== r.receipt_id) return { ok: false, reason: `receipt ${r.receipt_id} payload mismatch` };
  }
  return { ok: true, count: item.receipts.length };
}