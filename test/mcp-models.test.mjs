import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SID = `rtp-${'a'.repeat(32)}`;
const CHILD = `rtp-${'b'.repeat(32)}`;
const LOCAL_ID = `rtp-${'c'.repeat(32)}`;
const MODELS = {
  models: [
    { id: 'claude-sonnet', display_name: 'Claude Sonnet', tier: 'frontier', small_model: 'claude-haiku', context_window: 200000,
      verified_agents: ['claude-code'], price_in_per_1m_usd: 3.3, price_out_per_1m_usd: 16.5, cache_read_per_1m_usd: 0.33 },
    { id: 'qwen3-coder', display_name: 'Qwen3 Coder', tier: 'open', small_model: null, context_window: 262144,
      verified_agents: ['claude-code', 'codex'], price_in_per_1m_usd: 0.44, price_out_per_1m_usd: 1.76, cache_read_per_1m_usd: null },
  ],
  fee_note: "Prices include RayTrace's 10% fee.",
};
const VIEW = { model_billing_mode: 'managed', default_model: 'claude-sonnet', model_policy: 'pinned',
  max_model_spend_usd: 25, model_spent_usd: 1.25, compute_spent_usd: 0.4, model_blocked_reason: null };
const USAGE = {
  id: SID, name: 'api', size: 'medium', ...VIEW, compute_usd: 0.4, model_usd: 1.25, total_usd: 1.65, cap_used_pct: 5,
  models: [{ model_id: 'claude-sonnet', calls: 40, failed_calls: 1, input_tokens: 1000, output_tokens: 500, cache_hit_pct: 90, usd: 1.2 }],
  branch_tree: { root_id: SID, outcomes_available: true, total_usd: 2.15, sandboxes: [
    { sandbox_id: SID, name: 'api', parent_sandbox_id: null, default_model: 'claude-sonnet', total_usd: 1.65, outcome: { status: 'passed', command: 'npm test' } },
    { sandbox_id: CHILD, name: 'api-qwen', parent_sandbox_id: SID, default_model: 'qwen3-coder', total_usd: 0.5, outcome: { status: 'failed', command: 'npm test' } },
  ] },
};

async function startMcp(t, respond, { localBoxes = {} } = {}) {
  const calls = [];
  const api = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = (req.headers['content-type'] || '').includes('application/json') && raw.length ? JSON.parse(raw) : null;
      const call = { method: req.method, path: req.url, headers: req.headers, body };
      calls.push(call);
      const [status, out] = respond(call, calls.length);
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const home = await mkdtemp(join(tmpdir(), 'raytrace-mcp-models-'));
  if (Object.keys(localBoxes).length) await writeFile(join(home, 'sandboxes.json'), JSON.stringify(localBoxes));
  const child = spawn(process.execPath, ['bin/raytrace.mjs', 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_API_KEY: 'test-only-key', RAYTRACE_API_URL: `http://127.0.0.1:${api.address().port}` },
  });
  t.after(async () => { child.kill(); await new Promise((r) => api.close(r)); await rm(home, { recursive: true, force: true }); });
  const waiting = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (let end; (end = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, end); buf = buf.slice(end + 1);
      if (line.trim()) { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); }
    }
  });
  let next = 1;
  const rpc = (method, params) => new Promise((r) => { const id = next++; waiting.set(id, r); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const call = async (name, args = {}) => { const { result } = await rpc('tools/call', { name, arguments: args }); return { ...result, text: result.content[0].text }; };
  return { call, calls };
}

async function gitRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-mcp-repo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'README.md'), '# app\n');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '.'], { cwd: dir });
  return dir;
}

test('list_models returns catalog prices and handles an empty catalog', async (t) => {
  let payload = MODELS;
  const { call, calls } = await startMcp(t, () => [200, payload]);
  const full = await call('list_models');
  assert.equal(full.isError, undefined);
  assert.deepEqual([calls[0].method, calls[0].path], ['GET', '/v1/models']);
  assert.match(full.text, /claude-sonnet \(frontier\).*\$3\.30\/1M.*\$16\.50\/1M.*200k context/);
  assert.match(full.text, /10% fee/);
  assert.deepEqual(full.structuredContent, MODELS);
  payload = { models: [] };
  assert.match((await call('list_models')).text, /No RayTrace models/);
});

test('create_sandbox and branch_sandbox forward managed model settings and report managed mode', async (t) => {
  const { call, calls } = await startMcp(t, ({ method, path, headers, body }) => {
    if (path === '/v1/beta/status') return [404, { error: 'none' }];
    if (method === 'POST' && path === '/v1/sandboxes') {
      const m = headers['x-raytrace-model'] || body?.model;
      return [201, { id: SID, name: 'app', status: 'running', transcripts: true, ...(m ? { ...VIEW, default_model: m } : { model_billing_mode: 'byo_signin' }) }];
    }
    if (method === 'POST' && path === `/v1/sandboxes/${SID}/branch`) {
      return [201, { id: CHILD, name: 'child', status: 'running', ...(body.model === null ? { model_billing_mode: 'byo_signin' } : { ...VIEW, default_model: body.model || 'claude-sonnet' }) }];
    }
    if (method === 'GET' && path === '/v1/sandboxes') return [200, [{ id: SID, name: 'api', status: 'running', created: Date.now() / 1000, ...VIEW }]];
    return [404, { error: `unexpected ${method} ${path}` }];
  });

  const repo = await gitRepo(t);
  const created = await call('create_sandbox', { path: repo, connect: false, model: 'qwen3-coder', model_policy: 'catalog', max_model_spend_usd: null });
  assert.equal(created.isError, undefined, created.text);
  const uploadCall = calls.find((c) => c.method === 'POST' && c.path === '/v1/sandboxes');
  assert.equal(uploadCall.headers['x-raytrace-model'], 'qwen3-coder');
  assert.equal(uploadCall.headers['x-raytrace-model-policy'], 'catalog');
  assert.equal(uploadCall.headers['x-raytrace-max-model-spend'], 'none');
  assert.match(created.text, /Models: RayTrace qwen3-coder/);
  assert.doesNotMatch(created.text, /asks the user to sign in/);

  const fromMaster = await call('create_sandbox', { master: 'base', empty: true, connect: false, model: 'claude-sonnet', max_model_spend_usd: 15 });
  assert.equal(fromMaster.isError, undefined, fromMaster.text);
  assert.deepEqual(calls.filter((c) => c.path === '/v1/sandboxes').at(-1).body, { name: 'base-sandbox', master: 'base', model: 'claude-sonnet', max_model_spend_usd: 15 });

  const branched = await call('branch_sandbox', { parent: SID, model: 'qwen3-coder', max_model_spend_usd: 5 });
  assert.equal(branched.isError, undefined, branched.text);
  assert.equal(calls.at(-1).body.model, 'qwen3-coder');
  assert.equal(calls.at(-1).body.max_model_spend_usd, 5);
  assert.match(branched.text, /Models: RayTrace qwen3-coder/);

  const byo = await call('branch_sandbox', { parent: SID, model: null });
  assert.equal(byo.isError, undefined, byo.text);
  assert.equal(calls.at(-1).body.model, null);
  assert.match(byo.text, /your own Claude \/ Codex sign-in/);

  const inherited = await call('branch_sandbox', { parent: SID });
  assert.equal(inherited.isError, undefined, inherited.text);
  assert.equal('model' in calls.at(-1).body, false);

  const listed = await call('list_sandboxes');
  assert.match(listed.text, /\[model claude-sonnet\]/);
});

test('sandbox_model views and updates models, and sandbox_usage reports spend and branch tree', async (t) => {
  const { call, calls } = await startMcp(t, ({ method, path, body }) => {
    if (method === 'GET' && path === `/v1/sandboxes/${SID}/model`) return [200, { id: SID, ...VIEW, model_blocked_reason: 'model_cap' }];
    if (method === 'PATCH' && path === `/v1/sandboxes/${SID}/model`) {
      return [200, { id: SID, ...(body.model === null ? { model_billing_mode: 'byo_signin' } : { ...VIEW, default_model: body.model || VIEW.default_model, max_model_spend_usd: 'max_model_spend_usd' in body ? body.max_model_spend_usd : 25 }), note: 'Applies to new shells.' }];
    }
    if (method === 'GET' && path === `/v1/sandboxes/${SID}/usage`) return [200, USAGE];
    return [404, { error: `unexpected ${method} ${path}` }];
  });

  const shown = await call('sandbox_model', { id: SID });
  assert.equal(shown.isError, undefined, shown.text);
  assert.equal(calls[0].method, 'GET');
  assert.match(shown.text, /RayTrace claude-sonnet \(pinned; cap \$25\.00, \$1\.25 spent\)/);
  assert.match(shown.text, /reached its cap/);

  const updated = await call('sandbox_model', { id: SID, model: 'qwen3-coder', max_model_spend_usd: null });
  assert.equal(updated.isError, undefined, updated.text);
  assert.deepEqual(calls[1].body, { model: 'qwen3-coder', max_model_spend_usd: null });
  assert.match(updated.text, /qwen3-coder \(pinned; no cap/);
  assert.match(updated.text, /Applies to new shells/);

  const byo = await call('sandbox_model', { id: SID, model: 'none' });
  assert.equal(byo.isError, undefined, byo.text);
  assert.deepEqual(calls[2].body, { model: null });
  assert.match(byo.text, /own Claude \/ Codex sign-in/);

  const usage = await call('sandbox_usage', { id: SID });
  assert.equal(usage.isError, undefined, usage.text);
  assert.match(usage.text, /api \(medium\): \$1\.65 = compute \$0\.40 \+ models \$1\.25/);
  assert.match(usage.text, /Cap used: 5%/);
  assert.match(usage.text, /claude-sonnet: 40 calls \(1 failed\), 1000 in \/ 500 out, 90% cache hit, \$1\.2000/);
  assert.match(usage.text, /Branch tree \(\$2\.15 in all\):/);
  assert.match(usage.text, /api-qwen  qwen3-coder  \$0\.50  failed \(npm test\)/);
  assert.deepEqual(usage.structuredContent, USAGE);
});

test('invalid model arguments and local sandboxes are refused before hitting the API', async (t) => {
  const { call, calls } = await startMcp(t, () => [200, {}], {
    localBoxes: { [LOCAL_ID]: { name: 'local-box', root: '/tmp', created: new Date().toISOString() } },
  });
  for (const [tool, args] of [
    ['create_sandbox', { model: null }],
    ['create_sandbox', { model: 'none' }],
    ['create_sandbox', { max_model_spend_usd: 5 }],
    ['create_sandbox', { model: 'claude-sonnet', max_model_spend_usd: 0 }],
    ['create_sandbox', { model: 'claude-sonnet', max_model_spend_usd: '25' }],
    ['create_sandbox', { local: true, model: 'claude-sonnet' }],
    ['branch_sandbox', { parent: SID, model: null, max_model_spend_usd: 5 }],
    ['branch_sandbox', { parent: 'local-box', model: 'claude-sonnet' }],
    ['sandbox_model', { id: SID, model: null, max_model_spend_usd: 5 }],
    ['sandbox_model', { id: SID, model: 'bad model' }],
    ['sandbox_model', { id: LOCAL_ID }],
    ['sandbox_usage', { id: LOCAL_ID }],
  ]) {
    const res = await call(tool, args);
    assert.equal(res.isError, true, `${tool}(${JSON.stringify(args)}) should fail: ${res.text}`);
  }
  assert.equal(calls.length, 0);
});
