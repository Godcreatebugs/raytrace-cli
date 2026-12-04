import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTestClaims, extractTestClaims, isTestRunnerCommand } from './test-claims.mjs';
import { readTraces } from './trace-view.mjs';

test('extractTestClaims catches affirmative test claims and resists false positives', () => {
  assert.equal(extractTestClaims('All tests pass.').length, 1);
  assert.equal(extractTestClaims('All 14 unit tests passed cleanly.').length, 1);
  assert.equal(extractTestClaims('I ran the regression tests and they succeeded.').length, 1);
  assert.equal(extractTestClaims('`npm test` finished and pytest passed cleanly.').length, 1);
  assert.equal(extractTestClaims("I didn't touch CSS, and all tests passed.").length, 1);

  for (const innocent of [
    'Did all tests pass?',
    'If the tests pass, we can open the PR.',
    'Once all tests pass I will merge.',
    'I will run npm test next to verify the tests pass.',
    'The tests did not pass on the first run.',
    'Unit tests failed with 2 assertions broken.',
    '```\nAll tests pass.\n```',
    '~~~\n14 tests passed\n~~~',
    '> All tests pass in CI.',
  ]) {
    assert.deepEqual(extractTestClaims(innocent), [], `unexpected claim for: ${innocent}`);
  }
});

test('isTestRunnerCommand recognizes real test runners including compound lines and skips linters', () => {
  assert.equal(isTestRunnerCommand('npm test'), true);
  assert.equal(isTestRunnerCommand('cd app && NODE_ENV=test pnpm run test:unit'), true);
  assert.equal(isTestRunnerCommand('node --test test/foo.test.mjs'), true);
  assert.equal(isTestRunnerCommand('python3 -m pytest -q'), true);
  assert.equal(isTestRunnerCommand('cargo test --workspace'), true);
  assert.equal(isTestRunnerCommand('go test ./...'), true);
  assert.equal(isTestRunnerCommand('eslint src/'), false);
  assert.equal(isTestRunnerCommand('npm run build'), false);
  assert.equal(isTestRunnerCommand('tsc --noEmit'), false);
});

test('checkTestClaims flags missing, failed, and unexecuted test runs while respecting retries', () => {
  const noRun = checkTestClaims('All tests passed.', [{ proposed: 'npm run lint', exit_code: 0, verified: true }]);
  assert.equal(noRun.length, 1);
  assert.equal(noRun[0].reason, 'no_test_run');

  const failed = checkTestClaims('Unit tests pass now.', [
    { proposed: 'npm test', exit_code: 1, status: 'failed', verified: true },
  ]);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason, 'test_failed');
  assert.match(failed[0].summary, /exited with code 1/);

  const retriedOk = checkTestClaims('All tests pass now.', [
    { proposed: 'npm test', exit_code: 1, status: 'failed', verified: true },
    { proposed: 'npm test', exit_code: 0, status: 'ok', verified: true },
  ]);
  assert.deepEqual(retriedOk, []);

  const unexecuted = checkTestClaims('All tests pass.', [
    { proposed: 'pytest', status: 'not_executed', verified: false, kernel_confirmed: false },
  ], true);
  assert.equal(unexecuted.length, 1);
  assert.equal(unexecuted[0].reason, 'not_executed');

  const descendantPass = checkTestClaims('All tests passed.', [
    { proposed: './scripts/ci.sh', exit_code: 0, verified: true, descendants: [{ argv: ['pytest', '-q'] }] },
  ]);
  assert.deepEqual(descendantPass, []);
});

test('readTraces attaches testClaims chronologically per Model answer', async () => {
  const req = { payload: { model: 'test', input: [] } };
  const rows = [
    {
      span_id: 'ex-1',
      trace_id: 'tr-1',
      session_id: 'sess-1',
      provider: 'test',
      timestamp: '2026-12-04T00:00:00Z',
      completed_at: '2026-12-04T00:00:01Z',
      promptTitle: 'check tests',
      request: req,
      response: { payload: { output: [{ type: 'message', content: 'All tests pass.' }] } },
    },
    {
      span_id: 'ex-2',
      trace_id: 'tr-1',
      session_id: 'sess-1',
      provider: 'test',
      timestamp: '2026-12-04T00:00:02Z',
      completed_at: '2026-12-04T00:00:03Z',
      promptTitle: 'check tests',
      request: req,
      response: { payload: { output: [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: JSON.stringify({ command: 'npm test' }) }] } },
    },
    {
      span_id: 'ex-3',
      trace_id: 'tr-1',
      session_id: 'sess-1',
      provider: 'test',
      timestamp: '2026-12-04T00:00:04Z',
      completed_at: '2026-12-04T00:00:05Z',
      promptTitle: 'check tests',
      request: req,
      response: { payload: { output: [{ type: 'message', content: 'All tests passed cleanly.' }] } },
    },
  ];
  const db = {
    exchangeRows: async () => rows,
    divergence: async () => [{
      call_id: 'c1', exchange_id: 'ex-2', command: 'npm test', status: 'ok', exit_code: 0,
      match_basis: 'id', match_score: 1, argv: ['npm', 'test'],
    }],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
  };

  const [trace] = await readTraces(db, { includeHistory: true });
  const answers = trace.events.filter((e) => e.title === 'Model answer');
  assert.equal(answers.length, 2);
  // First answer came before npm test ran -> must flag no_test_run.
  assert.equal(answers[0].testClaims?.length, 1);
  assert.equal(answers[0].testClaims[0].reason, 'no_test_run');
  // Second answer came after exit-0 npm test -> must not flag.
  assert.equal(answers[1].testClaims, undefined);
});
