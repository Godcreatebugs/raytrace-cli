import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function setupEnv(t) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-commands-test-'));
  const prevHome = process.env.RAYTRACE_HOME;
  process.env.RAYTRACE_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('keyCommand local saves URL, model, and optional API key without touching RAYTACE_PROVIDER', async (t) => {
  setupEnv(t);
  const { readConfig, writeConfig } = await import('../src/config.mjs');
  const { keyCommand } = await import('../src/commands.mjs');

  // Use a high unused port so healthy() never probes a running proxy on 8797.
  writeConfig({ RAYTACE_PORT: '59999' });

  await keyCommand('local', { url: 'http://127.0.0.1:11434/v1/', model: 'qwen2.5:7b', 'api-key': 'local-token' });
  const saved = readConfig();
  assert.equal(saved.RAYTACE_LOCAL_URL, 'http://127.0.0.1:11434/v1');
  assert.equal(saved.RAYTACE_LOCAL_MODEL, 'qwen2.5:7b');
  assert.equal(saved.RAYTACE_LOCAL_API_KEY, 'local-token');
  assert.equal(saved.RAYTACE_PROVIDER, undefined);

  const lines = [];
  const origLog = console.log;
  console.log = (line = '') => lines.push(line);
  try {
    await keyCommand();
  } finally {
    console.log = origLog;
  }
  assert.ok(lines.some((line) => line.includes('local') && line.includes('qwen2.5:7b @ http://127.0.0.1:11434/v1')));

  await keyCommand('local', { remove: true });
  const afterRemove = readConfig();
  assert.equal(afterRemove.RAYTACE_LOCAL_URL, undefined);
  assert.equal(afterRemove.RAYTACE_LOCAL_MODEL, undefined);
  assert.equal(afterRemove.RAYTACE_LOCAL_API_KEY, undefined);
});

test('keyCommand local validates URL and model', async (t) => {
  setupEnv(t);
  const { writeConfig } = await import('../src/config.mjs');
  const { keyCommand } = await import('../src/commands.mjs');
  writeConfig({ RAYTACE_PORT: '59999' });

  await assert.rejects(() => keyCommand('local', { model: 'qwen2.5:7b' }), /URL is required/);
  await assert.rejects(() => keyCommand('local', { url: 'ftp://127.0.0.1/v1', model: 'qwen2.5:7b' }), /http:\/\/ or https:\/\//);
  await assert.rejects(() => keyCommand('local', { url: 'http://127.0.0.1:11434/v1' }), /model name is required/);
});

test('hook loads claude-code hook via file:// URL and configures RAYTACE_PORT', async (t) => {
  setupEnv(t);
  const prevPort = process.env.RAYTACE_PORT;
  t.after(() => {
    if (prevPort === undefined) delete process.env.RAYTACE_PORT;
    else process.env.RAYTACE_PORT = prevPort;
  });
  const { writeConfig } = await import('../src/config.mjs');
  const { hook } = await import('../src/commands.mjs');
  const { paths } = await import('../src/paths.mjs');
  writeConfig({ RAYTACE_PORT: '59998' });

  const loaded = [];
  await hook('other', { load: async (spec) => loaded.push(spec) });
  assert.deepEqual(loaded, []);

  await hook('claude-code', { load: async (spec) => loaded.push(spec) });
  assert.deepEqual(loaded, [pathToFileURL(paths.hook).href]);
  assert.ok(loaded[0].startsWith('file://'));
  assert.equal(process.env.RAYTACE_PORT, '59998');

  const special = [];
  await hook('claude-code', {
    hookPath: join(tmpdir(), 'dir with spaces #1', 'claude-code-hook.mjs'),
    load: async (spec) => special.push(spec),
  });
  assert.match(special[0], /^file:\/\/.*dir%20with%20spaces%20%231\/claude-code-hook\.mjs$/);
});

test('CLI raytrace hook claude-code exits 0 silently when proxy is stopped', (t) => {
  const home = setupEnv(t);
  const bin = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [bin, 'hook', 'claude-code'], {
    input: JSON.stringify({ session_id: 's1', transcript_path: '/tmp/t.jsonl', hook_event_name: 'Stop' }),
    encoding: 'utf8',
    env: { ...process.env, RAYTRACE_HOME: home, RAYTACE_PORT: '59997' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, '');
});
