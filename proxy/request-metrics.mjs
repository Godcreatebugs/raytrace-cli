import { estimateCost } from './claude-code-adapter.mjs';

const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const count = value => numeric(value) ?? 0;
export function requestMetrics(row) {
  const payload = row.response?.payload;
  const frames = Array.isArray(payload?.events) ? payload.events : [];
  const start = frames.find(e => e?.type === 'message_start')?.message;
  const initial = start?.usage;
  const last = frames.findLast(e => e?.usage || e?.response?.usage);
  const usage = payload?.usage || { ...initial, ...(last?.usage || last?.response?.usage) };
  const elapsed = row.completed_at ? Date.parse(row.completed_at) - Date.parse(row.timestamp) : NaN;
  const metrics = {
    input: numeric(usage.input_tokens ?? usage.prompt_tokens),
    output: numeric(usage.output_tokens ?? usage.completion_tokens),
    cost: row.provider === 'openrouter' ? numeric(usage.cost) : null,
    durationMs: numeric(elapsed),
  };
  if (row.provider === 'anthropic') {
    // Anthropic reports cached prompt tokens apart from input_tokens. Count
    // every prompt token, cached or not, and estimate cost from list prices,
    // the same way a Claude Code transcript is read (claude-code-adapter.mjs),
    // so one call shows the same numbers however it was captured.
    const cacheRead = count(usage.cache_read_input_tokens);
    const cacheWrite = count(usage.cache_creation_input_tokens);
    if (metrics.input !== null) metrics.input += cacheRead + cacheWrite;
    if (cacheRead || cacheWrite) Object.assign(metrics, { cacheRead, cacheWrite });
    const cost = estimateCost(payload?.model ?? start?.model, usage);
    if (cost !== null) Object.assign(metrics, { cost, costEstimated: true });
  }
  return metrics;
}
