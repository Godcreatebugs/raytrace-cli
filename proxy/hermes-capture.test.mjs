import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSseResponse } from './capture.mjs';
import { adaptChatRequest, adaptChatResponse, adaptHermesExchange } from './hermes-adapter.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { runSearch } from './search.mjs';
import { readTraces } from './trace-view.mjs';

const HERMES_PARALLEL_STREAM = [
  'data: ' + JSON.stringify({
    id: 'chatcmpl-hermes-1',
    object: 'chat.completion.chunk',
    created: 1733200000,
    model: 'anthropic/claude-sonnet-4',
    choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Let me inspect ' }, finish_reason: null }],
  }),
  'data: ' + JSON.stringify({
    id: 'chatcmpl-hermes-1',
    object: 'chat.completion.chunk',
    created: 1733200000,
    model: 'anthropic/claude-sonnet-4',
    choices: [{ index: 0, delta: { reasoning_content: 'the repository first.', content: 'Checking ' }, finish_reason: null }],
  }),
  'data: ' + JSON.stringify({
    id: 'chatcmpl-hermes-1',
    object: 'chat.completion.chunk',
    created: 1733200000,
    model: 'anthropic/claude-sonnet-4',
    choices: [{
      index: 0,
      delta: {
        content: 'files.',
        tool_calls: [
          { index: 0, id: 'call_read_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } },
          { index: 1, id: 'call_search_2', type: 'function', function: { name: 'search_files', arguments: '{"pattern":"auth"' } },
        ],
      },
      finish_reason: null,
    }],
  }),
  'data: ' + JSON.stringify({
    id: 'chatcmpl-hermes-1',
    object: 'chat.completion.chunk',
    created: 1733200000,
    model: 'anthropic/claude-sonnet-4',
    choices: [{
      index: 0,
      delta: {
        tool_calls: [
          { index: 0, id: 'call_read_1', type: 'function', function: { name: 'read_file', arguments: '"src/app.py"}' } },
          { index: 1, function: { arguments: ',"target":"content"}' } },
        ],
      },
      finish_reason: null,
    }],
  }),
  'data: ' + JSON.stringify({
    id: 'chatcmpl-hermes-1',
    object: 'chat.completion.chunk',
    created: 1733200000,
    model: 'anthropic/claude-sonnet-4',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: null,
  }),
  'data: ' + JSON.stringify({
    id: 'chatcmpl-hermes-1',
    object: 'chat.completion.chunk',
    created: 1733200000,
    model: 'anthropic/claude-sonnet-4',
    choices: [],
    usage: {
      prompt_tokens: 1200,
      completion_tokens: 85,
      total_tokens: 1285,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 12 },
    },
  }),
  'data: [DONE]',
].join('\n\n') + '\n\n';

test('parseSseResponse reconstructs chat.completion.chunk streams with parallel tool_calls, reasoning_content, and trailing usage', () => {
  const parsed = parseSseResponse(Buffer.from(HERMES_PARALLEL_STREAM, 'utf8'));
  assert.equal(parsed.object, 'chat.completion');
  assert.equal(parsed.id, 'chatcmpl-hermes-1');
  assert.equal(parsed.model, 'anthropic/claude-sonnet-4');
  assert.equal(parsed.choices.length, 1);

  const msg = parsed.choices[0].message;
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.content, 'Checking files.');
  assert.equal(msg.reasoning_content, 'Let me inspect the repository first.');
  assert.equal(parsed.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(msg.tool_calls, [
    { id: 'call_read_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/app.py"}' } },
    { id: 'call_search_2', type: 'function', function: { name: 'search_files', arguments: '{"pattern":"auth","target":"content"}' } },
  ]);
  assert.equal(parsed.usage.prompt_tokens, 1200);
  assert.equal(parsed.usage.completion_tokens, 85);
});

test('hermes-adapter translates Chat Completions request/response pairs into OpenAI Responses shape', () => {
  const streamedCompletion = parseSseResponse(Buffer.from(HERMES_PARALLEL_STREAM, 'utf8'));
  const chatReq1 = {
    model: 'anthropic/claude-sonnet-4',
    max_tokens: 4096,
    messages: [
      { role: 'system', content: 'You are Hermes.' },
      { role: 'user', content: 'Inspect src/app.py and run tests.' },
    ],
    tools: [
      { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
      { type: 'function', function: { name: 'terminal', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
    ],
  };

  const adapted1 = adaptHermesExchange({ route: '/v1/chat/completions', request: chatReq1, response: streamedCompletion, status: 200 });
  assert.equal(adapted1.adapted, true);
  assert.equal(adapted1.request.instructions, 'You are Hermes.');
  assert.equal(adapted1.request.max_output_tokens, 4096);
  assert.equal(adapted1.request.messages, undefined);
  assert.deepEqual(adapted1.request.input, [{ type: 'message', role: 'user', content: 'Inspect src/app.py and run tests.' }]);
  assert.equal(adapted1.request.tools[0].name, 'read_file');

  assert.equal(adapted1.response.object, 'response');
  assert.equal(adapted1.response.status, 'completed');
  assert.equal(adapted1.response.output[0].type, 'reasoning');
  assert.equal(adapted1.response.output[1].type, 'message');
  assert.equal(adapted1.response.output[2].type, 'function_call');
  assert.equal(adapted1.response.output[2].call_id, 'call_read_1');
  assert.equal(adapted1.response.output[3].call_id, 'call_search_2');
  assert.deepEqual(adapted1.response.usage, {
    input_tokens: 1200,
    output_tokens: 85,
    total_tokens: 1285,
    input_tokens_details: { cached_tokens: 400 },
    output_tokens_details: { reasoning_tokens: 12 },
  });

  const errorRes = adaptChatResponse({ error: { message: 'rate limit', type: 'rate_limit_error' } }, { status: 429 });
  assert.equal(errorRes.status, 'failed');
  assert.deepEqual(errorRes.output, []);
  assert.equal(errorRes.error.message, 'rate limit');

  const followReq = adaptChatRequest({
    model: 'anthropic/claude-sonnet-4',
    messages: [
      ...chatReq1.messages,
      streamedCompletion.choices[0].message,
      { role: 'tool', tool_call_id: 'call_read_1', name: 'read_file', content: '{"content":"1| print(1)\\n"}' },
      { role: 'tool', tool_call_id: 'call_search_2', name: 'search_files', content: '{"matches":[]}' },
    ],
  });
  const callOutputs = followReq.input.filter((item) => item.type === 'function_call_output');
  assert.equal(callOutputs.length, 2);
  assert.equal(callOutputs[0].call_id, 'call_read_1');
  assert.equal(callOutputs[1].call_id, 'call_search_2');
});

test('evidence-store and trace-view consume normalized multi-turn Hermes session seamlessly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-hermes-store-'));
  try {
    const store = openEvidenceStore(join(dir, 'evidence.sqlite'));
    const streamedCompletion = parseSseResponse(Buffer.from(HERMES_PARALLEL_STREAM, 'utf8'));

    const req1 = {
      model: 'anthropic/claude-sonnet-4',
      messages: [
        { role: 'system', content: 'You are Hermes.' },
        { role: 'user', content: 'Fix app.py and test it' },
      ],
    };
    const turn1 = adaptHermesExchange({ route: '/v1/chat/completions', request: req1, response: streamedCompletion, status: 200 });

    const req2 = {
      model: 'anthropic/claude-sonnet-4',
      messages: [
        ...req1.messages,
        streamedCompletion.choices[0].message,
        { role: 'tool', tool_call_id: 'call_read_1', content: '{"content":"x = 1"}' },
        { role: 'tool', tool_call_id: 'call_search_2', content: '{"matches":[]}' },
      ],
    };
    const res2 = {
      id: 'chatcmpl-hermes-2',
      object: 'chat.completion',
      model: 'anthropic/claude-sonnet-4',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_term_3', type: 'function', function: { name: 'terminal', arguments: '{"command":"pytest -q"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 1500, completion_tokens: 30, total_tokens: 1530 },
    };
    const turn2 = adaptHermesExchange({ route: '/v1/chat/completions', request: req2, response: res2, status: 200 });

    const req3 = {
      model: 'anthropic/claude-sonnet-4',
      messages: [
        ...req2.messages,
        res2.choices[0].message,
        { role: 'tool', tool_call_id: 'call_term_3', content: '{"output":"1 passed","exit_code":0}' },
      ],
    };
    const res3 = {
      id: 'chatcmpl-hermes-3',
      object: 'chat.completion',
      model: 'anthropic/claude-sonnet-4',
      choices: [{ index: 0, message: { role: 'assistant', content: 'All tests pass.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1600, completion_tokens: 12, total_tokens: 1612 },
    };
    const turn3 = adaptHermesExchange({ route: '/v1/chat/completions', request: req3, response: res3, status: 200 });

    const session = { session_id: 'rtp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', session_started_at: '2026-12-04T00:00:00.000Z', agent_name: 'hermes' };
    store.recordExchange({ ...session, span_id: 'span-h-1', timestamp: '2026-12-04T00:00:01.000Z', completed_at: '2026-12-04T00:00:02.000Z', provider: 'openrouter', route: '/v1/chat/completions', method: 'POST', request: { payload: turn1.request }, response: { status: 200, payload: turn1.response } });
    store.recordExchange({ ...session, span_id: 'span-h-2', timestamp: '2026-12-04T00:00:03.000Z', completed_at: '2026-12-04T00:00:04.000Z', provider: 'openrouter', route: '/v1/chat/completions', method: 'POST', request: { payload: turn2.request }, response: { status: 200, payload: turn2.response } });
    store.recordExchange({ ...session, span_id: 'span-h-3', timestamp: '2026-12-04T00:00:05.000Z', completed_at: '2026-12-04T00:00:06.000Z', provider: 'openrouter', route: '/v1/chat/completions', method: 'POST', request: { payload: turn3.request }, response: { status: 200, payload: turn3.response } });

    const recent = store.exchangeRows({ limit: 10 });
    assert.equal(recent.length, 3);
    assert.equal(new Set(recent.map((r) => r.trace_id)).size, 1);

    const traces = await readTraces(store, { includeHistory: true });
    assert.equal(traces.length, 1);
    const trace = traces[0];
    const toolEvents = trace.events.filter((ev) => ev.title.startsWith('Tool call: '));
    assert.deepEqual(toolEvents.map((c) => c.title.replace('Tool call: ', '')), ['read_file', 'search_files', 'terminal']);
    const resultEvents = trace.events.filter((ev) => ev.title.startsWith('Tool result: '));
    assert.equal(resultEvents.find((ev) => ev.title === 'Tool result: terminal')?.detail, 'Successful');

    const res = runSearch(store.db, { q: 'pytest' });
    assert.equal(res.hits.length, 1);
    assert.equal(res.hits[0].tool_name, 'terminal');
    assert.equal(res.hits[0].agent, 'hermes');
    assert.equal(res.hits[0].outcome, 'ok');

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
