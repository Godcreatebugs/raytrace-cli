// The enforcement plan (#177): what a sandbox refuses and what a pack drops.
// Every entry must agree with the matcher, so rule order is the matcher's and
// a later rule can never turn an earlier `deny` back on or off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { evaluateFileAccess, parseFilePolicy } from '../src/file-policy.mjs';
import {
  applyPolicyToFiles,
  filePolicyForProject,
  guardrailsForPlan,
  literalPatternBase,
  planFilePolicyEnforcement,
} from '../src/file-policy-enforce.mjs';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'raytrace-enforce-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const write = (root, file, text = 'x') => {
  mkdirSync(join(root, file, '..'), { recursive: true });
  writeFileSync(join(root, file), text);
};

const plan = (root, text, files, options = {}) => planFilePolicyEnforcement({
  policy: parseFilePolicy(text), workspaceRoot: root, homeDir: '/home/node', files, ...options,
});

const entryFor = (result, path) => [...result.denied, ...result.deniedOperations].find((entry) => entry.path === path);

// The built-in home denies are always part of a plan; these tests are about
// the project's own rules, so they look at workspace entries only.
const workspaceDenied = (result) => result.denied.filter((entry) => entry.scope === 'workspace');

test('a literal deny becomes a directory entry, and its files are excluded', (t) => {
  const root = project(t);
  write(root, 'secrets/prod.env');
  write(root, 'src/app.js');
  const result = plan(root, `
rules:
  - pattern: "secrets/**"
    action: deny
`, ['secrets/prod.env', 'src/app.js']);
  const entry = entryFor(result, 'secrets');
  assert.equal(entry?.scope, 'workspace');
  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.ok(!result.excludedFiles.includes('src/app.js'));
  assert.deepEqual(result.lockFiles, ['secrets/prod.env']);
});

test('a glob deny is enforced file by file', (t) => {
  const root = project(t);
  for (const file of ['certs/a.pem', 'certs/a.txt']) write(root, file);
  const result = plan(root, `
rules:
  - pattern: "**/*.pem"
    action: deny
`, ['certs/a.pem', 'certs/a.txt']);
  assert.deepEqual(workspaceDenied(result).map((entry) => entry.path), ['certs/a.pem']);
  assert.deepEqual(result.excludedFiles, ['certs/a.pem']);
});

test('an allow above a deny wins in the matcher and in the plan', (t) => {
  const root = project(t);
  write(root, 'secrets/public/readme.md');
  write(root, 'secrets/prod.env');
  const text = `
rules:
  - pattern: "secrets/public/**"
    action: allow
  - pattern: "secrets/**"
    action: deny
`;
  const result = plan(root, text, ['secrets/public/readme.md', 'secrets/prod.env']);
  const policy = parseFilePolicy(text);
  assert.equal(evaluateFileAccess(policy, join(root, 'secrets/public/readme.md'), { workspaceRoot: root, operation: 'read' }).action, 'allow');
  // The exception is carried for the hook, so the directory deny does not
  // refuse the file the matcher allows, and the pack keeps it.
  assert.ok(entryFor(result, 'secrets').exceptions.some((entry) => entry.workspaceRelative === 'secrets/public'));
  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.deepEqual(result.lockFiles, ['secrets/prod.env']);
  assert.deepEqual(guardrailsForPlan(result).allowed, ['secrets/public']);
});

test('a deny above an allow cannot be undone by the later allow', (t) => {
  const root = project(t);
  write(root, 'secrets/prod.env');
  const text = `
rules:
  - pattern: "secrets/**"
    action: deny
  - pattern: "secrets/prod.env"
    action: allow
`;
  const result = plan(root, text, ['secrets/prod.env']);
  const policy = parseFilePolicy(text);
  assert.equal(evaluateFileAccess(policy, join(root, 'secrets/prod.env'), { workspaceRoot: root, operation: 'read' }).action, 'deny');
  assert.deepEqual(result.excludedFiles, ['secrets/prod.env']);
  assert.deepEqual(guardrailsForPlan(result).allowed, []);
});

test('the built-in home denies become absolute sandbox entries', (t) => {
  const root = project(t);
  const result = plan(root, 'version: 1\n', []);
  const ssh = entryFor(result, '/home/node/.ssh');
  const aws = entryFor(result, '/home/node/.aws');
  assert.equal(ssh?.scope, 'absolute');
  assert.equal(aws?.scope, 'absolute');
  assert.ok(!result.excludedFiles.length);
});

test('an allow above a home default adds an exception, and a deny above it does not', (t) => {
  const root = project(t);
  const allowed = plan(root, `
rules:
  - pattern: "~/.ssh/known_hosts"
    action: allow
`, []);
  assert.deepEqual(guardrailsForPlan(allowed).allowed, ['/home/node/.ssh/known_hosts']);

  const denied = plan(root, `
rules:
  - pattern: "~/.ssh/**"
    action: deny
  - pattern: "~/.ssh/known_hosts"
    action: allow
`, []);
  assert.deepEqual(guardrailsForPlan(denied).allowed, []);
});

test('an operation-scoped deny is a hook entry, never a lock', (t) => {
  const root = project(t);
  write(root, 'config/prod.json');
  const result = plan(root, `
rules:
  - pattern: "config/prod.json"
    action: deny
    operations: [read]
`, ['config/prod.json']);
  assert.equal(workspaceDenied(result).length, 0);
  const entry = result.deniedOperations.find((item) => item.path === 'config/prod.json');
  assert.deepEqual(entry.operations, ['read']);
  assert.equal(entry.scope, 'workspace');
  assert.deepEqual(result.excludedFiles, []);
});

test('outside_workspace: deny is carried as one flag', (t) => {
  const root = project(t);
  const result = plan(root, 'outside_workspace: deny\n', []);
  assert.equal(result.outsideDenied, true);
  assert.equal(guardrailsForPlan(result).denyOutsideWorkspace, true);
});

test('the pack filter drops denied files and keeps the rest', (t) => {
  const root = project(t);
  write(root, 'secrets/prod.env');
  write(root, 'src/app.js');
  mkdirSync(join(root, '.raytrace'), { recursive: true });
  write(root, '.raytrace/files.yaml', 'rules:\n  - pattern: "secrets/**"\n    action: deny\n');
  const applied = applyPolicyToFiles({ projectRoot: root, files: ['secrets/prod.env', 'src/app.js'] });
  assert.deepEqual(applied.files, ['src/app.js']);
  assert.deepEqual(applied.excluded, ['secrets/prod.env']);
  assert.equal(applied.guardrails.denied.includes('secrets'), true);
});

test('a symlink inside the project cannot smuggle a denied file into the pack', (t) => {
  const root = project(t);
  write(root, 'outside/secret.txt');
  mkdirSync(join(root, 'src'), { recursive: true });
  symlinkSync(join(root, 'outside/secret.txt'), join(root, 'src/link.txt'));
  mkdirSync(join(root, '.raytrace'), { recursive: true });
  write(root, '.raytrace/files.yaml', 'rules:\n  - pattern: "outside/**"\n    action: deny\n');
  const applied = applyPolicyToFiles({ projectRoot: root, files: ['src/link.txt', 'outside/secret.txt'] });
  assert.deepEqual(applied.files, []);
  assert.deepEqual(applied.excluded.sort(), ['outside/secret.txt', 'src/link.txt']);
});

test('a rule about a path the sandbox cannot see is not turned into an entry', (t) => {
  const root = project(t);
  const result = plan(root, `
rules:
  - pattern: "/etc/**"
    action: deny
`, []);
  assert.deepEqual(workspaceDenied(result), []);
});

test('literalPatternBase strips a directory glob and refuses a segment glob', () => {
  assert.equal(literalPatternBase('~/.ssh/**'), '~/.ssh');
  assert.equal(literalPatternBase('secrets/*'), 'secrets');
  assert.equal(literalPatternBase('**/.env*'), null);
  assert.equal(literalPatternBase('**/id_rsa'), null);
});

test('a malformed policy stops the pack instead of being ignored', async (t) => {
  const root = project(t);
  mkdirSync(join(root, '.raytrace'), { recursive: true });
  write(root, '.raytrace/files.yaml', 'rules: [\n');
  const { policyProject } = await import('../src/sandbox.mjs');
  assert.throws(() => policyProject(root, { files: [], skipped: [], total: 0 }), /files\.yaml/);
});
