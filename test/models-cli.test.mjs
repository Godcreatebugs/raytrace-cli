// Managed models in the CLI (plan v2 Step 5): `raytrace models`, `sandbox create --model`,
// `sandbox create --from ... --model`, `sandbox model`, `sandbox usage`, and `raytrace usage`
// both signed in and inside a managed sandbox, against a mock control API and bridge.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { insideManagedSandbox, modelFields, modelHeaders, parseMaxSpend, parseModel } from '../src/models.mjs';

const BIN = new URL('../bin/raytrace.mjs', import.meta.url).pathname;
const SID = `rtp-${'a'.repeat(32)}`;
const CHILD = `rtp-${'b'.repeat(32)}`;
const MODELS = { models: [
  { id: 'claude-sonnet', display_name: 'Claude Sonnet', tier: 'frontier', small_model: 'claude-haiku', context_window: 200000,
    verified_agents: ['claude-code'], protocols: ['anthropic', 'openai_chat'], price_in_per_1m_usd: 3.3, price_out_per_1m_usd: 16.5, cache_read_per_1m_usd: 0.33 },
  { id: 'qwen3-coder', display_name: 'Qwen3 Coder', tier: 'open', small_model: 'qwen3-coder', context_window: 262144,
    verified_agents: ['claude-code', 'codex'], protocols: ['anthropic', 'openai_chat'], price_in_per_1m_usd: 0.44, price_out_per_1m_usd: 1.76, cache_read_per_1m_usd: null },
], fee_note: "Prices include RayTrace's 10% fee: $1.00 of credit buys $0.90 of model usage." };
const VIEW = { model_billing_mode: 'managed', default_model: 'claude-sonnet', model_policy: 'pinned', max_model_spend_usd: 25,
  model_spent_usd: 1.25, compute_spent_usd: 0.4, model_blocked_reason: null };
const SANDBOX_USAGE = {
  id: SID, name: 'api', size: 'medium', ...VIEW, compute_usd: 0.4, model_usd: 1.25, total_usd: 1.65, cap_used_pct: 5,
  models: [{ model_id: 'claude-sonnet', calls: 40, failed_calls: 1, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 9000,
    cache_write_tokens: 0, cache_hit_pct: 90, usd: 1.2 }],
  branch_tree: { root_id: SID, outcomes_available: true, total_usd: 2.15, sandboxes: [
    { sandbox_id: SID, name: 'api', parent_sandbox_id: null, default_model: 'claude-sonnet', total_usd: 1.65,
      outcome: { status: 'passed', exit_code: 0, command: 'pytest -q' } },
    { sandbox_id: CHILD, name: 'api-qwen', parent_sandbox_id: SID, default_model: 'qwen3-coder', total_usd: 0.5,
      outcome: { status: 'failed', exit_code: 1, command: 'pytest -q' } },
  ] },
};
const ORG_USAGE = {
  scope: 'team', total_usd: 12.5, wallet: { balance_usd: 87.5 },
  compute: { total_usd: 4.5, total_hours: 56.25, by_size: [{ size: 'medium', hours: 50, usd: 4 }, { size: 'small', hours: 6.25, usd: 0.5 }] },
  models: { total_usd: 8, unsettled_usd: 0.0125, total_calls: 900, by_model: [{ model_id: 'claude-sonnet', calls: 900, cache_hit_pct: 81.5, usd: 8 }] },
  paid_vs_matched: { paid_usd: 10, matched_usd: 2.5 },
  by_sandbox: [{ sandbox_id: SID, name: 'api', default_model: 'claude-sonnet', compute_usd: 4.5, model_usd: 8, total_usd: 12.5 }],
};

function mockApi(t, { calls = [] } = {}) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const type = req.headers['content-type'] || '';
      const body = type.includes('application/json') && raw.length ? JSON.parse(raw) : null;
      calls.push({ method: req.method, path: req.url, body, headers: req.headers, raw });
      const route = `${req.method} ${req.url.split('?')[0]}`;
      const send = (status, out) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); };
      if (route === 'GET /v1/models') return send(200, MODELS);
      if (route === 'GET /v1/beta/status') return send(404, { error: 'none' });
      if (route === 'POST /v1/sandboxes') {
        const managed = req.headers['x-raytrace-model'] || body?.model;
        return send(201, { id: SID, name: 'app', status: 'running', size: 'small', transcripts: true,
          ...(managed ? { ...VIEW, default_model: managed } : { model_billing_mode: 'byo_signin' }) });
      }
      if (route === `POST /v1/sandboxes/${SID}/branch`) {
        return send(201, { id: CHILD, name: 'child', status: 'running', parent_sandbox_id: SID,
          ...(body.model === null ? { model_billing_mode: 'byo_signin' } : { ...VIEW, default_model: body.model || 'claude-sonnet' }) });
      }
      if (route === 'GET /v1/sandboxes') return send(200, [{ id: SID, name: 'api', status: 'running', size: 'small', created: Date.now() / 1000, ...VIEW }]);
      if (route === `GET /v1/sandboxes/${SID}/model`) return send(200, { id: SID, ...VIEW, model_blocked_reason: 'model_cap' });
      if (route === `PATCH /v1/sandboxes/${SID}/model`) {
        return send(200, { id: SID, ...(body.model === null ? { model_billing_mode: 'byo_signin' } : { ...VIEW,
          default_model: body.model || VIEW.default_model, model_policy: body.model_policy || VIEW.model_policy,
          max_model_spend_usd: 'max_model_spend_usd' in body ? body.max_model_spend_usd : 25 }), note: 'Applies to new shells and commands.' });
      }
      if (route === `GET /v1/sandboxes/${SID}/usage`) return send(200, SANDBOX_USAGE);
      if (route === 'GET /v1/usage') return send(200, ORG_USAGE);
      return send(404, { error: `unexpected ${route}` });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => server.close());
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
}

function runCli(t, args, { url = 'http://127.0.0.1:1', cwd = tmpdir(), env = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-models-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_API_KEY: 'test-key', RAYTRACE_API_URL: url,
      RAYTRACE_NO_UPDATE_CHECK: '1', CI: '1', RAYTRACE_MODEL: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '', ...env },
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

function gitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-models-repo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'README.md'), '# app\n');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '.'], { cwd: dir });
  return dir;
}

test('flag parsing: --model, --model-policy and --max-model-spend', () => {
  assert.equal(parseModel(undefined), undefined);
  assert.equal(parseModel('claude-sonnet'), 'claude-sonnet');
  assert.equal(parseModel(' acme/Coder_v2:fast '), 'acme/Coder_v2:fast');     // custom catalog ids, as hosts accept them
  assert.equal(parseModel('None'), null);
  assert.throws(() => parseModel('x'.repeat(101)), (e) => e.exitCode === 2);
  assert.throws(() => parseModel('none', { allowNone: false }), /already uses your own sign-in/);
  assert.throws(() => parseModel('claude sonnet'), (e) => e.exitCode === 2);
  assert.equal(parseMaxSpend('25'), 25);
  assert.equal(parseMaxSpend('$7.5'), 7.5);
  assert.equal(parseMaxSpend('None'), null);
  for (const bad of ['0', '-1', 'abc', '']) assert.throws(() => parseMaxSpend(bad), (e) => e.exitCode === 2, bad);
  assert.deepEqual(modelFields({ model: 'qwen3-coder', 'max-model-spend': 'none' }), { model: 'qwen3-coder', max_model_spend_usd: null });
  assert.throws(() => modelFields({ 'max-model-spend': '5' }), /need --model/);
  assert.deepEqual(modelFields({ 'max-model-spend': '5' }, { branch: true }), { max_model_spend_usd: 5 });
  assert.throws(() => modelFields({ model: 'none' }), (e) => e.exitCode === 2);
  assert.deepEqual(modelFields({ model: 'none' }, { branch: true }), { model: null });
  assert.throws(() => modelFields({ model: 'none', 'max-model-spend': '5' }, { branch: true }), /own sign-in/);
  assert.throws(() => modelFields({ model: 'x', 'model-policy': 'cheapest' }), /Invalid --model-policy/);
  assert.deepEqual(modelHeaders({ model: 'claude-sonnet', model_policy: 'catalog', max_model_spend_usd: null }),
    { 'x-raytrace-model': 'claude-sonnet', 'x-raytrace-model-policy': 'catalog', 'x-raytrace-max-model-spend': 'none' });
  assert.deepEqual(modelHeaders({}), {});
});

test('inside a sandbox on RayTrace models: found from its environment, never from a user key', () => {
  const env = { RAYTRACE_MODEL: 'claude-sonnet', ANTHROPIC_AUTH_TOKEN: 'rtm_abc', ANTHROPIC_BASE_URL: 'http://bridge:8790/' };
  assert.deepEqual(insideManagedSandbox(env), { token: 'rtm_abc', base: 'http://bridge:8790' });
  assert.equal(insideManagedSandbox({ ...env, ANTHROPIC_AUTH_TOKEN: 'sk-ant-xyz' }), null);
  assert.equal(insideManagedSandbox({ ...env, RAYTRACE_MODEL: '' }), null);
  assert.equal(insideManagedSandbox({}), null);
});

test('raytrace models lists billed prices, and --json passes the API answer through', async (t) => {
  const url = await mockApi(t);
  const res = await runCli(t, ['models'], { url });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /MODEL\s+TIER\s+IN\/1M\s+OUT\/1M/);
  assert.match(res.stdout, /claude-sonnet\s+frontier\s+\$3\.30\s+\$16\.50\s+\$0\.33\s+200k\s+claude-haiku\s+claude-code/);
  assert.match(res.stdout, /qwen3-coder\s+open\s+\$0\.44\s+\$1\.76\s+-\s+262k/);
  assert.match(res.stdout, /10% fee/);
  const json = await runCli(t, ['models', '--json'], { url });
  assert.deepEqual(JSON.parse(json.stdout), MODELS);
  assert.equal((await runCli(t, ['models', 'extra'], { url })).code, 2);
});

test('sandbox create --model sends it with the upload and says no sign-in is needed', async (t) => {
  const calls = [];
  const url = await mockApi(t, { calls });
  const res = await runCli(t, ['sandbox', 'create', '--model', 'qwen3-coder', '--max-model-spend', '10', '--model-policy', 'catalog'],
    { url, cwd: gitRepo(t) });
  assert.equal(res.code, 0, res.stderr);
  const create = calls.find((c) => c.method === 'POST' && c.path === '/v1/sandboxes');
  assert.equal(create.headers['x-raytrace-model'], 'qwen3-coder');
  assert.equal(create.headers['x-raytrace-max-model-spend'], '10');
  assert.equal(create.headers['x-raytrace-model-policy'], 'catalog');
  assert.ok(gunzipSync(create.raw).length > 0);
  assert.match(res.stdout, /Models: RayTrace qwen3-coder/);
  assert.doesNotMatch(res.stdout, /asks you to sign in/);
});

test('sandbox create without --model keeps your own sign-in; bad model flags exit 2 before any upload', async (t) => {
  const calls = [];
  const url = await mockApi(t, { calls });
  const plain = await runCli(t, ['sandbox', 'create'], { url, cwd: gitRepo(t) });
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(calls.find((c) => c.path === '/v1/sandboxes').headers['x-raytrace-model'], undefined);
  assert.match(plain.stdout, /asks you to sign in/);
  calls.length = 0;
  for (const args of [
    ['sandbox', 'create', '--max-model-spend', '5'],
    ['sandbox', 'create', '--model', 'none'],
    ['sandbox', 'create', '--model', 'claude-sonnet', '--max-model-spend', '0'],
    ['sandbox', 'create', '--model', 'claude-sonnet', '--local'],
    ['sandbox', 'create', '--from', SID, '--model', 'none', '--max-model-spend', '5'],
  ]) {
    const res = await runCli(t, args, { url, cwd: gitRepo(t) });
    assert.equal(res.code, 2, `${args.join(' ')}: ${res.code} ${res.stderr}`);
  }
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

test('sandbox create --from: another model, or none for your own sign-in', async (t) => {
  const calls = [];
  const url = await mockApi(t, { calls });
  const res = await runCli(t, ['sandbox', 'create', '--from', SID, '--model', 'qwen3-coder', '--max-model-spend', '5'], { url });
  assert.equal(res.code, 0, res.stderr);
  const branch = calls.find((c) => c.path === `/v1/sandboxes/${SID}/branch`);
  assert.equal(branch.body.model, 'qwen3-coder');
  assert.equal(branch.body.max_model_spend_usd, 5);
  assert.match(res.stdout, /Models: RayTrace qwen3-coder/);
  calls.length = 0;
  const byo = await runCli(t, ['sandbox', 'create', '--from', SID, '--model', 'none'], { url });
  assert.equal(byo.code, 0, byo.stderr);
  assert.equal(calls.find((c) => c.path.endsWith('/branch')).body.model, null);
  assert.match(byo.stdout, /your own Claude \/ Codex sign-in/);
  calls.length = 0;
  await runCli(t, ['sandbox', 'create', '--from', SID], { url });
  assert.equal('model' in calls.find((c) => c.path.endsWith('/branch')).body, false);   // the child keeps the parent's
});

test('sandbox model shows, changes, and goes back to your own sign-in', async (t) => {
  const calls = [];
  const url = await mockApi(t, { calls });
  const show = await runCli(t, ['sandbox', 'model', SID], { url });
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.stdout, /RayTrace claude-sonnet \(pinned; cap \$25\.00, \$1\.25 spent\)/);
  assert.match(show.stdout, /reached its cap/);
  const change = await runCli(t, ['sandbox', 'model', SID, 'qwen3-coder', '--max-model-spend', 'none'], { url });
  assert.equal(change.code, 0, change.stderr);
  assert.deepEqual(calls.filter((c) => c.method === 'PATCH').at(-1).body, { model: 'qwen3-coder', max_model_spend_usd: null });
  assert.match(change.stdout, /qwen3-coder \(pinned; no cap/);
  assert.match(change.stdout, /new shells and commands/);
  const capOnly = await runCli(t, ['sandbox', 'model', SID, '--max-model-spend', '50'], { url });
  assert.equal(capOnly.code, 0, capOnly.stderr);
  assert.deepEqual(calls.filter((c) => c.method === 'PATCH').at(-1).body, { max_model_spend_usd: 50 });
  // --model works here too; naming the model twice is refused before any request.
  const flag = await runCli(t, ['sandbox', 'model', SID, '--model', 'qwen3-coder'], { url });
  assert.equal(flag.code, 0, flag.stderr);
  assert.deepEqual(calls.filter((c) => c.method === 'PATCH').at(-1).body, { model: 'qwen3-coder' });
  const patches = calls.filter((c) => c.method === 'PATCH').length;
  const twice = await runCli(t, ['sandbox', 'model', SID, 'qwen3-coder', '--model', 'claude-sonnet'], { url });
  assert.equal(twice.code, 2, twice.stderr);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, patches);
  // One sandbox and a model name: that sandbox is meant.
  const sole = await runCli(t, ['sandbox', 'model', 'none'], { url });
  assert.equal(sole.code, 0, sole.stderr);
  assert.deepEqual(calls.filter((c) => c.method === 'PATCH').at(-1).body, { model: null });
  assert.match(sole.stdout, /own Claude \/ Codex sign-in/);
});

test('sandbox usage: spend, models, cap and the branch tree with test results', async (t) => {
  const url = await mockApi(t);
  const res = await runCli(t, ['sandbox', 'usage', SID], { url });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /api \(medium\): \$1\.65 = compute \$0\.40 \+ models \$1\.25/);
  assert.match(res.stdout, /Cap used: 5%/);
  assert.match(res.stdout, /claude-sonnet\s+40\s+1\s+1000\s+500\s+90%\s+\$1\.2000/);
  assert.match(res.stdout, /Branch tree \(\$2\.15 in all\):\n  api  claude-sonnet  \$1\.65  passed \(pytest -q\) <- this one\n    api-qwen  qwen3-coder  \$0\.50  failed \(pytest -q\)/);
  const json = await runCli(t, ['sandbox', 'usage', SID, '--json'], { url });
  assert.deepEqual(JSON.parse(json.stdout), SANDBOX_USAGE);
});

test('raytrace usage: compute and models from the one balance', async (t) => {
  const calls = [];
  const url = await mockApi(t, { calls });
  const res = await runCli(t, ['usage', '--days', '7', '--scope', 'me'], { url });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(calls.at(-1).path, '/v1/usage?days=7&scope=me');
  assert.match(res.stdout, /\$12\.50/);
  assert.match(res.stdout, /compute\s+\$4\.50\s+56\.25 h \(medium 50 h, small 6\.25 h\)/);
  assert.match(res.stdout, /models\s+\$8\.00\s+900 calls \(\$0\.0125 not settled yet\)/);
  assert.match(res.stdout, /from paid credit \$10\.00, from matched credit \$2\.50/);
  assert.match(res.stdout, /Balance: \$87\.50/);
  for (const args of [['usage', '--days', '0'], ['usage', '--days', '91'], ['usage', '--scope', 'everyone'], ['usage', 'x']]) {
    assert.equal((await runCli(t, args, { url })).code, 2, args.join(' '));
  }
});

test('raytrace usage inside a managed sandbox reads its own spend from the bridge with its model token', async (t) => {
  const seen = [];
  const bridge = createServer((req, res) => {
    seen.push({ path: req.url, key: req.headers['x-api-key'] });
    const ok = req.url === '/raytrace/usage' && req.headers['x-api-key'] === 'rtm_sandbox_token';
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { id: SID, name: 'api', ...VIEW, model_spent_usd: 20, cap_used_pct: 80,
      models: [{ model_id: 'claude-sonnet', calls: 300, usd: 19.5 }, { model_id: 'claude-haiku', calls: 90, usd: 0.5 }] }
      : { error: "This sandbox's RayTrace model access was revoked or used from outside the sandbox." }));
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  t.after(() => bridge.close());
  const env = { RAYTRACE_MODEL: 'claude-sonnet', ANTHROPIC_AUTH_TOKEN: 'rtm_sandbox_token',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${bridge.address().port}`, RAYTRACE_API_KEY: '' };
  const res = await runCli(t, ['usage'], { env });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(seen, [{ path: '/raytrace/usage', key: 'rtm_sandbox_token' }]);
  assert.match(res.stdout, /This sandbox \(api\): RayTrace claude-sonnet/);
  assert.match(res.stdout, /Cap used: 80% \(\$20\.00 of \$25\.00\)/);
  assert.match(res.stdout, /claude-haiku\s+90 calls\s+\$0\.5000/);
  const refused = await runCli(t, ['usage'], { env: { ...env, ANTHROPIC_AUTH_TOKEN: 'rtm_wrong' } });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /revoked or used from outside/);
  // An empty --days or --scope is a mistake, not "use the bridge".
  for (const args of [['usage', '--days', ''], ['usage', '--scope', '']]) {
    assert.equal((await runCli(t, args, { env })).code, 2, args.join(' '));
  }
  assert.equal(seen.length, 2);     // the two calls above, none for the refused flags
});

test('raytrace usage inside a sandbox gives up on a bridge that does not answer', async (t) => {
  const stalled = createServer(() => { /* never answers */ });
  await new Promise((r) => stalled.listen(0, '127.0.0.1', r));
  t.after(() => { stalled.closeAllConnections(); stalled.close(); });
  const res = await runCli(t, ['usage'], { env: { RAYTRACE_MODEL: 'claude-sonnet', ANTHROPIC_AUTH_TOKEN: 'rtm_x',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${stalled.address().port}`, RAYTRACE_API_KEY: '', RAYTRACE_BRIDGE_TIMEOUT_MS: '300' } });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /did not answer within 0\.3s/);
});
