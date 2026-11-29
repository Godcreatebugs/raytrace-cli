import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localSandboxes } from '../proxy/local-sandboxes.mjs';

const PARENT_ID = `rtp-${'a'.repeat(32)}`;

async function makeFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-local-branch-test-'));
  const stateFile = join(dir, 'vm-state.json');
  const regFile = join(dir, 'sandboxes.json');
  const beforeLima = process.env.RAYTRACE_LIMACTL;
  const beforeVm = process.env.RAYTRACE_VM;

  await writeFile(regFile, JSON.stringify({
    [PARENT_ID]: { name: 'parent-box', root: '/tmp/proj', token: 't'.repeat(48), created: '2026-11-29T00:00:00.000Z' },
  }, null, 2));
  await writeFile(stateFile, JSON.stringify({ calls: [], containers: [{ id: PARENT_ID, status: 'running', has_env: true, container_id: 'c'.repeat(64) }] }));

  const fakeLima = join(dir, 'limactl');
  await writeFile(fakeLima, `#!${process.execPath}
const fs = require('node:fs');
const file = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'list') {
  console.log('raytrace Running');
  process.exit(0);
}
const idx = args.indexOf('/opt/raytace/projects.py');
const [action, id] = args.slice(idx + 1);
const stdin = fs.readFileSync(0, 'utf8');
state.calls.push({ action, id, stdin: action === 'branch' ? JSON.parse(stdin || '{}') : (action === 'set-token' ? stdin.length : null) });
if (action === 'branch') {
  const req = JSON.parse(stdin || '{}');
  state.containers.push({ id, status: 'created', has_env: Boolean(req.inherit_env), parent: req.parent, container_id: 'd'.repeat(64) });
  fs.writeFileSync(file, JSON.stringify(state));
  console.log(JSON.stringify({ container_id: 'd'.repeat(64), parent_id: req.parent, child_id: id, has_env: Boolean(req.inherit_env), auth_files: req.auth_mode === 'owner_session' ? ['.claude/.credentials.json'] : [], pause_ms: 12 }));
} else if (action === 'list') {
  fs.writeFileSync(file, JSON.stringify(state));
  console.log(JSON.stringify(state.containers));
} else {
  if (action === 'start') {
    const c = state.containers.find((x) => x.id === id);
    if (c) c.status = 'running';
  }
  fs.writeFileSync(file, JSON.stringify(state));
  console.log('{}');
}
`, { mode: 0o700 });

  process.env.RAYTRACE_LIMACTL = fakeLima;
  process.env.RAYTRACE_VM = 'raytrace';
  t.after(async () => {
    if (beforeLima === undefined) delete process.env.RAYTRACE_LIMACTL;
    else process.env.RAYTRACE_LIMACTL = beforeLima;
    if (beforeVm === undefined) delete process.env.RAYTRACE_VM;
    else process.env.RAYTRACE_VM = beforeVm;
    await rm(dir, { recursive: true, force: true });
  });

  const vmState = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const reg = async () => JSON.parse(await readFile(regFile, 'utf8'));
  return { boxes: localSandboxes({ dataDir: dir }), vmState, reg };
}

test('localSandboxes.branch creates rtp-* child with own token, lineage metadata, and allowlisted auth opt-in', async (t) => {
  const { boxes, vmState, reg } = await makeFixture(t);

  const child = await boxes.branch(PARENT_ID, {
    name: 'child-box',
    inherit_workspace: true,
    inherit_env: true,
    inherit_auth: true,
    parent_turn_id: 'trace-123',
  });

  assert.match(child.id, /^rtp-[a-f0-9]{32}$/);
  assert.notEqual(child.id, PARENT_ID);
  assert.equal(child.name, 'child-box');
  assert.equal(child.parent_sandbox_id, PARENT_ID);
  assert.equal(child.parent_sandbox_name, 'parent-box');
  assert.equal(child.parent_turn_id, 'trace-123');
  assert.equal(child.has_env, true);

  const state = await vmState();
  const branchCall = state.calls.find((c) => c.action === 'branch');
  assert.ok(branchCall);
  assert.equal(branchCall.id, child.id);
  assert.deepEqual(branchCall.stdin, {
    parent: PARENT_ID,
    workspace_mode: 'live',
    inherit_env: true,
    auth_mode: 'owner_session',
    copy_sandbox_token: false,
    start: false,
  });
  // Interactive child gets its own fresh sandbox token, never copying parent's.
  assert.ok(state.calls.some((c) => c.action === 'start' && c.id === child.id));
  assert.ok(state.calls.some((c) => c.action === 'enable-claude' && c.id === child.id));
  assert.ok(state.calls.some((c) => c.action === 'set-token' && c.id === child.id && c.stdin > 30));

  const saved = await reg();
  assert.equal(saved[child.id].parent_sandbox_id, PARENT_ID);
  assert.notEqual(saved[child.id].token, saved[PARENT_ID].token);

  // Listing exposes parent lineage and has_env.
  const listed = await boxes.list();
  const listedChild = listed.find((b) => b.id === child.id);
  assert.equal(listedChild.parent_sandbox_id, PARENT_ID);
  assert.equal(listedChild.parent_sandbox_name, 'parent-box');
  assert.equal(listedChild.has_env, true);
});

test('localSandboxes.branch supports empty workspace, fresh auth default, and rejects duplicate names', async (t) => {
  const { boxes, vmState } = await makeFixture(t);

  const child = await boxes.branch(PARENT_ID, {
    inherit_workspace: false,
    inherit_env: false,
  });
  assert.equal(child.name, 'parent-box-branch');
  const branchCall = (await vmState()).calls.find((c) => c.action === 'branch' && c.id === child.id);
  assert.equal(branchCall.stdin.workspace_mode, 'empty');
  assert.equal(branchCall.stdin.inherit_env, false);
  assert.equal(branchCall.stdin.auth_mode, 'fresh');
  assert.equal(branchCall.stdin.copy_sandbox_token, false);

  await assert.rejects(() => boxes.branch(PARENT_ID, { name: 'parent-box-branch' }), (err) => err.status === 409);
  await assert.rejects(() => boxes.branch(`rtp-${'f'.repeat(32)}`, { name: 'x' }), (err) => err.status === 404);
});
