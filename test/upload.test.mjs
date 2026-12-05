import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { keepOnlySandbox, pickSandbox, sandboxStats, snapshotEvidences } from '../src/upload.mjs';
import { packable } from '../src/sandbox.mjs';

const exchange = (id, session) => ({
  event_type: 'model.exchange', span_id: id, trace_id: 't', session_id: session,
  session_started_at: new Date(0).toISOString(), provider: 'openrouter', route: '/v1/responses', method: 'POST',
  timestamp: new Date(1_790_000_000_000).toISOString(), completed_at: new Date(1_790_000_000_400).toISOString(),
  metrics: {},
  request: { headers: {}, bytes: 1, sha256: 'r', payload: { model: 'qwen', input: [{ role: 'user', type: 'message', content: 'hi' }] } },
  response: { status: 200, headers: {}, bytes: 1, sha256: 's', payload: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] } },
});

test('pickSandbox resolves by id, by name, and the only sandbox', () => {
  const boxes = { 'rtp-1': { name: 'alpha' } };
  assert.equal(pickSandbox(null, boxes).id, 'rtp-1');
  assert.equal(pickSandbox('alpha', boxes).id, 'rtp-1');
  assert.equal(pickSandbox('rtp-1', boxes).name, 'alpha');
  assert.throws(() => pickSandbox('nope', boxes), /No local sandbox named nope/);
  assert.throws(() => pickSandbox(null, {}), /No local sandboxes yet/);
  assert.throws(() => pickSandbox(null, { a: { name: 'a' }, b: { name: 'b' } }), /More than one local sandbox/);
});

test('snapshotEvidences makes a readable copy and sandboxStats counts its exchanges', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-upload-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'evidence.db');
  const sandbox = 'rtp-' + 'c'.repeat(32);
  const store = openEvidenceStore(file);
  store.recordExchange(exchange('u1', sandbox));
  store.close();
  const { dir: snapDir, plain } = snapshotEvidences(file);
  t.after(() => rm(snapDir, { recursive: true, force: true }));
  const stats = sandboxStats(plain, sandbox);
  assert.equal(stats.exchanges, 1);
  assert.equal(stats.turns, 1);
  assert.equal(sandboxStats(plain, 'rtp-' + 'd'.repeat(32)).exchanges, 0);
});

test('packable excludes secrets, keys, and credentials while allowing source code', () => {
  const secretFiles = [
    '.env', '.env.local', 'sub/.env', 'secret.pem', '.npmrc', '.git/config', 'node_modules/a.js',
    'credentials.json', 'sub/credentials.json', '.claude/credentials.json', '.claude/settings.json',
    'id_ecdsa', 'id_dsa', 'id_rsa', 'id_ed25519', 'service-account.json', 'service_account.json',
    '.raytrace/viewer-token', '.raytace/secret', '.secret_key', '.secrets.json', '.htpasswd',
    'serviceAccountKey.json', 'config/serviceAccountKey.json', 'SERVICEACCOUNTKEY.JSON', '.git-credentials',
  ];
  for (const file of secretFiles) {
    assert.equal(packable(file), false, `Should exclude secret file: ${file}`);
  }
  assert.equal(packable('src/index.ts'), true);
  assert.equal(packable('package.json'), true);
  assert.equal(packable('components/Button.tsx'), true);
});

const toolExchange = (id, session, prompt, callId, cmd) => ({
  event_type: 'model.exchange', span_id: id, trace_id: `t-${id}`, session_id: session,
  session_started_at: new Date(0).toISOString(), provider: 'openrouter', route: '/v1/responses', method: 'POST',
  timestamp: new Date(1_790_000_000_000).toISOString(), completed_at: new Date(1_790_000_000_400).toISOString(),
  metrics: {},
  request: { headers: {}, bytes: 1, sha256: 'r', payload: { model: 'qwen', input: [{ role: 'user', type: 'message', content: prompt }] } },
  response: { status: 200, headers: {}, bytes: 1, sha256: 's', payload: { output: [{ type: 'function_call', call_id: callId, name: 'exec_command', arguments: JSON.stringify({ cmd }) }] } },
});

test('keepOnlySandbox strips other sessions, null-session rows, shared caches, errors and search rows while keeping the target sandbox', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-keep-sandbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'evidence.db');
  const kept = 'rtp-' + 'a'.repeat(32);
  const other = 'rtp-' + 'b'.repeat(32);

  const store = openEvidenceStore(file);
  store.recordExchange(toolExchange('ex_keep', kept, 'kept prompt', 'call_keep', 'echo kept'));
  store.recordExchange(toolExchange('ex_other', other, 'secret other prompt', 'call_other', 'cat /etc/secret'));
  store.recordExchange(toolExchange('ex_null', null, 'secret null session prompt', 'call_null', 'env'));
  store.putSummary('sum_keep', 'ex_keep', { text: 'kept step summary' });
  store.putSummary('sum_other', 'ex_other', { text: 'secret step summary' });
  store.putSummary('recap_null', null, { summary: 'secret recap summary' });
  store.putSummary('ctx_null', null, { prompts: ['secret ctx'], answers: 'secret' });
  store.putExplanation('exp_other', { hypotheses: [{ title: 'secret explanation' }] });
  store.putCommandDescription('curl -H secret https://internal', 'called internal api', 'm');
  store.putCallAssessment('assess_keep', 'call_keep', 'jev-1', { severities: [{ level: 0 }] });
  store.putCallAssessment('assess_other', 'call_other', 'jev-1', { severities: [{ level: 3 }] });
  store.putCallAssessment('assess_null', null, 'jev-1', { category: 'run' });
  store.saveExperiment({ id: 'lab_keep', exchange_id: 'ex_keep', created_at: new Date().toISOString(), status: 'completed', kind: 'experiment', model: 'm' });
  store.saveExperiment({ id: 'lab_orphan', exchange_id: 'live-only', created_at: new Date().toISOString(), status: 'completed', kind: 'experiment', model: 'm' });
  store.recordSnapshot({ sessionId: kept, snapshot: { commit: 'a'.repeat(40), taken_on: 'prompt', taken_at: new Date().toISOString(), changed: false } });
  store.recordSnapshot({ sessionId: other, snapshot: { commit: 'b'.repeat(40), taken_on: 'prompt', taken_at: new Date().toISOString(), changed: false } });
  store.recordProcessStart({ containerId: 'c'.repeat(64), projectId: kept, raw: { event_id: 1, kind: 'exec_succeeded', pid: 10, ppid: 1, argv: ['echo', 'kept'], process_start_ns: '10', timestamp_ns: '20' }, startedMs: 1 });
  store.recordProcessStart({ containerId: 'd'.repeat(64), projectId: other, raw: { event_id: 2, kind: 'exec_succeeded', pid: 20, ppid: 1, argv: ['cat', 'secret'], process_start_ns: '10', timestamp_ns: '20' }, startedMs: 1 });
  store.recordProcessStart({ containerId: 'e'.repeat(64), projectId: null, raw: { event_id: 3, kind: 'exec_succeeded', pid: 30, ppid: 1, argv: ['id'], process_start_ns: '10', timestamp_ns: '20' }, startedMs: 1 });
  store.recordProxyError({ trace_id: 't-ex_other', timestamp: new Date().toISOString(), provider: 'openrouter', route: '/v1/responses', error: 'secret upstream failure', cause: { code: 'ECONNREFUSED' } });
  store.close();

  keepOnlySandbox(file, [kept]);

  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const one = (sql) => db.prepare(sql).get();
  const all = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));

  assert.deepEqual(all('SELECT external_session_id FROM agent_sessions'), [{ external_session_id: kept }]);
  assert.deepEqual(all('SELECT id FROM agent_exchanges'), [{ id: 'ex_keep' }]);
  assert.deepEqual(all('SELECT external_call_id FROM agent_tool_calls'), [{ external_call_id: 'call_keep' }]);
  assert.deepEqual(all('SELECT key, exchange_id FROM exchange_summaries'), [{ key: 'sum_keep', exchange_id: 'ex_keep' }]);
  assert.deepEqual(all('SELECT key, call_id FROM call_assessments'), [{ key: 'assess_keep', call_id: 'call_keep' }]);
  assert.deepEqual(all('SELECT id FROM lab_experiments'), [{ id: 'lab_keep' }]);
  assert.deepEqual(all('SELECT session_id FROM workspace_snapshots'), [{ session_id: kept }]);
  assert.deepEqual(all('SELECT project_id FROM runtime_sandboxes'), [{ project_id: kept }]);
  assert.equal(one('SELECT count(*) AS n FROM step_explanations').n, 0);
  assert.equal(one('SELECT count(*) AS n FROM command_descriptions').n, 0);
  assert.equal(one('SELECT count(*) AS n FROM proxy_errors').n, 0);
  assert.equal(all('SELECT DISTINCT session_external FROM search_events').length, 1);
  assert.equal(one('SELECT DISTINCT session_external FROM search_events').session_external, kept);
  assert.equal(one("SELECT count(*) AS n FROM search_fts WHERE search_fts MATCH 'secret'").n, 0);
  assert.ok(one("SELECT count(*) AS n FROM search_fts WHERE search_fts MATCH 'kept'").n >= 1);
});

test('keepOnlySandbox still clears unattributable caches and proxy errors when no other sandbox exists', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-single-sandbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'evidence.db');
  const kept = 'rtp-' + 'a'.repeat(32);

  const store = openEvidenceStore(file);
  store.recordExchange(toolExchange('ex_keep', kept, 'only sandbox prompt', 'call_keep', 'echo ok'));
  store.putSummary('recap_null', null, { summary: 'host recap' });
  store.putExplanation('exp_host', { hypotheses: [{ title: 'host explanation' }] });
  store.putCommandDescription('secret host cmd', 'did secret work');
  store.putCallAssessment('cat_null', null, 'jev-1', { category: 'run' });
  store.recordProxyError({ trace_id: 't-host', timestamp: new Date().toISOString(), provider: 'openai', route: '/v1/responses', error: 'host failure' });
  store.close();

  keepOnlySandbox(file, [kept]);

  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM agent_exchanges').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM exchange_summaries').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM step_explanations').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM command_descriptions').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM call_assessments').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM proxy_errors').get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM search_events WHERE kind = 'proxy_error'").get().n, 0);
});

