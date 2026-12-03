import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSseResponse } from './capture.mjs';
import { normalizeChatCompletion } from './chat-completions.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sse = (chunks) => Buffer.from(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');

test('normalizes streamed chat text and interleaved tool deltas without losing the original frames', () => {
  const chunks = [
    { choices: [{ index: 0, delta: { content: 'Hello ', tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":' } }] } }] },
    { choices: [{ index: 1, delta: { content: 'other choice' } }, { index: 0, delta: { content: 'world', tool_calls: [{ index: 0, function: { arguments: '"a"}' } }, { index: 1, id: 'call_b', function: { name: 'run', arguments: '{}' } }] } }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 4 } },
  ];
  const parsed = parseSseResponse(sse(chunks));
  const result = normalizeChatCompletion(parsed);
  assert.deepEqual(result.events, chunks);
  assert.deepEqual(result.output, [
    { type: 'message', role: 'assistant', content: 'Hello world' },
    { type: 'function_call', call_id: 'call_a', name: 'read', arguments: '{"path":"a"}' },
    { type: 'function_call', call_id: 'call_b', name: 'run', arguments: '{}' },
  ]);
});

test('chat responses persist as visible model answers and tool proposals', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'raytrace-chat-'));
  const store = openEvidenceStore(join(directory, 'evidence.db'));
  try {
    const original = { id: 'chat-1', choices: [{ index: 0, message: { role: 'assistant', content: 'Checking', tool_calls: [
      { id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{"command":"pwd"}' } },
    ] } }] };
    const now = new Date().toISOString();
    store.recordExchange({ event_type: 'model.exchange', span_id: 'exchange-1', session_id: 'session-1', timestamp: now, completed_at: now,
      provider: 'openai', route: '/v1/chat/completions', method: 'POST',
      request: { payload: { model: 'example', messages: [{ role: 'user', content: 'Where am I?' }] } },
      response: { status: 200, payload: normalizeChatCompletion(original) } });
    const [trace] = await readTraces(store, { includeHistory: true });
    assert.equal(trace.promptRaw, 'Where am I?');
    assert.ok(trace.events.some((event) => event.title === 'Model answer'));
    assert.ok(trace.events.some((event) => event.title === 'Tool call: bash'));
    assert.equal(trace.callVerifications[0].call_id, 'call-1');
    assert.deepEqual(store.exchangeRows({ history: true })[0].response.payload.choices, original.choices);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('leaves unrelated and malformed payloads unchanged', () => {
  assert.equal(normalizeChatCompletion(null), null);
  const error = { error: { message: 'no' } };
  assert.equal(normalizeChatCompletion(error), error);
  assert.deepEqual(normalizeChatCompletion({ choices: {} }), { choices: {} });
  assert.deepEqual(normalizeChatCompletion({ stream: true, events: [null, { choices: {} }] }).output, []);
  assert.deepEqual(normalizeChatCompletion({ choices: [{ message: { content: null, tool_calls: [{ type: 'function' }] } }] }).output, []);
});
