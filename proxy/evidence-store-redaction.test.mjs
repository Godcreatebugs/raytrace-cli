import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from './evidence-store.mjs';
import { readTraces } from './trace-view.mjs';

// Assembled at runtime so the file holds nothing a secret scanner would flag.
const GITHUB = `${'gh' + 'p_'}${'aB3dE5fG7hJ9kLmN2pQ4rS6tU8vWxYz1234'}x`;
const AWS = `${'AK' + 'IA'}IOSFODNN7EXAMPLE`;
const ENV_SECRET = 'correct-horse-battery-staple-42';
const SESSION = 'rtp-' + 'a'.repeat(32);
const CONTAINER = 'd'.repeat(64);

let clock = 0;
const exchange = (id, input, output) => {
  const at = (clock += 1000);
  return {
    event_type: 'model.exchange', span_id: id, trace_id: 't', session_id: SESSION, session_started_at: new Date(0).toISOString(),
    provider: 'openrouter', route: '/v1/responses', method: 'POST',
    timestamp: new Date(1_790_000_000_000 + at).toISOString(), completed_at: new Date(1_790_000_000_000 + at + 400).toISOString(),
    request: { headers: { 'content-type': 'application/json' }, bytes: 10, sha256: 'req', payload: { model: 'qwen', input } },
    response: { status: 200, headers: {}, bytes: 20, sha256: 'res', payload: { output } },
  };
};
const PROMPT = { role: 'user', type: 'message', content: `Push with my token ${GITHUB} please` };
const CALL = { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: `AWS_ACCESS_KEY_ID=${AWS} aws s3 ls` }) };
const RESULT = { type: 'function_call_output', call_id: 'call_1', output: `using ${ENV_SECRET}\nok` };

async function withStore(options, run) {
  const dir = await mkdtemp(join(tmpdir(), 'raytace-redaction-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'), options);
  try { await run(store); } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}
const everything = (store) => store.db.prepare('SELECT content FROM agent_payloads').all().map((row) => row.content).join('\n')
  + store.db.prepare('SELECT preview FROM agent_context_items').all().map((row) => row.preview).join('\n')
  + store.db.prepare('SELECT transport_json FROM agent_exchanges').all().map((row) => row.transport_json).join('\n');

function capture(store) {
  store.recordExchange(exchange('e1', [PROMPT], [CALL]));
  store.recordExchange(exchange('e2', [PROMPT, CALL, RESULT], [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }]));
}

test('prompts, tool arguments and tool results are stored with secrets masked', () => withStore({ redaction: { envValues: [ENV_SECRET] } }, (store) => {
  capture(store);
  const stored = everything(store);
  for (const secret of [GITHUB, AWS, ENV_SECRET]) assert.ok(!stored.includes(secret), `${secret.slice(0, 4)}… reached the database`);
  assert.match(stored, /\[REDACTED:github_token\]/);
  assert.match(stored, /\[REDACTED:aws_access_key_id\]/);
  assert.match(stored, /\[REDACTED:env_value\]/);
  // Tool arguments stay valid JSON after masking.
  const args = store.db.prepare('SELECT p.content FROM agent_tool_calls c JOIN agent_payloads p ON p.sha = c.arguments_sha').get().content;
  assert.deepEqual(JSON.parse(JSON.parse(args)), { cmd: 'AWS_ACCESS_KEY_ID=[REDACTED:aws_access_key_id] aws s3 ls' });
}));

test('each exchange records how many secrets were masked, and a trace adds them up', () => withStore({ redaction: { envValues: [ENV_SECRET] } }, async (store) => {
  capture(store);
  const [first, second] = store.turnExchanges(store.exchangeRows({ history: true })[0].trace_id);
  // e1: the token in the prompt and the key in the proposed call.
  assert.deepEqual(first.redactions, { count: 2, counts: { github_token: 1, aws_access_key_id: 1 } });
  // e2 resends the prompt and call, and adds the result.
  assert.deepEqual(second.redactions, { count: 3, counts: { github_token: 1, aws_access_key_id: 1, env_value: 1 } });
  const [trace] = await readTraces(store, { includeHistory: true });
  assert.equal(trace.redactions, 5);
}));

test('an exchange with nothing to mask carries no redaction count', () => withStore({}, async (store) => {
  store.recordExchange(exchange('clean', [{ role: 'user', type: 'message', content: 'run the tests' }], [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }]));
  const [row] = store.exchangeRows({ history: true });
  assert.equal(row.redactions, null);
  const [trace] = await readTraces(store, { includeHistory: true });
  assert.equal(trace.redactions, undefined);
}));

test('with redaction turned off, traces are stored as captured', () => withStore({ redaction: { enabled: false } }, (store) => {
  capture(store);
  assert.ok(everything(store).includes(GITHUB));
  assert.equal(store.exchangeRows({ history: true })[0].redactions, null);
}));

test('user-defined patterns apply at capture', () => withStore({ redaction: { extraPatterns: [{ type: 'ticket', pattern: 'ACME-\\d{6}' }] } }, (store) => {
  store.recordExchange(exchange('e', [{ role: 'user', type: 'message', content: 'see ACME-123456' }], []));
  const stored = everything(store);
  assert.ok(!stored.includes('ACME-123456'));
  assert.match(stored, /\[REDACTED:ticket\]/);
}));

test('a reported result filed later is masked too', () => withStore({}, (store) => {
  store.recordExchange(exchange('e1', [PROMPT], [CALL]));
  assert.ok(store.recordToolResult('call_1', { type: 'function_call_output', call_id: 'call_1', output: `token=${GITHUB}` }, { sessionId: SESSION }));
  assert.ok(!everything(store).includes(GITHUB));
}));

test('recorded commands are masked, ids and numbers untouched', () => withStore({}, (store) => {
  store.recordCaptureEvent({ containerId: CONTAINER, projectId: SESSION, raw: {
    event_id: 1, kind: 'exec_succeeded', pid: 42, ppid: 1, container_id: CONTAINER,
    argv: ['git', 'push', `https://x-access-token:${GITHUB}@github.com/acme/app.git`], process_start_ns: '1', timestamp_ns: '1000000',
  } });
  const payload = JSON.parse(store.db.prepare('SELECT payload_json FROM runtime_events').get().payload_json);
  assert.deepEqual(payload.argv, ['git', 'push', 'https://x-access-token:[REDACTED:github_token]@github.com/acme/app.git']);
  assert.equal(payload.container_id, CONTAINER);
  assert.equal(payload.pid, 42);
}));
