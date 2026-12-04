import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEnvProfile,
  deleteEnvProfile,
  listEnvProfiles,
  parseEnvFile,
  parseVarPairs,
  updateEnvProfile,
} from '../src/env-profile.mjs';

const VALID_ID = 'envp-0123456789abcdef0123456789abcdef';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-envp-test-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function captureLogs(t) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  t.after(() => {
    console.log = orig;
  });
  return lines;
}

function mockApi(t, handler) {
  const requests = [];
  const prevFetch = globalThis.fetch;
  const prevUrl = process.env.RAYTRACE_API_URL;
  const prevKey = process.env.RAYTRACE_API_KEY;

  process.env.RAYTRACE_API_URL = 'https://api.example.test';
  process.env.RAYTRACE_API_KEY = 'test-api-key';
  globalThis.fetch = async (url, init = {}) => {
    const reqUrl = new URL(String(url));
    const method = init.method || 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, pathname: reqUrl.pathname, body, headers: init.headers });
    const res = await handler({ method, pathname: reqUrl.pathname, body });
    const status = res?.status ?? 200;
    return new Response(JSON.stringify(res?.data ?? {}), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };

  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.RAYTRACE_API_URL;
    else process.env.RAYTRACE_API_URL = prevUrl;
    if (prevKey === undefined) delete process.env.RAYTRACE_API_KEY;
    else process.env.RAYTRACE_API_KEY = prevKey;
  });

  return requests;
}

// --- parseEnvFile ---

test('parseEnvFile returns an empty object for empty or nullish input', () => {
  assert.deepEqual(parseEnvFile(''), {});
  assert.deepEqual(parseEnvFile('   \n# comment only\r\n  '), {});
  assert.deepEqual(parseEnvFile(null), {});
  assert.deepEqual(parseEnvFile(undefined), {});
});

test('parseEnvFile strips export prefix, matching quotes, and preserves inner equals signs', () => {
  const input = [
    '# Database settings',
    'export DB_URL="postgres://user:pass@host:5432/db?sslmode=require"',
    "SINGLE_QUOTED='hello world'",
    'UNQUOTED=plain=value',
    'EMPTY_VAL=',
  ].join('\r\n');

  assert.deepEqual(parseEnvFile(input), {
    DB_URL: 'postgres://user:pass@host:5432/db?sslmode=require',
    SINGLE_QUOTED: 'hello world',
    UNQUOTED: 'plain=value',
    EMPTY_VAL: '',
  });
});

test('parseEnvFile throws on lines missing an equals sign or having an empty key', () => {
  assert.throws(() => parseEnvFile('MISSING_EQUALS'), /Invalid env line/);
  assert.throws(() => parseEnvFile('=missing-key'), /Invalid env line/);
});

// --- parseVarPairs ---

test('parseVarPairs parses KEY=VALUE pairs including values with additional equals signs', () => {
  assert.deepEqual(parseVarPairs(), {});
  assert.deepEqual(parseVarPairs([' API_KEY =abc=123==', 'MODE=prod']), {
    API_KEY: 'abc=123==',
    MODE: 'prod',
  });
});

test('parseVarPairs throws on malformed pairs without a valid key', () => {
  assert.throws(() => parseVarPairs(['NO_EQUALS']), /Invalid --var/);
  assert.throws(() => parseVarPairs(['=empty']), /Invalid --var/);
});

// --- listEnvProfiles ---

test('listEnvProfiles prints creation hint when no profiles exist', async (t) => {
  const logs = captureLogs(t);
  const requests = mockApi(t, () => ({ data: { profiles: [] } }));

  await listEnvProfiles();

  assert.equal(requests.length, 1);
  assert.deepEqual({ method: requests[0].method, pathname: requests[0].pathname }, {
    method: 'GET',
    pathname: '/v1/env-profiles',
  });
  assert.match(logs[0], /No env profiles yet/);
});

test('listEnvProfiles formats member/admin access, pluralization, and key lists', async (t) => {
  const logs = captureLogs(t);
  mockApi(t, () => ({
    data: {
      profiles: [
        { id: VALID_ID, name: 'prod', member_usable: false, key_count: 1, keys: ['STRIPE_KEY'] },
        { id: 'envp-abcdefabcdefabcdefabcdefabcdefab', name: 'empty', member_usable: true, key_count: 0, keys: [] },
      ],
    },
  }));

  await listEnvProfiles();

  assert.equal(logs.length, 2);
  assert.match(logs[0], /admins-only\s+1 var\s+\[STRIPE_KEY\]/);
  assert.match(logs[1], /members\s+0 vars\s+\[\(empty\)\]/);
});

// --- createEnvProfile ---

test('createEnvProfile throws usage error when name is omitted', async () => {
  await assert.rejects(() => createEnvProfile(''), /Usage: raytrace env-profile create/);
});

test('createEnvProfile merges --from-file and --var flags and posts to cloud API', async (t) => {
  const dir = makeTempDir(t);
  const envPath = join(dir, '.env');
  writeFileSync(envPath, 'A=from-file\nB=keep-me\n');

  const logs = captureLogs(t);
  const requests = mockApi(t, ({ body }) => ({
    data: { id: VALID_ID, name: body.name, key_count: Object.keys(body.variables).length },
  }));

  await createEnvProfile('staging', {
    'from-file': envPath,
    var: ['A=override', 'C=added'],
    description: 'Staging secrets',
    'admin-only': true,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].pathname, '/v1/env-profiles');
  assert.deepEqual(requests[0].body, {
    name: 'staging',
    description: 'Staging secrets',
    member_usable: false,
    variables: { A: 'override', B: 'keep-me', C: 'added' },
  });
  assert.match(logs[0], /Created env profile staging .* with 3 variables\./);
});

// --- updateEnvProfile ---

test('updateEnvProfile validates missing ref, conflicting access flags, and empty updates', async () => {
  await assert.rejects(() => updateEnvProfile(''), (err) => err.exitCode === 2);
  await assert.rejects(
    () => updateEnvProfile(VALID_ID, { 'admin-only': true, 'member-usable': true }),
    (err) => err.exitCode === 2 && /Pick one/.test(err.message),
  );
  await assert.rejects(
    () => updateEnvProfile(VALID_ID, {}),
    (err) => err.exitCode === 2 && /Nothing to update/.test(err.message),
  );
});

test('updateEnvProfile updates directly by profile ID without listing profiles first', async (t) => {
  const dir = makeTempDir(t);
  const envPath = join(dir, 'patch.env');
  writeFileSync(envPath, 'FROM_FILE=1\n');

  const logs = captureLogs(t);
  const requests = mockApi(t, () => ({
    data: { id: VALID_ID, name: 'prod', key_count: 2, member_usable: true },
  }));

  await updateEnvProfile(VALID_ID, {
    'from-file': envPath,
    set: ['INLINE=2'],
    unset: [' OLD_KEY ', ''],
    description: 'Updated desc',
    'member-usable': true,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].pathname, `/v1/env-profiles/${VALID_ID}`);
  assert.deepEqual(requests[0].body, {
    set: { FROM_FILE: '1', INLINE: '2' },
    unset: ['OLD_KEY'],
    description: 'Updated desc',
    member_usable: true,
  });
  assert.match(logs[0], /Updated env profile prod .* 2 vars · members\./);
});

test('updateEnvProfile resolves profile name case-insensitively and throws when unknown', async (t) => {
  const requests = mockApi(t, ({ method }) => {
    if (method === 'GET') {
      return { data: { profiles: [{ id: VALID_ID, name: 'Production' }] } };
    }
    return { data: { id: VALID_ID, name: 'Production', key_count: 1, member_usable: false } };
  });

  await updateEnvProfile('production', { 'admin-only': true });
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.pathname}`),
    ['GET /v1/env-profiles', `PUT /v1/env-profiles/${VALID_ID}`],
  );

  await assert.rejects(
    () => updateEnvProfile('nonexistent', { description: 'x' }),
    /Env profile "nonexistent" was not found/,
  );
});

// --- deleteEnvProfile ---

test('deleteEnvProfile validates ref and requires --yes in non-interactive mode', async (t) => {
  await assert.rejects(() => deleteEnvProfile(''), /Usage: raytrace env-profile delete/);

  mockApi(t, () => ({ data: {} }));
  await assert.rejects(
    () => deleteEnvProfile(VALID_ID, {}),
    /Pass --yes to delete an env profile without a prompt/,
  );
});

test('deleteEnvProfile deletes by ID with --yes and reports detached sandboxes', async (t) => {
  const logs = captureLogs(t);
  const requests = mockApi(t, () => ({ data: { detached_sandboxes: 2 } }));

  await deleteEnvProfile(VALID_ID, { yes: true });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'DELETE');
  assert.equal(requests[0].pathname, `/v1/env-profiles/${VALID_ID}`);
  assert.match(logs[0], /detached from 2 sandboxes/);
});