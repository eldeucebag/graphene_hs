// Shared seeding helpers for M2 context/asset/compaction tests.
import { AssetStore } from '../../harness/assets/store.js';

export function plantMessage(daemon, nodeId, id, content, { role = 'assistant', step = 1 } = {}) {
  const drop = daemon.drop(Buffer.from(content, 'utf8'), { producer: nodeId, schema: 'message', task: nodeId });
  return daemon.emit('message.appended', {
    node_id: nodeId,
    payload: {
      id, node: nodeId, step, role,
      body_ref: `drop://sha256:${drop.hash}`,
      tokens: Math.ceil(content.length / 4) + 1,
    },
  });
}

export function seedNode(daemon, { nodeId = 'task_1', kind = 'Task', parent = 'root_1', spec = null, status = 'running' } = {}) {
  daemon.emit('node.created', { node_id: nodeId, payload: { kind, parent, status, spec } });
  return daemon.state.nodes[nodeId];
}

export function makeAssets(daemon, overrides = {}) {
  return new AssetStore(daemon, overrides);
}

// A soul/agent/skill core manifest builder with sane defaults.
export function core(assetId, cls, extra = {}) {
  return {
    asset_id: assetId,
    class: cls,
    scope: 'project',
    precedence: 100,
    purpose: `${cls} for ${assetId}`,
    triggers: [],
    required_tools: [],
    conflicts_with: [],
    depends_on: [],
    ...extra,
  };
}

export function bodyOf(lines, lineLen = 80) {
  const out = [];
  for (let i = 0; i < lines; i++) out.push(`line ${i}: ` + 'x'.repeat(Math.max(0, lineLen - 7 - String(i).length)));
  return out.join('\n') + '\n';
}