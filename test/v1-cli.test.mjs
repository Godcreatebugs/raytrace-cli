import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseInheritScopes, parseRepoSpec, UsageError } from '../src/sandbox.mjs';

const BIN = new URL('../bin/raytrace.mjs', import.meta.url).pathname;
const PARENT_ID = `rtp-${'1'.repeat(32)}`;
const CHILD_ID = `rtp-${'2'.repeat(32)}`;
const MASTER_ID = `mst-${'3'.repeat(32)}`;
const ENV_ID = `envp-${'4'.repeat(32)}`;

function runCli(t, args, { url = 'http://127.0.0.1:1', cwd = tmpdir() } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-v1-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      RAYTRACE_HOME: home,
      RAYTRACE_API_KEY: 'test-key',
      RAYTRACE_API_URL: url,
      RAYTRACE_NO_UPDATE_CHECK: '1',
      CI: '1',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

test('parseInheritScopes enforces exact-set semantics and rejects invalid combinations with exitCode 2', () => {
  assert.deepEqual(parseInheritScopes({}), { workspace: true, env: true, secrets: false, auth: false });
  assert.deepEqual(parseInheritScopes({ empty: true }), { workspace: false, env: true, secrets: false, auth: false });
  assert.deepEqual(parseInheritScopes({ inherit: 'auth' }), { workspace: false, env: false, secrets: false, auth: true });
  assert.deepEqual(parseInheritScopes({ inherit: 'workspace,env,secrets' }), { workspace: true, env: true, secrets: true, auth: false });
  assert.deepEqual(parseInheritScopes({ inherit: 'none' }), { workspace: false, env: false, secrets: false, auth: false });
  assert.deepEqual(parseInheritScopes({ inherit: 'none', empty: true }), { workspace: false, env: false, secrets: false, auth: false });

  assert.throws(() => parseInheritScopes({ inherit: 'workspace', empty: true }), (err) => err instanceof UsageError && err.exitCode === 2);
  assert.throws(() => parseInheritScopes({ inherit: 'none,env' }), (err) => err instanceof UsageError && err.exitCode === 2);
  assert.throws(() => parseInheritScopes({ inherit: 'workspace,bogus' }), (err) => err instanceof UsageError && err.exitCode === 2);
  assert.throws(() => parseInheritScopes({ inherit: 'secrets', local: true }), (err) => err instanceof UsageError && err.exitCode === 2);
});

test('parseRepoSpec handles owner/name, :read, :write, and URLs', () => {
  assert.deepEqual(parseRepoSpec('acme/app'), { repo: 'acme/app', mode: 'write' });
  assert.deepEqual(parseRepoSpec('acme/app:read'), { repo: 'acme/app', mode: 'read' });
  assert.deepEqual(parseRepoSpec('acme/app:write'), { repo: 'acme/app', mode: 'write' });
  assert.deepEqual(parseRepoSpec('https://github.com/acme/app.git'), { repo: 'acme/app', mode: 'write' });
  assert.throws(() => parseRepoSpec('not-a-repo'));
});

test('superseded pre-1.0 CLI spellings and invalid --inherit combinations exit with code 2', async (t) => {
  for (const args of [
    ['sandbox', 'branch', PARENT_ID],
    ['sandbox', 'masters'],
    ['sandbox', 'publish', 'py-ml'],
    ['sandbox', 'delete-master', 'py-ml'],
    ['sandbox', 'rollback-master', 'py-ml', '1'],
    ['sandbox', 'create', '--master', '--name', 'py-ml'],
    ['sandbox', 'create', '--from', PARENT_ID, '--empty', '--inherit', 'workspace'],
    ['sandbox', 'create', '--from', PARENT_ID, '--inherit', 'none,env'],
    ['sandbox', 'create', '--from', PARENT_ID, '--from-master', 'py-ml'],
    ['env-profile', 'update', 'prod', '--admin-only', '--member-usable'],
  ]) {
    const res = await runCli(t, args);
    assert.equal(res.code, 2, `expected exit 2 for ${args.join(' ')}, got ${res.code}: ${res.stderr}`);
  }
});

test('v1.0.0 CLI: sandbox create --from, master group, env-profile update, and object repos', async (t) => {
  const calls = [];
  let repos = [{ repo: 'acme/core', mode: 'read' }];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = req.headers['content-type']?.includes('application/json') && raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method, path: req.url, body });
      const route = `${req.method} ${req.url}`;
      let status = 404;
      let out = { error: `unexpected ${route}` };
      if (route === `POST /v1/sandboxes/${PARENT_ID}/branch`) {
        status = 201;
        out = {
          id: CHILD_ID, name: body.name || 'child', status: 'running',
          parent_sandbox_id: PARENT_ID, parent_sandbox_name: 'parent-app',
          parent_turn_id: body.parent_turn_id || 'turn-auto-99',
          has_env: Boolean(body.inherit_env),
          env_profile_name: body.inherit_env_profile ? 'prod' : null,
        };
      } else if (route === 'GET /v1/sandboxes') {
        status = 200;
        out = [{
          id: CHILD_ID, name: 'child', status: 'running', size: 'small',
          created: Date.now() / 1000,
          parent_sandbox_id: PARENT_ID, parent_sandbox_name: 'parent-app',
          master_name: 'py-ml', master_version: 2, env_profile_name: 'prod',
        }];
      } else if (route === 'GET /v1/masters') {
        status = 200;
        out = {
          masters: [{
            id: MASTER_ID, name: 'py-ml', active_version: 2, rebuild_recommended: true,
            setup_sandbox_id: PARENT_ID,
            latest_snapshot: { version: 2, status: 'ready', size_bytes: 52428800, dependencies: { pypi: ['numpy'], npm: [], binaries: ['uv'] } },
            snapshots: [{ version: 1, status: 'ready', size_bytes: 40000000 }, { version: 2, status: 'ready', size_bytes: 52428800 }],
          }],
          storage_used_bytes: 104857600,
          storage_bytes: 1073741824,
        };
      } else if (route === `GET /v1/masters/${MASTER_ID}`) {
        status = 200;
        out = {
          id: MASTER_ID, name: 'py-ml', active_version: 2, description: 'Python ML stack',
          rebuild_recommended: true, setup_sandbox_id: PARENT_ID, setup_script: 'pip install numpy',
          snapshots: [
            { version: 1, status: 'ready', size_bytes: 40000000, created: 1700000000 },
            { version: 2, status: 'ready', size_bytes: 52428800, created: 1700005000, dependencies: { pypi: ['numpy', 'pytest'], npm: [], binaries: ['uv'] } },
          ],
        };
      } else if (route === 'POST /v1/masters') {
        status = 201;
        out = { id: MASTER_ID, name: body.name, setup_sandbox_id: PARENT_ID };
      } else if (route === `PUT /v1/masters/${MASTER_ID}`) {
        status = 200;
        out = { id: MASTER_ID, name: 'py-ml', active_version: body.active_version ?? 2, ...body };
      } else if (route === 'GET /v1/env-profiles') {
        status = 200;
        out = { profiles: [{ id: ENV_ID, name: 'prod', member_usable: true, key_count: 1, keys: ['API_KEY'] }] };
      } else if (route === `PUT /v1/env-profiles/${ENV_ID}`) {
        status = 200;
        out = { id: ENV_ID, name: 'prod', member_usable: body.member_usable ?? true, key_count: 2 };
      } else if (route === `GET /v1/sandboxes/${CHILD_ID}/repos`) {
        status = 200;
        out = { id: CHILD_ID, repos };
      } else if (route === `PUT /v1/sandboxes/${CHILD_ID}/repos`) {
        status = 200;
        repos = body.repos;
        out = { id: CHILD_ID, repos };
      }
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  // 1. sandbox create --from with exact-set --inherit
  const created = await runCli(t, [
    'sandbox', 'create', '--from', PARENT_ID, '--name', 'exp-1',
    '--inherit', 'workspace,env,secrets', '--inherit-git', 'read',
  ], { url });
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /parent turn: turn-auto-99/);
  const branchCall = calls.find((c) => c.path === `/v1/sandboxes/${PARENT_ID}/branch`);
  assert.deepEqual(branchCall.body, {
    name: 'exp-1',
    inherit_workspace: true,
    inherit_env: true,
    inherit_env_profile: true,
    inherit_auth: false,
    inherit_git: 'read',
  });

  // 2. sandbox list displays parent lineage
  const listed = await runCli(t, ['sandbox', 'list'], { url });
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /from:parent-app/);
  assert.match(listed.stdout, /master:py-ml@v2/);
  assert.match(listed.stdout, /env:prod/);

  // 3. master list + inspect + create + update + rollback
  const mList = await runCli(t, ['master', 'list'], { url });
  assert.equal(mList.code, 0, mList.stderr);
  assert.match(mList.stdout, /rebuild recommended/i);
  assert.match(mList.stdout, /Org snapshot storage: 100 MiB \/ 1\.0 GiB/);

  const mInspect = await runCli(t, ['master', 'inspect', 'py-ml'], { url });
  assert.equal(mInspect.code, 0, mInspect.stderr);
  assert.match(mInspect.stdout, /Snapshots:/);
  assert.match(mInspect.stdout, /v2.*\*active\*/);
  assert.match(mInspect.stdout, /Setup sandbox:/);
  assert.match(mInspect.stdout, /PyPI packages \(2\): numpy, pytest/);

  const mCreate = await runCli(t, ['master', 'create', 'py-ml', '--setup-script', 'pip install numpy'], { url });
  assert.equal(mCreate.code, 0, mCreate.stderr);
  assert.match(mCreate.stdout, /raytrace master publish py-ml/);

  const mUpdate = await runCli(t, ['master', 'update', 'py-ml', '--description', 'Updated', '--clear-default-env-profile'], { url });
  assert.equal(mUpdate.code, 0, mUpdate.stderr);
  assert.deepEqual(calls.at(-1).body, { description: 'Updated', default_env_profile: null });

  const mRollback = await runCli(t, ['master', 'rollback', 'py-ml', '1'], { url });
  assert.equal(mRollback.code, 0, mRollback.stderr);
  assert.match(mRollback.stdout, /Activated v1/);

  // 4. env-profile update
  const epUpdate = await runCli(t, ['env-profile', 'update', 'prod', '--set', 'FOO=bar', '--unset', 'OLD', '--admin-only'], { url });
  assert.equal(epUpdate.code, 0, epUpdate.stderr);
  assert.deepEqual(calls.at(-1).body, { set: { FOO: 'bar' }, unset: ['OLD'], member_usable: false });

  // 5. sandbox repos handles object entries and :read attachments
  const repoAdd = await runCli(t, ['sandbox', 'repos', CHILD_ID, '--add', 'acme/docs:read'], { url });
  assert.equal(repoAdd.code, 0, repoAdd.stderr);
  assert.match(repoAdd.stdout, /acme\/core\s+\(read-only\)/);
  assert.match(repoAdd.stdout, /acme\/docs\s+\(read-only\)/);

  const repoRm = await runCli(t, ['sandbox', 'repos', CHILD_ID, '--remove', 'acme/core'], { url });
  assert.equal(repoRm.code, 0, repoRm.stderr);
  assert.deepEqual(repos, [{ repo: 'acme/docs', mode: 'read' }]);
});

test('MCP v1.0.0: create_sandbox supports size, blank master, parent+inherit, and lineage in list/status', async (t) => {
  const calls = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = req.headers['content-type']?.includes('application/json') && raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method, path: req.url, body });
      const route = `${req.method} ${req.url}`;
      let status = 404;
      let out = { error: `unexpected ${route}` };
      if (route === 'POST /v1/sandboxes') {
        status = 201;
        out = { id: PARENT_ID, name: body.name, size: body.size, master_name: body.master, master_version: 2, status: 'running', transcripts: true };
      } else if (route === `POST /v1/sandboxes/${PARENT_ID}/branch`) {
        status = 201;
        out = { id: CHILD_ID, name: body.name || 'child', size: body.size || 'medium', status: 'running', parent_sandbox_id: PARENT_ID, parent_sandbox_name: 'py-ml-sandbox', parent_turn_id: 'turn-7' };
      } else if (route === 'GET /v1/sandboxes') {
        status = 200;
        out = [{
          id: CHILD_ID, name: 'child', status: 'running', created: Date.now() / 1000,
          parent_sandbox_id: PARENT_ID, parent_sandbox_name: 'py-ml-sandbox',
          master_name: 'py-ml', master_version: 2, env_profile_name: 'prod',
        }];
      } else if (route === 'GET /v1/beta/status') {
        status = 200;
        out = { entitled: false };
      }
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const home = mkdtempSync(join(tmpdir(), 'raytrace-mcp-v1-'));
  const nonGitDir = mkdtempSync(join(tmpdir(), 'raytrace-nongit-'));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(nonGitDir, { recursive: true, force: true }); });

  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_sandbox', arguments: { master: 'py-ml', empty: true, size: 'medium', connect: false } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_sandbox', arguments: { parent: PARENT_ID, name: 'child', size: 'medium', inherit: 'workspace,env,secrets', inherit_git: 'read', connect: false } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_sandboxes', arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'sandbox_status', arguments: { id: CHILD_ID } } },
  ];
  const child = spawn(process.execPath, [BIN, 'mcp'], {
    cwd: nonGitDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_API_KEY: 'test-key', RAYTRACE_API_URL: url, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdin.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const replies = Object.fromEntries(stdout.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m.result]));

  // Blank master succeeded outside a Git repo with size='medium'
  assert.ok(!replies[2].isError, replies[2].content[0].text);
  const createCall = calls.find((c) => c.method === 'POST' && c.path === '/v1/sandboxes');
  assert.deepEqual(createCall.body, { name: 'py-ml-sandbox', size: 'medium', master: 'py-ml' });

  // create_sandbox with parent + inherit sent exact scopes
  assert.ok(!replies[3].isError, replies[3].content[0].text);
  const branchCall = calls.find((c) => c.path === `/v1/sandboxes/${PARENT_ID}/branch`);
  assert.deepEqual(branchCall.body, {
    name: 'child', size: 'medium',
    inherit_workspace: true, inherit_env: true, inherit_git: 'read',
    inherit_env_profile: true, inherit_auth: false,
  });

  // list_sandboxes and sandbox_status surface parent, master, and env_profile
  for (const id of [4, 5]) {
    const outText = replies[id].content[0].text;
    assert.match(outText, /from py-ml-sandbox/);
    assert.match(outText, /master py-ml v2/);
    assert.match(outText, /env prod/);
  }
});
