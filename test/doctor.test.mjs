import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRunningPid, runningPid } from '../src/proxy-process.mjs';
import { paths } from '../src/paths.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';
import { doctor } from '../src/commands.mjs';
import { sandboxReach } from '../src/lima.mjs';

const tempDir = mkdtempSync(join(tmpdir(), 'raytrace-doctor-test-'));
const oldHome = process.env.RAYTRACE_HOME;
process.env.RAYTRACE_HOME = tempDir;

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
  if (oldHome) process.env.RAYTRACE_HOME = oldHome;
  else delete process.env.RAYTRACE_HOME;
});

test('a sandbox firewall that lets anything but the bridge through is reported', () => {
  const bridge = '-A DOCKER-USER -d 192.168.5.2/32 -i br-raytace -p tcp -m tcp --dport 8799 -j ACCEPT';
  const reject = '-A DOCKER-USER -d 192.168.0.0/16 -i br-raytace -j REJECT --reject-with icmp-port-unreachable';
  assert.deepEqual(sandboxReach(['-N DOCKER-USER', bridge, reject].join('\n')), []);
  assert.deepEqual(sandboxReach([bridge.replace('8799', '8797'), bridge, reject].join('\n')), ['8797']);
  assert.deepEqual(sandboxReach(bridge), ['every local port']);
});

test('checkRunningPid does not delete stale PID file unlike runningPid', () => {
  const stalePid = 99999999; // non-existent PID
  mkdirSync(dirname(paths.proxyPid), { recursive: true });
  writeFileSync(paths.proxyPid, String(stalePid));

  const checked = checkRunningPid();
  assert.equal(checked, null);
  assert.ok(existsSync(paths.proxyPid), 'PID file should still exist after checkRunningPid');

  const removed = runningPid();
  assert.equal(removed, null);
  assert.ok(!existsSync(paths.proxyPid), 'PID file should be deleted after runningPid');
});

test('sandbox bridge serves GET /raytace/identity', async () => {
  const bridgePort = 18799;
  const bridge = startSandboxBridge({
    dataDir: tempDir,
    port: bridgePort,
    ingest: async () => ({ status: 200, body: { ok: true } })
  });

  try {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/raytace/identity`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.service, 'raytrace-bridge');
    assert.equal(body.version, 1);
  } finally {
    await new Promise((done) => bridge.close(done));
  }
});

test('doctor runs without throwing errors even in an uninitialized environment', async () => {
  // Doctor should log problems and set exitCode without crashing or throwing
  const origExitCode = process.exitCode;
  try {
    await doctor();
    assert.equal(process.exitCode, 1, 'Doctor should report problems in empty environment with exitCode 1');
  } finally {
    process.exitCode = origExitCode;
  }
});

test('doctor supports both human and --json output modes with matching checks and exit behavior', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-doctor-modes-'));
  const claudeDir = join(home, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  const prevHome = process.env.RAYTRACE_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevLog = console.log;
  const prevExitCode = process.exitCode;
  t.after(() => {
    console.log = prevLog;
    process.exitCode = prevExitCode;
    if (prevHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = prevHome;
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    rmSync(home, { recursive: true, force: true });
  });

  // Note: paths in src/paths.mjs reads RAYTRACE_HOME at module load time, so
  // in-process doctor() uses tempDir while subprocess CLI tests use home.
  process.env.CLAUDE_CONFIG_DIR = claudeDir;

  const humanLines = [];
  process.exitCode = 0;
  console.log = (line = '') => humanLines.push(String(line));
  await doctor();
  const humanExit = process.exitCode;
  const humanText = humanLines.join('\n');

  assert.match(humanText, /^✓ node\s+/m);
  assert.match(humanText, /^✗ settings\s+/m);
  assert.match(humanText, /\nLocal sandboxes \(raytrace sandbox create --local\):/);
  assert.match(humanText, /\n\d+ problems? found\.$|\nNo problems found\.$/);

  const jsonLines = [];
  process.exitCode = 0;
  console.log = (line = '') => jsonLines.push(String(line));
  await doctor({ json: true });
  const jsonExit = process.exitCode;
  console.log = prevLog;

  assert.equal(jsonExit, humanExit);
  assert.equal(jsonLines.length, 1);
  const parsed = JSON.parse(jsonLines[0]);
  assert.equal(typeof parsed.problems, 'number');
  assert.ok(Number.isInteger(parsed.problems) && parsed.problems >= 1);
  assert.ok(Array.isArray(parsed.checks) && parsed.checks.length > 0);
  for (const check of parsed.checks) {
    assert.equal(typeof check.label, 'string');
    assert.ok(check.label.length > 0);
    assert.ok([true, false, null].includes(check.ok));
    assert.equal(typeof check.detail, 'string');
  }

  // Every check in JSON corresponds to the ✓ / ✗ / · lines in human output.
  const symbol = (ok) => (ok === false ? '✗' : ok === null ? '·' : '✓');
  for (const check of parsed.checks) {
    assert.ok(humanLines.some((line) => line.startsWith(`${symbol(check.ok)} ${check.label.padEnd(22)} ${check.detail}`)),
      `missing human line for ${JSON.stringify(check)}`);
    if (check.fix) assert.ok(humanText.includes(`fix: ${check.fix}`), `missing fix for ${check.label}`);
  }
  assert.ok(humanText.includes(`${parsed.problems} problem${parsed.problems === 1 ? '' : 's'} found.`));

  // Verify the CLI flags and exit codes for both modes in a fresh home.
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const env = { ...process.env, RAYTRACE_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, RAYTRACE_NO_UPDATE_CHECK: '1' };
  const cliHuman = spawnSync(process.execPath, [cli, 'doctor'], { encoding: 'utf8', env, timeout: 15_000 });
  const cliJson = spawnSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', env, timeout: 15_000 });
  assert.ifError(cliHuman.error);
  assert.ifError(cliJson.error);
  assert.equal(cliJson.status, cliHuman.status);
  assert.equal(cliJson.status, 1);
  assert.equal(cliJson.stderr, '');
  const cliData = JSON.parse(cliJson.stdout);
  assert.ok(cliData.checks.some((c) => c.label === 'node' && c.ok === true));
  assert.ok(cliData.checks.some((c) => c.label === 'settings' && c.ok === false));
  assert.ok(cliData.checks.some((c) => c.label === 'claude code hook' && c.ok === null));
  assert.ok(cliData.problems >= 1);

  // Fixing settings reduces problem count and keeps exit code identical between modes.
  writeFileSync(join(home, 'config.env'), 'RAYTACE_PORT=59999\n', { mode: 0o600 });
  const fixedHuman = spawnSync(process.execPath, [cli, 'doctor'], { encoding: 'utf8', env, timeout: 15_000 });
  const fixedJson = spawnSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', env, timeout: 15_000 });
  assert.ifError(fixedHuman.error);
  assert.ifError(fixedJson.error);
  assert.equal(fixedJson.status, fixedHuman.status);
  const fixedData = JSON.parse(fixedJson.stdout);
  assert.ok(fixedData.checks.some((c) => c.label === 'settings' && c.ok === true));
  assert.equal(fixedData.problems, cliData.problems - 1);
  assert.equal(fixedJson.status, fixedData.problems > 0 ? 1 : 0);
});
