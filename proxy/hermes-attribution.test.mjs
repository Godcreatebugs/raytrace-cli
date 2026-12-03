import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callKind, nativeFileOperation, toolResultFacts, toolResultStatus } from './tool-metadata.mjs';
import { callCategory } from './call-category.mjs';
import { proposedCommand } from './experiment-engine.mjs';
import { matchExecutionToCall, similarity } from './execution-correlation.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { ingestExecutions } from './runtime-attribution.mjs';
import { toExecutionEvent } from './gvisor-forwarder.mjs';
import { adaptHermesExchange } from './hermes-adapter.mjs';

test('Hermes tool metadata, status parsing, and categories cover file, shell, and internal tools', () => {
  assert.equal(callKind('read_file'), 'file');
  assert.equal(callKind('write_file'), 'file');
  assert.equal(callKind('patch'), 'file');
  assert.equal(callKind('search_files'), 'file');
  assert.equal(callKind('process'), 'agent');
  assert.equal(callKind('todo'), 'agent');
  assert.equal(callKind('terminal'), 'command');

  assert.deepEqual(nativeFileOperation('read_file', { path: 'src/app.py', offset: 10 }), { op: 'read', path: 'src/app.py', text: 'src/app.py, from line 10' });
  assert.deepEqual(nativeFileOperation('patch', { mode: 'replace', path: 'src/app.py', old_string: 'a', new_string: 'b' }), { op: 'wrote', path: 'src/app.py', text: 'src/app.py' });
  assert.equal(nativeFileOperation('patch', { mode: 'patch', patch: '*** Begin Patch\n*** Update File: lib/x.js\n@@\n-a\n+b\n*** End Patch' }).path, 'lib/x.js');
  assert.equal(nativeFileOperation('search_files', { pattern: 'token', path: 'src', target: 'content' }).op, 'read');
  assert.equal(nativeFileOperation('search_files', { pattern: '*.py', path: 'src', target: 'files' }).op, 'listed');

  assert.equal(callCategory('terminal', { command: 'pytest tests/' }).category, 'test');
  assert.equal(callCategory('patch', { mode: 'patch', patch: '*** Begin Patch\n*** Add File: new.py\n+x=1\n*** End Patch' }).category, 'write');
  assert.equal(callCategory('patch', { mode: 'replace', path: 'a.py', old_string: '1', new_string: '2' }).category, 'edit');
  assert.equal(callCategory('delegate_task', { goal: 'check' }).category, 'delegate');

  assert.equal(proposedCommand({ mode: 'replace', path: 'src/app.py' }, 'patch'), 'src/app.py');
  assert.equal(proposedCommand({ command: 'pytest -q' }, 'terminal'), 'pytest -q');

  assert.deepEqual(toolResultFacts({ output: '{"output":"ok","exit_code":0}' }), { exitCode: 0, wallMs: null });
  assert.equal(toolResultStatus({ output: '{"output":"ok","exit_code":0}' }), 'Successful');
  assert.equal(toolResultStatus({ output: '{"output":"err","exit_code":2}' }), 'Failed');
  assert.equal(toolResultStatus({ output: '{"error":"BLOCKED: Restricted file"}' }), 'Failed');
  assert.equal(toolResultStatus({ output: '{"success":false}' }), 'Failed');
});

test('Hermes terminal attribution works via exact RAYTRACE_CALL_ID and fallback /usr/bin/bash text match', async () => {
  assert.ok(similarity('/usr/bin/bash -c export RAYTRACE_CALL_ID=call_term_1\npytest -q', { command: 'pytest -q' }) >= 0.9);
  assert.ok(similarity('/usr/bin/bash -c pytest -q', { command: 'pytest -q' }) >= 0.9);

  const proposal = {
    call_id: 'call_term_1',
    name: 'terminal',
    args: { command: 'pytest tests/test_app.py -q' },
    timestamp: 1050,
  };

  const exactMatch = matchExecutionToCall({
    id: 'call_term_1',
    command: '/usr/bin/bash -c export RAYTRACE_CALL_ID=call_term_1\npytest tests/test_app.py -q',
    timestamp: 1060,
  }, [proposal]);
  assert.equal(exactMatch?.call_id, 'call_term_1');
  assert.equal(exactMatch?.basis, 'id');

  const fallbackMatch = matchExecutionToCall({
    id: 'exec-fallback',
    command: '/usr/bin/bash -c pytest tests/test_app.py -q',
    timestamp: 1060,
  }, [proposal]);
  assert.equal(fallbackMatch?.call_id, 'call_term_1');
  assert.equal(fallbackMatch?.basis, 'text');

  const dir = mkdtempSync(join(tmpdir(), 'raytrace-hermes-attr-'));
  try {
    const store = openEvidenceStore(join(dir, 'evidence.sqlite'));
    const ns = (ms) => String(BigInt(ms) * 1_000_000n);
    const t0 = Date.now() - 5_000;
    const adapted = adaptHermesExchange({
      route: '/v1/chat/completions',
      request: { model: 'openai/gpt-4o', messages: [{ role: 'user', content: 'run tests' }] },
      response: {
        id: 'chatcmpl-attr-1',
        object: 'chat.completion',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            tool_calls: [
              { id: 'call_term_db', type: 'function', function: { name: 'terminal', arguments: '{"command":"pytest -q"}' } },
              { id: 'call_term_fb', type: 'function', function: { name: 'terminal', arguments: '{"command":"pytest tests/test_app.py -q"}' } },
            ],
          },
          finish_reason: 'tool_calls',
        }],
      },
      status: 200,
    });
    store.recordExchange({
      session_id: 'rtp-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      session_started_at: new Date(t0 - 1_000).toISOString(),
      span_id: 'span-attr-1',
      timestamp: new Date(t0).toISOString(),
      completed_at: new Date(t0 + 50).toISOString(),
      provider: 'openrouter',
      route: '/v1/chat/completions',
      method: 'POST',
      request: { payload: adapted.request },
      response: { status: 200, payload: adapted.response },
    });

    const ctr = 'a'.repeat(64);
    const matches = await ingestExecutions(store, [
      toExecutionEvent({
        event_id: 1,
        kind: 'exec_succeeded',
        container_id: ctr,
        pid: 42,
        ppid: 1,
        process_start_ns: ns(t0 + 100),
        timestamp_ns: ns(t0 + 100),
        executable: '/usr/bin/bash',
        process_name: 'bash',
        argv: ['/usr/bin/bash', '-c', 'export RAYTRACE_CALL_ID=call_term_db\npytest -q'],
        markers: { RAYTRACE_CALL_ID: 'call_term_db' },
        cwd: '/workspace',
      }),
      toExecutionEvent({
        event_id: 2,
        kind: 'exec_succeeded',
        container_id: ctr,
        pid: 43,
        ppid: 1,
        process_start_ns: ns(t0 + 200),
        timestamp_ns: ns(t0 + 200),
        executable: '/usr/bin/bash',
        process_name: 'bash',
        argv: ['/usr/bin/bash', '-c', 'pytest tests/test_app.py -q'],
        cwd: '/workspace',
      }),
    ], { sessionId: 'rtp-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    assert.equal(matches.size, 2);
    const divs = store.divergence(['span-attr-1']);
    const byCall = new Map(divs.map((d) => [d.call_id, d]));
    assert.equal(byCall.get('call_term_db')?.tier, 'mediated');
    assert.equal(byCall.get('call_term_db')?.match_basis, 'id');
    assert.equal(byCall.get('call_term_fb')?.tier, 'corroborated');
    assert.equal(byCall.get('call_term_fb')?.match_basis, 'window');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
