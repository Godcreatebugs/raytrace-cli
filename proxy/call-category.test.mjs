import test from 'node:test';
import assert from 'node:assert/strict';
import {
  callCategory,
  categoryKey,
  categoryRequests,
  categoryResolver,
  combineCategory,
  shellCategory,
  UNSURE,
} from './call-category.mjs';

test('callCategory classifies named tools, MCP calls, editors, and apply_patch payloads', () => {
  assert.deepEqual(callCategory('Read', { file_path: 'a.js' }), { category: 'read', source: 'rule', command: null });
  assert.deepEqual(callCategory('Write', {}), { category: 'write', source: 'rule', command: null });
  assert.deepEqual(callCategory('Edit', {}), { category: 'edit', source: 'rule', command: null });
  assert.deepEqual(callCategory('WebSearch', {}), { category: 'web', source: 'rule', command: null });
  assert.deepEqual(callCategory('TodoWrite', {}), { category: 'plan', source: 'rule', command: null });
  assert.deepEqual(callCategory('Task', {}), { category: 'delegate', source: 'rule', command: null });
  assert.deepEqual(callCategory('mcp__github__list_prs', {}), { category: 'delegate', source: 'rule', command: null });

  assert.equal(callCategory('str_replace_editor', { command: 'view' }).category, 'read');
  assert.equal(callCategory('str_replace_editor', { command: 'create' }).category, 'write');
  assert.equal(callCategory('str_replace_editor', { command: 'str_replace' }).category, 'edit');

  assert.equal(callCategory('apply_patch', '*** Begin Patch\n*** Add File: a.txt\n*** End Patch').category, 'write');
  assert.equal(callCategory('apply_patch', '*** Begin Patch\n*** Update File: a.txt\n*** End Patch').category, 'edit');
  assert.equal(callCategory('apply_patch', '*** Begin Patch\n*** Add File: a.txt\n*** Delete File: b.txt\n*** End Patch').category, 'delete');
  assert.equal(callCategory('apply_patch', '*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n*** End Patch').category, 'delete');

  // Double-encoded shell tool arguments are unwrapped and patch heredocs are classified by verb.
  const doubleEncoded = JSON.stringify(JSON.stringify({ cmd: ['bash', '-c', 'npm test'] }));
  assert.equal(callCategory('exec_command', doubleEncoded).category, 'test');

  const patchShell = callCategory('Bash', { command: "cd repo && apply_patch <<'EOF'\n*** Begin Patch\n*** Delete File: old.js\n*** End Patch\nEOF" });
  assert.equal(patchShell.category, 'delete');

  const vague = callCategory('Bash', { command: 'custom_internal_tool --flag' });
  assert.deepEqual(vague, { category: null, source: null, command: 'custom_internal_tool --flag' });
});

test('shellCategory resolves compound commands, redirects, heredocs, quotes, and ecosystems', () => {
  // Priority order: delete > edit > write > git > build > test > web > run > search > read.
  assert.equal(shellCategory('cd app && cat README.md && pytest && rm tmp.txt'), 'delete');
  assert.equal(shellCategory('cd app && cat pkg.json && git status'), 'git');
  assert.equal(shellCategory('echo "done && rm -rf /"'), 'run');
  assert.equal(shellCategory('cat <<EOF\nrm -rf /tmp/fake\nEOF'), 'read');

  // Redirects: > writes, >> appends/edits, /dev/null and fd redirects do not falsely write.
  assert.equal(shellCategory('echo ok > out.txt'), 'write');
  assert.equal(shellCategory('echo ok >> out.txt'), 'edit');
  assert.equal(shellCategory('ls 2>/dev/null'), 'search');

  // Program flags and subcommands.
  assert.equal(shellCategory('sed -i "s/a/b/" file.txt'), 'edit');
  assert.equal(shellCategory('sed -n "1,5p" file.txt'), 'read');
  assert.equal(shellCategory('prettier --write src/'), 'edit');
  assert.equal(shellCategory('prettier --check src/'), 'test');
  assert.equal(shellCategory('eslint --fix .'), 'edit');
  assert.equal(shellCategory('eslint .'), 'test');
  assert.equal(shellCategory('ruff format --check .'), 'test');
  assert.equal(shellCategory('git grep TODO'), 'search');
  assert.equal(shellCategory('git diff --stat'), 'git');
  assert.equal(shellCategory('python3 -m unittest discover'), 'test');
  assert.equal(shellCategory('python3 -m venv .venv'), 'build');
  assert.equal(shellCategory('python3 app.py'), 'run');
  assert.equal(shellCategory('npm run test:unit'), 'test');
  assert.equal(shellCategory('npm run build'), 'build');
  assert.equal(shellCategory('npx --yes vitest run'), 'test');
  assert.equal(shellCategory('yarn'), 'build');
  assert.equal(shellCategory('find . -name "*.tmp" -delete'), 'delete');
  assert.equal(shellCategory('find . -name "*.js" -exec grep foo {} +'), 'search');
  assert.equal(shellCategory('cargo clippy'), 'test');
  assert.equal(shellCategory('go test ./...'), 'test');
  assert.equal(shellCategory('terraform --version'), 'run');
  assert.equal(shellCategory('cd dir && export FOO=1'), 'run');
  assert.equal(shellCategory(''), UNSURE);
  assert.equal(shellCategory('some_unknown_binary --serve'), null);
});

test('categoryKey and categoryRequests normalize long commands and generate swapped orders', () => {
  const longCmd = 'echo ' + 'a'.repeat(700);
  const clipped = 'echo ' + 'a'.repeat(594) + '…';
  assert.equal(categoryKey(longCmd, 'jev-1'), categoryKey(clipped, 'jev-1'));
  assert.notEqual(categoryKey('npm test', 'jev-1'), categoryKey('npm test', 'jev-2'));

  const [forward, backward] = categoryRequests(longCmd);
  assert.equal(forward.state.command.length, 600);
  const fKeys = Object.keys(forward.questions.category.criteria);
  const bKeys = Object.keys(backward.questions.category.criteria);
  assert.deepEqual(bKeys, [...fKeys].reverse());
});

test('combineCategory averages forward/backward responses and rejects inconsistent or weak answers', () => {
  assert.equal(combineCategory([null, {}]).category, UNSURE);

  const agreed = combineCategory([
    { answers: { category: { choice: 'test', confidence: 0.9, probabilities: { test: 0.85, run: 0.15 } } } },
    { answers: { category: { choice: 'test', confidence: 0.8, probabilities: { test: 0.75, run: 0.25 } } } },
  ]);
  assert.equal(agreed.category, 'test');
  assert.equal(agreed.unsure_reason, null);

  const orderFlip = combineCategory([
    { answers: { category: { choice: 'test', confidence: 0.9, probabilities: { test: 0.6, run: 0.4 } } } },
    { answers: { category: { choice: 'run', confidence: 0.9, probabilities: { run: 0.6, test: 0.4 } } } },
  ]);
  assert.equal(orderFlip.category, UNSURE);
  assert.match(orderFlip.unsure_reason, /reordered/);

  const choseOther = combineCategory([
    { answers: { category: { choice: 'other', confidence: 0.9, probabilities: { other: 0.8, run: 0.2 } } } },
  ]);
  assert.equal(choseOther.category, UNSURE);

  const lowConfidence = combineCategory([
    { answers: { category: { choice: 'build', confidence: 0.4, probabilities: { build: 0.9, run: 0.1 } } } },
  ]);
  assert.equal(lowConfidence.category, UNSURE);
  assert.match(lowConfidence.unsure_reason, /low confidence/);
});

test('categoryResolver resolves, caches, isolates scopes, backs off on failures, and enforces maxPending', async () => {
  // Disabled config marks open calls as unsure immediately.
  const disabledResolve = categoryResolver({ config: { enabled: false }, ask: async () => { throw new Error('should not ask'); } });
  const tDisabled = [{ callVerifications: [{ category: null, category_command: 'mytool' }] }];
  await disabledResolve(tDisabled, {});
  assert.equal(tDisabled[0].callVerifications[0].category, UNSURE);

  let askCalls = 0;
  let settledCount = 0;
  const store = new Map();
  const resolve = categoryResolver({
    config: { enabled: true, model: 'jev-v1' },
    waitMs: 500,
    retryMs: 60_000,
    maxPending: 2,
    ask: async () => {
      askCalls += 1;
      return {
        model: 'jev-v1',
        answers: { category: { choice: 'build', confidence: 0.9, probabilities: { build: 0.9, run: 0.1 } } },
      };
    },
  });

  const trace1 = [{ callVerifications: [{ category: null, category_command: 'mybuilder --release' }] }];
  await resolve(trace1, {
    scope: 'org-a',
    get: async (k) => store.get(k) ?? null,
    put: async (k, _m, v) => { store.set(k, v); },
    onSettled: () => { settledCount += 1; },
  });
  assert.equal(trace1[0].callVerifications[0].category, 'build');
  assert.equal(trace1[0].callVerifications[0].category_source, 'jev');
  assert.equal(askCalls, 2); // forward + reverse requests
  assert.equal(settledCount, 1);

  // Another scope hits the persistent store get() without calling ask again, and keeps cache scoped.
  const trace2 = [{ callVerifications: [{ category: null, category_command: 'mybuilder --release' }] }];
  await resolve(trace2, {
    scope: 'org-b',
    get: async (k) => store.get(k) ?? null,
    put: async () => {},
  });
  assert.equal(trace2[0].callVerifications[0].category, 'build');
  assert.equal(askCalls, 2);

  // Failing ask backs off and falls back to unsure on subsequent calls within retryMs.
  let failCalls = 0;
  const failResolve = categoryResolver({
    config: { enabled: true, model: 'jev-v1' },
    waitMs: 200,
    retryMs: 60_000,
    ask: async () => { failCalls += 1; throw new Error('offline'); },
  });
  const f1 = [{ callVerifications: [{ category: null, category_command: 'broken_tool' }] }];
  await failResolve(f1, { scope: 's1', get: async () => null, put: async () => {} });
  assert.equal(f1[0].callVerifications[0].category, UNSURE);
  assert.equal(failCalls, 2);
  const f2 = [{ callVerifications: [{ category: null, category_command: 'broken_tool' }] }];
  await failResolve(f2, { scope: 's1', get: async () => null, put: async () => {} });
  assert.equal(f2[0].callVerifications[0].category, UNSURE);
  assert.equal(failCalls, 2); // cooled down, did not re-ask

  // Respects maxPending per scope.
  let blockedCount = 0;
  const slowResolve = categoryResolver({
    config: { enabled: true, model: 'jev-v1' },
    waitMs: 10,
    maxPending: 1,
    ask: () => new Promise((r) => {
      blockedCount += 1;
      setTimeout(() => r({ answers: { category: { choice: 'run', confidence: 0.9, probabilities: { run: 0.9 } } } }), 30);
    }),
  });
  const tCap = [{
    callVerifications: [
      { category: null, category_command: 'slow_cmd_1' },
      { category: null, category_command: 'slow_cmd_2' },
    ],
  }];
  await slowResolve(tCap, { scope: 'cap', get: async () => null, put: async () => {} });
  assert.equal(blockedCount, 2); // only slow_cmd_1 dispatched (2 order requests), slow_cmd_2 skipped by maxPending
  await new Promise((r) => setTimeout(r, 40));
});
