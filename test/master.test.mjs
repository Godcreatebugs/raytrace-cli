import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listMasters,
  inspectMaster,
  createMaster,
  publishMaster,
  updateMaster,
  rollbackMaster,
  deleteMaster,
} from '../src/master.mjs';

const VALID_ID = 'mst-0123456789abcdef0123456789abcdef';
const VALID_ID_2 = 'mst-fedcba9876543210fedcba9876543210';

function setup(t, handler) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-master-test-'));
  const envChanges = {
    RAYTRACE_HOME: home,
    RAYTRACE_API_KEY: 'test-key',
    RAYTRACE_API_URL: 'https://api.test',
    RAYTRACE_PUBLISH_POLL_MS: '50',
  };
  const prevEnv = Object.fromEntries(Object.keys(envChanges).map((k) => [k, process.env[k]]));
  Object.assign(process.env, envChanges);

  const calls = [];
  const logs = [];
  t.mock.method(console, 'log', (...args) => {
    logs.push(args.join(' '));
  });
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method || 'GET', path: parsed.pathname, body });
    const res = await handler({ method: init.method || 'GET', path: parsed.pathname, body, calls });
    return res instanceof Response ? res : Response.json(res);
  });

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });

  return { calls, logs, output: () => logs.join('\n') };
}

test('listMasters prints empty-state message when no masters exist', async (t) => {
  const ctx = setup(t, () => ({ masters: [] }));
  await listMasters();
  assert.match(ctx.output(), /No master sandboxes yet/);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].path, '/v1/masters');
});

test('listMasters formats drafts, active versions, sizes, dependencies, flags, and storage', async (t) => {
  const ctx = setup(t, () => ({
    masters: [
      {
        id: VALID_ID,
        name: 'python-ml',
        active_version: 2,
        rebuild_recommended: true,
        setup_sandbox_id: 'sbx-setup-1',
        snapshots: [{ status: 'ready' }, { status: 'ready' }],
        latest_snapshot: {
          status: 'ready',
          size_bytes: 1.5 * 1024 * 1024 * 1024,
          dependencies: { pypi: ['torch', 'numpy'], npm: ['vite'], binaries: ['rg'] },
        },
      },
      {
        id: VALID_ID_2,
        name: 'empty-draft',
        active_version: null,
        latest_snapshot: {
          status: 'draft',
          size_bytes: 5.25 * 1024 * 1024,
          dependencies: {},
        },
      },
    ],
    storage_used_bytes: 25 * 1024 * 1024,
    storage_bytes: 2 * 1024 * 1024 * 1024,
  }));

  await listMasters();
  const out = ctx.output();
  assert.match(out, /python-ml\s+v2\s+ready\s+1\.5 GiB\s+\[2 PyPI · 1 npm · 1 CLI\]\s+\(WARNING: rebuild recommended \(ABI drift\) · 2 versions\)/);
  assert.match(out, /setup sandbox: sbx-setup-1/);
  assert.match(out, /empty-draft\s+draft\s+draft\s+5\.3 MiB/);
  assert.match(out, /Org snapshot storage: 25 MiB \/ 2\.0 GiB/);
});

test('inspectMaster rejects missing ref with usage exitCode 2', async (t) => {
  setup(t, () => ({}));
  await assert.rejects(
    inspectMaster(''),
    (err) => err.exitCode === 2 && /Usage: raytrace master inspect/.test(err.message),
  );
});

test('inspectMaster resolves by ID directly without listing masters', async (t) => {
  const ctx = setup(t, ({ path }) => {
    if (path === `/v1/masters/${VALID_ID}`) {
      return {
        id: VALID_ID,
        name: 'base-env',
        active_version: null,
        snapshots: [],
      };
    }
    throw new Error(`Unexpected path: ${path}`);
  });

  await inspectMaster(VALID_ID);
  assert.deepEqual(ctx.calls.map((c) => c.path), [`/v1/masters/${VALID_ID}`]);
  const out = ctx.output();
  assert.match(out, /Master: base-env/);
  assert.match(out, /Active version: draft \(no published version\)/);
  assert.match(out, /\(none yet — publish with: raytrace master publish base-env\)/);
});

test('inspectMaster resolves by name case-insensitively and renders snapshots and dependencies', async (t) => {
  const manyPypi = Array.from({ length: 22 }, (_, i) => ({ name: `pkg${i}`, version: i === 0 ? '1.0' : '' }));
  const ctx = setup(t, ({ path }) => {
    if (path === '/v1/masters') {
      return { masters: [{ id: VALID_ID, name: 'Node-Env' }] };
    }
    return {
      id: VALID_ID,
      name: 'Node-Env',
      active_version: 2,
      description: 'Web toolchain',
      default_env_profile_name: 'prod-env',
      rebuild_recommended: true,
      setup_sandbox_id: 'sbx-123',
      setup_script: 'npm i -g pnpm\npip install ruff',
      snapshots: [
        { version: 1, status: 'ready', size_bytes: null, created: 1700000000, dependencies: { npm: ['pnpm'] } },
        {
          version: 2,
          status: 'ready',
          size_bytes: 12 * 1024 * 1024,
          created: '2026-01-02T03:04:05Z',
          dependencies: { pypi: manyPypi, binaries: ['ruff'] },
        },
      ],
    };
  });

  await inspectMaster('node-env');
  assert.deepEqual(ctx.calls.map((c) => c.path), ['/v1/masters', `/v1/masters/${VALID_ID}`]);
  const out = ctx.output();
  assert.match(out, /Description: Web toolchain/);
  assert.match(out, /Default env profile: prod-env/);
  assert.match(out, /Warning: rebuild recommended/);
  assert.match(out, /Setup sandbox: sbx-123/);
  assert.match(out, /Setup script:\n  npm i -g pnpm\n  pip install ruff/);
  assert.match(out, /v2\s+ready\s+12 MiB\s+2026-01-02 03:04:05\s+\[22 PyPI · 1 CLI\] \*active\*/);
  assert.match(out, /PyPI packages \(22\): pkg0@1\.0, pkg1, .*\.\.\. \(\+2 more\)/);
  assert.match(out, /CLI binaries \(1\): ruff/);
});

test('inspectMaster throws when named master is not found', async (t) => {
  setup(t, () => ({ masters: [{ id: VALID_ID, name: 'other' }] }));
  await assert.rejects(
    inspectMaster('missing-master'),
    /Master sandbox "missing-master" was not found/,
  );
});

test('createMaster validates name and sends POST payload', async (t) => {
  const ctx = setup(t, ({ body }) => ({
    id: VALID_ID,
    name: body.name,
    setup_sandbox_id: 'sbx-new',
  }));

  await assert.rejects(
    createMaster('', {}),
    (err) => err.exitCode === 2 && /Usage: raytrace master create/.test(err.message),
  );

  await createMaster('ml-base', {
    description: 'ML deps',
    size: 'large',
    'default-env-profile': 'gpu',
    'setup-script': 'pip install torch',
  });

  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(ctx.calls[0], {
    method: 'POST',
    path: '/v1/masters',
    body: {
      name: 'ml-base',
      description: 'ML deps',
      size: 'large',
      default_env_profile: 'gpu',
      setup_script: 'pip install torch',
    },
  });
  const out = ctx.output();
  assert.match(out, /Master sandbox "ml-base" \(mst-0123456789abcdef0123456789abcdef\) created\./);
  assert.match(out, /raytrace connect sbx-new/);
  assert.match(out, /raytrace master publish ml-base/);
});

test('publishMaster supports --no-wait and polls until ready or failed', async (t) => {
  let pollCount = 0;
  const ctx = setup(t, ({ method, path }) => {
    if (method === 'POST' && path === `/v1/masters/${VALID_ID}/publish`) {
      return { version: 3, status: 'queued' };
    }
    if (method === 'GET' && path === `/v1/masters/${VALID_ID}/versions/3`) {
      pollCount += 1;
      if (pollCount === 1) return { version: 3, status: 'publishing' };
      return { version: 3, status: 'ready', size_bytes: 40 * 1024 * 1024, dependencies: { npm: ['ts'] } };
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });

  await assert.rejects(publishMaster(''), (err) => err.exitCode === 2);

  await publishMaster(VALID_ID, { 'no-wait': true });
  assert.match(ctx.output(), /Publish job queued: mst-0123456789abcdef0123456789abcdef v3 \(status: queued\)\./);

  await publishMaster(VALID_ID);
  assert.equal(pollCount, 2);
  assert.match(ctx.output(), /Published master "mst-0123456789abcdef0123456789abcdef" v3 \(40 MiB\)  \[1 npm\]\./);
});

test('publishMaster throws when publish job fails', async (t) => {
  setup(t, ({ method, path }) => {
    if (method === 'POST') return { version: 1, status: 'queued' };
    if (method === 'GET' && path.endsWith('/versions/1')) return { version: 1, status: 'failed', error: 'disk full' };
    return {};
  });

  await assert.rejects(publishMaster(VALID_ID), /Master publish failed: disk full/);
});

test('updateMaster validates flags and sends PUT body', async (t) => {
  const ctx = setup(t, ({ body }) => ({ id: VALID_ID, name: 'base', ...body }));

  await assert.rejects(updateMaster(''), (err) => err.exitCode === 2);
  await assert.rejects(
    updateMaster(VALID_ID, { 'default-env-profile': 'a', 'clear-default-env-profile': true }),
    (err) => err.exitCode === 2 && /Pick one/.test(err.message),
  );
  await assert.rejects(
    updateMaster(VALID_ID, {}),
    (err) => err.exitCode === 2 && /Nothing to update/.test(err.message),
  );

  await updateMaster(VALID_ID, { description: 'Updated', 'clear-default-env-profile': true, 'setup-script': '' });
  assert.deepEqual(ctx.calls[0], {
    method: 'PUT',
    path: `/v1/masters/${VALID_ID}`,
    body: {
      description: 'Updated',
      default_env_profile: null,
      setup_script: '',
    },
  });
  assert.match(ctx.output(), /Updated master sandbox "base"/);
});

test('rollbackMaster validates version numbers and sends active_version', async (t) => {
  const ctx = setup(t, ({ body }) => ({ id: VALID_ID, name: 'base', active_version: body.active_version }));

  for (const bad of ['', '0', '-2', 'abc', '1.5']) {
    await assert.rejects(
      rollbackMaster(VALID_ID, bad),
      (err) => err.exitCode === 2 && /Usage: raytrace master rollback/.test(err.message),
    );
  }
  await assert.rejects(rollbackMaster('', '1'), (err) => err.exitCode === 2);

  await rollbackMaster(VALID_ID, 'v2');
  assert.deepEqual(ctx.calls[0], {
    method: 'PUT',
    path: `/v1/masters/${VALID_ID}`,
    body: { active_version: 2 },
  });
  assert.match(ctx.output(), /Activated v2 for master sandbox "base"/);
});

test('deleteMaster requires --yes when non-interactive and deletes when confirmed', async (t) => {
  const ctx = setup(t, () => ({}));

  await assert.rejects(deleteMaster(''), (err) => err.exitCode === 2);

  await assert.rejects(
    deleteMaster(VALID_ID, {}),
    /Pass --yes to delete a master sandbox without a prompt\./,
  );
  assert.equal(ctx.calls.length, 0);

  await deleteMaster(VALID_ID, { yes: true });
  assert.deepEqual(ctx.calls[0], {
    method: 'DELETE',
    path: `/v1/masters/${VALID_ID}`,
    body: undefined,
  });
  assert.match(ctx.output(), /Deleted master sandbox/);
});
