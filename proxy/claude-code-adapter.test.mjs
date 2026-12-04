import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claudeCodeMetrics,
  claudeCodeSpanId,
  estimateCost,
  exchangesFromTranscript,
  forkTranscript,
  parseTranscript,
  toolResultsFromTranscript,
} from './claude-code-adapter.mjs';

test('estimateCost applies longest prefix match, cache tier multipliers, and fast speed', () => {
  const usage = {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation: {
      ephemeral_5m_input_tokens: 1_000_000,
      ephemeral_1h_input_tokens: 1_000_000,
    },
  };
  // claude-opus-5-5 matches before claude-opus-5: 4 + 20 + 0.2 + (4*1.25) + (4*2) = 37.2
  assert.ok(Math.abs(estimateCost('claude-opus-5-5-20260101', usage) - 37.2) < 1e-6);
  // Fast mode doubles all rates.
  assert.ok(Math.abs(estimateCost('claude-opus-5-5-20260101', { ...usage, speed: 'fast' }) - 74.4) < 1e-6);
  assert.equal(estimateCost('unknown-model', usage), null);
  assert.equal(estimateCost('claude-opus-5-5', null), null);
});

test('claudeCodeMetrics aggregates cached prompt tokens and clamps negative duration', () => {
  const metrics = claudeCodeMetrics('claude-haiku-4-5', {
    input_tokens: 100,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 25,
    output_tokens: 10,
  }, 2000, 1500);
  assert.equal(metrics.input, 175);
  assert.equal(metrics.output, 10);
  assert.equal(metrics.cacheRead, 50);
  assert.equal(metrics.cacheWrite, 25);
  assert.equal(metrics.costEstimated, true);
  assert.equal(metrics.durationMs, 0);
  assert.deepEqual(claudeCodeMetrics('claude-haiku-4-5', null, 0, 10), {
    input: null, output: null, cost: null, durationMs: null,
  });
});

test('parseTranscript drops trailing partial lines and malformed JSON', () => {
  const rows = parseTranscript('{"a":1}\n\n{partial\n{"b":2}\n{"cut":');
  assert.deepEqual(rows, [{ a: 1 }, { b: 2 }]);
});

test('exchangesFromTranscript groups streaming tool turns, handles compactions/attachments, and isolates sidechains', () => {
  const lines = [
    { type: 'attachment', attachment: { type: 'session_context', text: 'skip me' } },
    { type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt: ['Be precise.'] } },
    { type: 'attachment', attachment: { type: 'file', displayPath: 'src/a.js', content: { file: { content: 'const x = 1;' } } } },
    { type: 'user', sessionId: 'sess-1', timestamp: '2026-12-04T10:00:00.000Z', message: { content: '<local-command-stdout>ok</local-command-stdout>' } },
    { type: 'user', sessionId: 'sess-1', timestamp: '2026-12-04T10:00:01.000Z', message: { content: 'Fix bug' } },
    {
      type: 'assistant', sessionId: 'sess-1', requestId: 'req-1', timestamp: '2026-12-04T10:00:02.000Z',
      message: { id: 'm1', model: 'claude-sonnet-4', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 'tc1', name: 'Read', input: { path: 'a.js' } }] },
    },
    { type: 'user', sessionId: 'sess-1', timestamp: '2026-12-04T10:00:03.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'const x = 1;' }] } },
    // Second assistant chunk with same requestId should stay grouped in req-1.
    {
      type: 'assistant', sessionId: 'sess-1', requestId: 'req-1', timestamp: '2026-12-04T10:00:04.000Z',
      message: { id: 'm1', model: 'claude-sonnet-4', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Checked a.js' }], usage: { input_tokens: 10, output_tokens: 5 } },
    },
    // Sidechain turn should be excluded from main exchanges and included when sidechain: true.
    {
      type: 'user', sessionId: 'sess-1', isSidechain: true, agentId: 'sub1', timestamp: '2026-12-04T10:00:05.000Z',
      message: { content: 'Subagent task' },
    },
    {
      type: 'assistant', sessionId: 'sess-1', isSidechain: true, agentId: 'sub1', requestId: 'req-sub', timestamp: '2026-12-04T10:00:06.000Z',
      message: { id: 'msub', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'Sub done' }], usage: { input_tokens: 5, output_tokens: 2 } },
    },
    // Trailing incomplete call held back when final: false.
    { type: 'system', subtype: 'compact_boundary' },
    { type: 'user', sessionId: 'sess-1', timestamp: '2026-12-04T10:00:07.000Z', message: { content: 'After compact' } },
    {
      type: 'assistant', sessionId: 'sess-1', requestId: 'req-2', timestamp: '2026-12-04T10:00:08.000Z',
      message: { id: 'm2', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'Fresh answer' }] },
    },
  ];

  const partial = exchangesFromTranscript(lines, { final: false, sessionId: 'rtp-box1' });
  assert.equal(partial.length, 1);
  assert.equal(partial[0].session_id, 'rtp-box1');
  assert.equal(partial[0].span_id, claudeCodeSpanId('sess-1', 'req-1'));
  assert.equal(partial[0].request.payload.instructions, 'Be precise.');
  assert.equal(partial[0].request.payload.input[0].role, 'developer');
  assert.equal(partial[0].request.payload.input[1].role, 'developer');
  assert.equal(partial[0].request.payload.input[2].role, 'user');
  assert.deepEqual(partial[0].response.payload.output.map((o) => o.type), ['reasoning', 'function_call', 'message']);

  const full = exchangesFromTranscript(lines, { final: true });
  assert.equal(full.length, 2);
  // After compact_boundary, conversation was reset to only post-compact items.
  assert.equal(full[1].request.payload.input.length, 1);
  assert.equal(full[1].request.payload.input[0].content[0].text, 'After compact');

  const subRows = exchangesFromTranscript(lines, { final: true, sidechain: true });
  assert.equal(subRows.length, 1);
  assert.equal(subRows[0].agent_session_id, 'sess-1/sub1');
});

test('forkTranscript cuts before target call, rewrites specified tool_results, and keeps earlier lines untouched', () => {
  const targetSpan = claudeCodeSpanId('sess-9', 'req-2');
  const lines = [
    JSON.stringify({ type: 'user', sessionId: 'sess-9', timestamp: '2026-12-04T09:00:00Z', message: { content: 'Check config' } }),
    JSON.stringify({ type: 'assistant', sessionId: 'sess-9', requestId: 'req-1', timestamp: '2026-12-04T09:00:01Z', message: { id: 'a1', model: 'claude-sonnet-4', content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: {} }] } }),
    JSON.stringify({ type: 'user', sessionId: 'sess-9', timestamp: '2026-12-04T09:00:02Z', toolUseResult: { old: true }, message: { content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: 'orig error' }] } }),
    JSON.stringify({ type: 'assistant', sessionId: 'sess-9', requestId: 'req-2', timestamp: '2026-12-04T09:00:03Z', message: { id: 'a2', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'target' }] } }),
  ].join('\n');

  const forked = forkTranscript(lines, { spanId: targetSpan, results: { c1: 'fixed output', missing_id: 'ignored' } });
  assert.equal(forked.session, 'sess-9');
  assert.equal(forked.model, 'claude-sonnet-4');
  assert.equal(forked.startedAt, '2026-12-04T09:00:02Z');
  assert.deepEqual(forked.priorCalls, ['c1']);
  assert.deepEqual(forked.edited, ['c1']);
  assert.deepEqual(forked.missing, ['missing_id']);

  const kept = parseTranscript(forked.text);
  assert.equal(kept.length, 3);
  assert.equal(kept[2].toolUseResult, undefined);
  assert.equal(kept[2].message.content[0].is_error, undefined);
  assert.equal(kept[2].message.content[0].content, 'fixed output');

  const tr = toolResultsFromTranscript(kept);
  assert.equal(tr.get('c1').output, 'fixed output');

  assert.equal(forkTranscript(lines, { spanId: 'missing-span', results: {} }), null);
});
