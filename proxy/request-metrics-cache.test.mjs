import test from 'node:test';
import assert from 'node:assert/strict';
import { requestMetrics } from './request-metrics.mjs';
import { claudeCodeMetrics } from './claude-code-adapter.mjs';

// One Claude call with prompt caching, as the API reports its usage (#226).
const USAGE = { input_tokens: 12, cache_read_input_tokens: 48000, cache_creation_input_tokens: 2000, output_tokens: 350 };
const MODEL = 'claude-sonnet-4-5';

test('a cached Anthropic call counts every prompt token and gets an estimated cost', () => {
  const metrics = requestMetrics({ provider: 'anthropic', response: { payload: { model: MODEL, usage: USAGE } } });
  assert.equal(metrics.input, 50012);
  assert.equal(metrics.output, 350);
  assert.equal(metrics.cacheRead, 48000);
  assert.equal(metrics.cacheWrite, 2000);
  assert.equal(metrics.costEstimated, true);
  assert.ok(Math.abs(metrics.cost - 0.027186) < 1e-9, `cost ${metrics.cost}`);
});

test('the proxy and a Claude Code transcript report the same numbers for the same call', () => {
  const proxy = requestMetrics({ provider: 'anthropic', timestamp: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:01Z', response: { payload: { model: MODEL, usage: USAGE } } });
  const transcript = claudeCodeMetrics(MODEL, USAGE, Date.parse('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:01Z'));
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'cost', 'costEstimated', 'durationMs']) {
    assert.equal(proxy[key], transcript[key], key);
  }
});

test('streamed responses read cache tokens and the model from message_start', () => {
  const events = [
    { type: 'message_start', message: { model: MODEL, usage: { input_tokens: 12, cache_read_input_tokens: 48000, cache_creation_input_tokens: 2000, output_tokens: 1 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } },
    { type: 'message_delta', usage: { output_tokens: 350 } },
    { type: 'message_stop' },
  ];
  const metrics = requestMetrics({ provider: 'anthropic', response: { payload: { events } } });
  assert.equal(metrics.input, 50012);
  assert.equal(metrics.output, 350);
  assert.equal(metrics.cacheRead, 48000);
  assert.ok(Math.abs(metrics.cost - 0.027186) < 1e-9);
});

test('an unknown model keeps cost unknown instead of guessing', () => {
  const metrics = requestMetrics({ provider: 'anthropic', response: { payload: { model: 'some-new-model', usage: USAGE } } });
  assert.equal(metrics.input, 50012);
  assert.equal(metrics.cost, null);
  assert.equal(metrics.costEstimated, undefined);
});

test('calls without caching, and other providers, are unchanged', () => {
  assert.deepEqual(requestMetrics({ provider: 'anthropic', response: { payload: { usage: { input_tokens: 150, output_tokens: 24 } } } }),
    { input: 150, output: 24, cost: null, durationMs: null });
  // OpenAI already includes cached tokens in prompt_tokens; nothing is added.
  assert.deepEqual(requestMetrics({ provider: 'openai', response: { payload: { usage: { prompt_tokens: 900, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } } } } }),
    { input: 900, output: 40, cost: null, durationMs: null });
  assert.equal(requestMetrics({ provider: 'openrouter', response: { payload: { usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.01 } } } }).cost, 0.01);
});
