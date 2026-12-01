// RayTrace's managed models in the TS SDK (plan v2 Step 5): the same surface as the Python SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RayTrace } from '../src/index.mjs';

const SID = 'rtp-' + 'a'.repeat(32);
const CHILD = 'rtp-' + 'b'.repeat(32);
const VIEW = { model_billing_mode: 'managed', default_model: 'claude-sonnet', model_policy: 'pinned', max_model_spend_usd: 25, model_spent_usd: 1.25, model_blocked_reason: null };

function client() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method, path: u.pathname + u.search, headers: init.headers || {}, body });
    const reply = (status, data) => new Response(JSON.stringify(data), { status });
    if (u.pathname === '/v1/models') return reply(200, { models: [{ id: 'claude-sonnet', protocols: ['anthropic'] }] });
    if (method === 'POST' && u.pathname === '/v1/sandboxes') return reply(201, { id: SID, status: 'running', ...VIEW });
    if (method === 'POST' && u.pathname === `/v1/sandboxes/${SID}/branch`) return reply(201, { id: CHILD, status: 'running' });
    if (u.pathname === `/v1/sandboxes/${SID}/model`) return reply(200, { id: SID, ...VIEW, ...(method === 'PATCH' ? { note: 'later' } : {}) });
    if (u.pathname === `/v1/sandboxes/${SID}/model-token/rotate`) return reply(200, { id: SID, rotated_at: 1 });
    if (u.pathname === `/v1/sandboxes/${SID}/usage`) return reply(200, { id: SID, total_usd: 1.65, ...(u.search ? { calls: { req_rt1: { usd: 0.01 } } } : {}) });
    if (u.pathname === '/v1/usage') return reply(200, { total_usd: 12.5, scope: u.searchParams.get('scope') || 'team' });
    return reply(404, { error: `unexpected ${method} ${u.pathname}` });
  };
  const rt = new RayTrace({ apiKey: 'rtk_test', baseUrl: 'https://api.example.test', fetchImpl });
  return { rt, calls, last: (method) => calls.filter((c) => c.method === method).at(-1) };
}

test('models.list and usage.summary', async () => {
  const { rt, calls } = client();
  assert.deepEqual((await rt.models.list()).map((m) => m.id), ['claude-sonnet']);
  assert.equal((await rt.usage.summary()).scope, 'team');
  assert.equal(calls.at(-1).path, '/v1/usage?days=30');
  assert.equal((await rt.usage.summary({ days: 7, scope: 'me' })).scope, 'me');
  assert.equal(calls.at(-1).path, '/v1/usage?days=7&scope=me');
  for (const bad of [{ days: 0 }, { days: 91 }, { days: 1.5 }, { scope: 'all' }]) await assert.rejects(rt.usage.summary(bad));
});

test('create with a model: upload headers, or metadata with a master; bad fields refused before any request', async () => {
  const { rt, calls, last } = client();
  const sb = await rt.sandboxes.create({ files: { 'a.py': 'x' }, model: 'qwen3-coder', modelPolicy: 'catalog', maxModelSpendUsd: 10 });
  const h = last('POST').headers;
  assert.deepEqual([h['X-RayTrace-Model'], h['X-RayTrace-Model-Policy'], h['X-RayTrace-Max-Model-Spend']], ['qwen3-coder', 'catalog', '10']);
  assert.equal(sb.info.model_billing_mode, 'managed');
  await rt.sandboxes.create({ files: { 'a.py': 'x' }, model: 'claude-sonnet', maxModelSpendUsd: null });
  assert.equal(last('POST').headers['X-RayTrace-Max-Model-Spend'], 'none');
  await rt.sandboxes.create({ files: { 'a.py': 'x' } });
  assert.deepEqual(Object.keys(last('POST').headers).filter((k) => k.includes('Model')), []);
  await rt.sandboxes.create({ master: 'py-ml', model: 'claude-sonnet' });
  assert.equal(last('POST').body.model, 'claude-sonnet');
  await rt.sandboxes.create({ files: { 'a.py': 'x' }, model: 'acme/Coder_v2:fast' });
  assert.equal(last('POST').headers['X-RayTrace-Model'], 'acme/Coder_v2:fast');
  const before2 = calls.length;
  for (const bad of [{ model: 'x', maxModelSpendUsd: Infinity }, { model: 'x', maxModelSpendUsd: NaN }, { model: 'x'.repeat(101) }]) {
    await assert.rejects(rt.sandboxes.create({ files: { 'a.py': 'x' }, ...bad }), undefined, String(bad.maxModelSpendUsd ?? bad.model));
  }
  assert.equal(calls.length, before2);
  const before = calls.length;
  for (const bad of [{ model: 'Claude Sonnet' }, { model: 'x', modelPolicy: 'cheapest' }, { model: 'x', maxModelSpendUsd: 0 },
    { maxModelSpendUsd: 5 }, { model: null }]) {
    await assert.rejects(rt.sandboxes.create({ files: { 'a.py': 'x' }, ...bad }), undefined, JSON.stringify(bad));
  }
  assert.equal(calls.length, before);
});

test('branch keeps the parent model unless told; null is your own sign-in', async () => {
  const { rt, last } = client();
  await rt.sandboxes.branch(SID);
  assert.equal('model' in last('POST').body, false);
  await rt.sandboxes.branch(SID, { model: 'qwen3-coder', maxModelSpendUsd: 5 });
  assert.deepEqual([last('POST').body.model, last('POST').body.max_model_spend_usd], ['qwen3-coder', 5]);
  const parent = await rt.sandboxes.create({ files: { 'a.py': 'x' }, model: 'claude-sonnet' });
  assert.equal((await parent.branch({ model: null })).id, CHILD);
  assert.equal(last('POST').body.model, null);
  await assert.rejects(parent.branch({ model: null, maxModelSpendUsd: 5 }));
});

test('a sandbox reads and changes its models, rotates its token, and reads its usage', async () => {
  const { rt, last } = client();
  const sb = await rt.sandboxes.create({ files: { 'a.py': 'x' } });
  assert.equal((await sb.getModel()).default_model, 'claude-sonnet');
  assert.equal((await sb.setModel({ model: 'qwen3-coder', maxModelSpendUsd: null })).note, 'later');
  assert.deepEqual(last('PATCH').body, { model: 'qwen3-coder', max_model_spend_usd: null });
  assert.equal('note' in sb.info, false);
  await sb.setModel({ model: null });
  assert.deepEqual(last('PATCH').body, { model: null });
  await assert.rejects(sb.setModel({}));
  assert.equal((await sb.rotateModelToken()).rotated_at, 1);
  assert.equal((await sb.usage()).total_usd, 1.65);
  assert.equal((await sb.usage({ requestIds: ['req_rt1', 'req_rt2'] })).calls.req_rt1.usd, 0.01);
  assert.equal(last('GET').path, `/v1/sandboxes/${SID}/usage?request_ids=req_rt1,req_rt2`);
});
