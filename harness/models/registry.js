// Model registry (plan §12.2). Holds the configured bindings (endpoint + tier)
// and their clients. The transport is injectable so probes/router/gates run
// deterministically; production uses the real fetch transport.
import { ModelClient } from './client.js';

export class ModelRegistry {
  constructor(modelsConfig = {}, { transport = null, timeoutMs = 120_000 } = {}) {
    this.config = modelsConfig;
    this.tierOrder = modelsConfig.tier_order ?? ['deterministic', 'local_small', 'local_large', 'external_api'];
    this.bindings = new Map();
    for (const b of modelsConfig.bindings ?? []) {
      const client = new ModelClient({
        ...b.endpoint,
        transport,
        timeoutMs: b.timeout_ms ?? timeoutMs,
        extraBody: b.extra_body ?? null,
      });
      this.bindings.set(b.id, {
        id: b.id, tier: b.tier, endpoint: b.endpoint, client,
        timeoutMs: b.timeout_ms ?? timeoutMs,
        extraBody: b.extra_body ?? null,
      });
    }
    this.defaultBinding = modelsConfig.default_binding ?? null;
  }

  get(id) { return this.bindings.get(id) ?? null; }
  list() { return [...this.bindings.values()]; }
  byTier(tier) { return this.list().filter((b) => b.tier === tier); }
  default() { return this.get(this.defaultBinding); }

  // Bindings ordered by the configured tier ladder (cheapest sufficient first).
  ordered() {
    const rank = (b) => {
      const i = this.tierOrder.indexOf(b.tier);
      return i === -1 ? this.tierOrder.length : i;
    };
    return this.list().slice().sort((a, b) => rank(a) - rank(b));
  }
}