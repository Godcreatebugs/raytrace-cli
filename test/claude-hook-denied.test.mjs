// File policy enforcement in the sandbox hook (#177): a path the project
// denied is refused for every file tool, reads included, and a Bash command
// that names it is not run. An `allow` above the `deny` is an exception.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'worker', 'sandbox', 'claude-hook.mjs');
const dir = mkdtempSync(join(tmpdir(), 'raytrace-hook-denied-'));
const hookPath = join(dir, 'claude-hook.mjs');
copyFileSync(source, hookPath);
writeFileSync(join(dir, 'guardrails.json'), JSON.stringify({
  restricted: [],
  watched: [],
  blocked: [],
  denied: ['secrets', '/home/node/.ssh'],
  deniedOperations: [{ path: 'config/prod.json', operations: ['read'] }],
  allowed: ['/home/node/.ssh/known_hosts'],
  denyOutsideWorkspace: false,
}));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const AMBIENT = ['CI', 'GITHUB_ACTIONS', 'HEADLESS', 'RAYTRACE_HEADLESS', 'RAYTRACE_ALLOW_ALL'];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !AMBIENT.includes(name)));

function before(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], { env });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`hook exited ${code}`));
      try { resolve(out.trim() ? JSON.parse(out).hookSpecificOutput : null); } catch { reject(new Error(`Unexpected hook output: ${out}`)); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

const fileTool = (tool, path, extra = {}) => before({
  hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'call_policy_1',
  tool_input: { file_path: path }, permission_mode: 'bypassPermissions', ...extra,
});

test('refuses a read of a project file the policy denies', async () => {
  const answer = await fileTool('Read', 'secrets/prod.env');
  assert.equal(answer.permissionDecision, 'deny');
  assert.match(answer.permissionDecisionReason, /denied by this project's file policy/);
});

test('refuses a write to a denied path, and a read of the sandbox home deny', async () => {
  assert.equal((await fileTool('Write', 'secrets/prod.env')).permissionDecision, 'deny');
  assert.equal((await fileTool('Read', '/home/node/.ssh/id_rsa')).permissionDecision, 'deny');
});

test('an allow above the deny is an exception for the hook too', async () => {
  assert.equal(await fileTool('Read', '/home/node/.ssh/known_hosts'), null);
  assert.equal(await fileTool('Write', '/home/node/.ssh/known_hosts'), null);
});

test('an operation-scoped deny refuses only that operation', async () => {
  assert.equal((await fileTool('Read', 'config/prod.json')).permissionDecision, 'deny');
  assert.equal(await fileTool('Write', 'config/prod.json'), null);
});

test('an unrelated file is untouched', async () => {
  assert.equal(await fileTool('Write', 'src/app.js'), null);
});

test('refuses a Bash command that names a denied path', async () => {
  const answer = await before({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_2',
    tool_input: { command: 'cat secrets/prod.env' }, permission_mode: 'bypassPermissions',
  });
  assert.equal(answer.permissionDecision, 'deny');
  assert.match(answer.permissionDecisionReason, /denied by this project's file policy/);
});

test('refuses the absolute spelling of a denied path in Bash', async () => {
  const answer = await before({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_3',
    tool_input: { command: 'cat /workspace/secrets/prod.env' }, permission_mode: 'bypassPermissions',
  });
  assert.equal(answer.permissionDecision, 'deny');
});

test('does not refuse a command that merely contains the word', async () => {
  const answer = await before({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_policy_4',
    tool_input: { command: 'npm test' }, permission_mode: 'bypassPermissions',
  });
  assert.notEqual(answer.permissionDecision, 'deny');
});

test('denyOutsideWorkspace refuses a file tool outside the project', async () => {
  writeFileSync(join(dir, 'guardrails.json'), JSON.stringify({
    restricted: [], watched: [], blocked: [], denied: [], deniedOperations: [], allowed: [],
    denyOutsideWorkspace: true,
  }));
  const answer = await fileTool('Read', '/etc/passwd');
  assert.equal(answer.permissionDecision, 'deny');
});
