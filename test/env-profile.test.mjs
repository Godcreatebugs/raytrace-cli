import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseEnvFile,
  parseVarPairs,
  listEnvProfiles,
  createEnvProfile,
  updateEnvProfile,
  deleteEnvProfile,
} from '../src/env-profile.mjs';

const VALID_ID = 'envp-0123456789abcdef0123456789abcdef';
const VALID_ID_2 = 'envp-fedcba9876543210fedcba9876543210';

function setup(t, handler) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-envp-test-'));
  const envChanges = {
    RAYTRACE_HOME: home,
    RAYTRACE_API_KEY: 'test-key',
    RAYTRACE_API_URL: 'https://api.test',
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

  return { home, calls, logs, output: () => logs.join('\n') };
}

test('parseEnvFile handles empty input, comments, export prefix, quotes, and CRLF', () => {
  assert.deepEqual(parseEnvFile(''), {});
  assert.deepEqual(parseEnvFile(null), {});
  assert.deepEqual(parseEnvFile('\n  # comment only\n\r\n'), {});

  const parsed = parseEnvFile([
    '# database config',
    '  ',
    'export API_KEY="secret-value"',
    "SINGLE='hello world'",
    'URL=https://example.com?a=1&b=2',
    'EMPTY=',
    'MISMATCHED="unclosed',
    'API_KEY=overridden',
  ].join('\r\n'));

  assert.deepEqual(parsed, {
    API_KEY: 'overridden',
    SINGLE: 'hello world',
    URL: 'https://example.com?a=1&b=2',
    EMPTY: '',
    MISMATCHED: '"unclosed',
  });
});

test('parseEnvFile throws on malformed lines without KEY=VALUE', () => {
  assert.throws(() => parseEnvFile('MISSING_EQUALS'), /Invalid env line/);
  assert.throws(() => parseEnvFile('=no_key'), /Invalid env line/);
  assert.throws(() => parseEnvFile('export =no_key'), /Invalid env line/);
});

test('parseVarPairs parses pairs, preserves equals in values, and rejects malformed pairs', () => {
  assert.deepEqual(parseVarPairs(), {});
  assert.deepEqual(parseVarPairs([]), {});
  assert.deepEqual(parseVarPairs([' FOO =bar', 'TOKEN=abc==', 'EMPTY=']), {
    FOO: 'bar',
    TOKEN: 'abc==',
    EMPTY: '',
  });

  assert.throws(() => parseVarPairs(['BAD']), /Invalid --var "BAD"/);
  assert.throws(() => parseVarPairs(['=nokey']), /Invalid --var "=nokey"/);
});

test('listEnvProfiles handles empty and populated responses', async (t) => {
  const emptyCtx = setup(t, () => ({ profiles: [] }));
  await listEnvProfiles();
  assert.match(emptyCtx.output(), /No env profiles yet/);

  const ctx = setup(t, () => ({
    profiles: [
      { id: VALID_ID, name: 'prod', member_usable: false, key_count: 1, keys: ['API_KEY'] },
      { id: VALID_ID_2, name: 'dev', member_usable: true, key_count: 0, keys: [] },
    ],
  }));
  await listEnvProfiles();
  const out = ctx.output();
  assert.match(out, /prod\s+admins-only\s+1 var\s+\[API_KEY\]/);
  assert.match(out, /dev\s+members\s+0 vars\s+\[\(empty\)\]/);
});

test('createEnvProfile validates name and merges --from-file with --var overrides', async (t) => {
  const ctx = setup(t, ({ body }) => ({
    id: VALID_ID,
    name: body.name,
    key_count: Object.keys(body.variables).length,
  }));

  await assert.rejects(createEnvProfile('', {}), /Usage: raytrace env-profile create/);

  const envPath = join(ctx.home, '.env');
  writeFileSync(envPath, 'A=1\nB=2\n');

  await createEnvProfile('staging', {
    'from-file': envPath,
    var: ['B=override', 'C=3'],
    description: 'Staging secrets',
    'admin-only': true,
  });

  assert.deepEqual(ctx.calls[0], {
    method: 'POST',
    path: '/v1/env-profiles',
    body: {
      name: 'staging',
      description: 'Staging secrets',
      member_usable: false,
      variables: { A: '1', B: 'override', C: '3' },
    },
  });
  assert.match(ctx.output(), /Created env profile staging \(envp-0123456789abcdef0123456789abcdef\) with 3 variables\./);
});

test('updateEnvProfile validates flags and resolves by ID or name', async (t) => {
  const ctx = setup(t, ({ method, path, body }) => {
    if (method === 'GET' && path === '/v1/env-profiles') {
      return { profiles: [{ id: VALID_ID, name: 'Staging' }] };
    }
    return {
      id: VALID_ID,
      name: 'Staging',
      key_count: 1,
      member_usable: body.member_usable ?? true,
    };
  });

  await assert.rejects(updateEnvProfile('', {}), (err) => err.exitCode === 2);
  await assert.rejects(
    updateEnvProfile(VALID_ID, { 'admin-only': true, 'member-usable': true }),
    (err) => err.exitCode === 2 && /Pick one/.test(err.message),
  );
  await assert.rejects(
    updateEnvProfile(VALID_ID, {}),
    (err) => err.exitCode === 2 && /Nothing to update/.test(err.message),
  );

  await updateEnvProfile('staging', {
    set: ['NEW_KEY=val'],
    unset: [' OLD_KEY ', ''],
    description: 'Updated',
    'member-usable': true,
  });

  assert.deepEqual(ctx.calls.map((c) => c.path), ['/v1/env-profiles', `/v1/env-profiles/${VALID_ID}`]);
  assert.deepEqual(ctx.calls[1].body, {
    set: { NEW_KEY: 'val' },
    unset: ['OLD_KEY'],
    description: 'Updated',
    member_usable: true,
  });
  assert.match(ctx.output(), /Updated env profile Staging.*1 var · members\./);
});

test('updateEnvProfile throws when named profile is missing', async (t) => {
  setup(t, () => ({ profiles: [] }));
  await assert.rejects(
    updateEnvProfile('nonexistent', { description: 'x' }),
    /Env profile "nonexistent" was not found/,
  );
});

test('deleteEnvProfile enforces --yes when non-interactive and reports detached sandboxes', async (t) => {
  let detached = 1;
  const ctx = setup(t, ({ method }) => {
    if (method === 'DELETE') return { detached_sandboxes: detached };
    return { profiles: [{ id: VALID_ID, name: 'prod' }] };
  });

  await assert.rejects(deleteEnvProfile('', {}), /Usage: raytrace env-profile delete/);

  await assert.rejects(
    deleteEnvProfile(VALID_ID, {}),
    /Pass --yes to delete an env profile without a prompt\./,
  );
  assert.equal(ctx.calls.length, 0);

  await deleteEnvProfile(VALID_ID, { yes: true });
  assert.match(ctx.output(), /Deleted env profile envp-0123456789abcdef0123456789abcdef \(detached from 1 sandbox\)\./);

  detached = 2;
  await deleteEnvProfile(VALID_ID, { yes: true });
  assert.match(ctx.output(), /\(detached from 2 sandboxes\)\./);
});
