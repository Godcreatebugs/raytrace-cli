import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OBSERVER,
  RECAP_INSTRUCTIONS,
  RECAP_VERSION,
  parseRecap,
  recapOutline,
  recapRequest,
  recapText,
} from './run-recap.mjs';

test('exports expected version, default observer model, and instructions', () => {
  assert.equal(RECAP_VERSION, 1);
  assert.equal(DEFAULT_OBSERVER, 'anthropic/claude-sonnet-5.5');
  assert.equal(typeof RECAP_INSTRUCTIONS, 'string');
  assert.ok(RECAP_INSTRUCTIONS.includes('"headline"'));
  assert.ok(RECAP_INSTRUCTIONS.includes('Never state a percentage'));
});

test('recapOutline returns null when trace is missing or has no tool calls', () => {
  assert.equal(recapOutline(null), null);
  assert.equal(recapOutline(undefined), null);
  assert.equal(recapOutline({}), null);
  assert.equal(recapOutline({ title: 'Only text', callVerifications: [] }), null);
});

test('recapOutline builds steps with exchange notes, tool results, sandbox status, and file change limits', () => {
  const manyChanges = Array.from({ length: 8 }, (_, idx) => ({
    status: 'M',
    path: `src/file-${idx + 1}.mjs`,
  }));

  const trace = {
    title: 'Fix login bug and run tests',
    provider: 'claude-code',
    model: 'claude-sonnet-4',
    sandboxId: 'rtp-1234567890abcdef1234567890abcdef',
    answer: 'Fixed the login handler and verified tests.',
    events: [
      {
        title: 'Model answer',
        exchange_id: 'ex-1',
        detail: 'First I will inspect auth.mjs and update it.',
      },
      {
        title: 'Tool result: Read',
        raw: JSON.stringify({ call_id: 'call-1', output: 'export function login() { return false; }' }),
      },
      {
        title: 'Tool result: Bash',
        raw: JSON.stringify({ call_id: 'call-2', output: 'Build log...\nProcess exited with code 2' }),
      },
      {
        title: 'Tool result: Bash',
        raw: JSON.stringify({ call_id: 'call-3', output: 'Rejected(policy): command blocked' }),
      },
      {
        title: 'Tool result: Broken',
        raw: '{not valid json',
      },
    ],
    callVerifications: [
      {
        call_id: 'call-1',
        exchange_id: 'ex-1',
        name: 'Read',
        proposed: 'src/auth.mjs',
        verified: true,
        snapshot: { changed: true, changes: manyChanges },
      },
      {
        call_id: 'call-2',
        exchange_id: 'ex-1', // Same exchange: agent_said_before should NOT repeat
        name: 'Bash',
        proposed: 'npm test',
        kernel_confirmed: true,
        exit_code: 2,
        snapshot: { changed: false, changes: [{ status: 'M', path: 'ignored.mjs' }] },
      },
      {
        call_id: 'call-3',
        exchange_id: 'ex-2',
        name: 'Bash',
        proposed: 'rm -rf /tmp/x',
        verified: false,
        kernel_confirmed: false,
      },
      {
        call_id: 'call-4',
        exchange_id: 'ex-2',
        name: 'WebFetch',
        verified: false,
        kernel_confirmed: false,
      },
    ],
  };

  const outline = recapOutline(trace);
  assert.ok(outline);
  assert.equal(outline.prompt, 'Fix login bug and run tests');
  assert.equal(outline.agent, 'claude-code');
  assert.equal(outline.model, 'claude-sonnet-4');
  assert.equal(outline.in_sandbox, true);
  assert.equal(outline.total_steps, 4);
  assert.equal(outline.steps.length, 4);
  assert.equal(outline.omitted_steps, undefined);
  assert.equal(outline.final_answer, 'Fixed the login handler and verified tests.');

  // Step 1: has exchange note, ok tool result, verified sandbox run, and 6+2 file changes
  assert.equal(outline.steps[0].step, 1);
  assert.equal(outline.steps[0].agent_said_before, 'First I will inspect auth.mjs and update it.');
  assert.deepEqual(outline.steps[0].agent_was_told, {
    state: 'ok',
    says: 'export function login() { return false; }',
  });
  assert.deepEqual(outline.steps[0].sandbox_observed, { ran: true });
  assert.equal(outline.steps[0].files_changed.length, 6);
  assert.equal(outline.steps[0].more_files, 2);

  // Step 2: same exchange omits duplicate note, exit code 2 marks failed, snapshot.changed=false omits files_changed
  assert.equal(outline.steps[1].agent_said_before, undefined);
  assert.equal(outline.steps[1].agent_was_told.state, 'failed');
  assert.deepEqual(outline.steps[1].sandbox_observed, { ran: true, exit_code: 2 });
  assert.equal(outline.steps[1].files_changed, undefined);

  // Step 3: Rejected(...) marks failed, unverified Bash marks ran: false
  assert.equal(outline.steps[2].agent_was_told.state, 'failed');
  assert.deepEqual(outline.steps[2].sandbox_observed, { ran: false });

  // Step 4: missing proposed falls back to tool name, non-exec unverified tool omits sandbox_observed
  assert.equal(outline.steps[3].asked, 'WebFetch');
  assert.equal(outline.steps[3].agent_was_told, undefined);
  assert.equal(outline.steps[3].sandbox_observed, undefined);
});

test('recapOutline omits sandbox_observed outside a sandbox and truncates runs exceeding 80 steps', () => {
  const calls = Array.from({ length: 85 }, (_, i) => ({
    call_id: `c-${i + 1}`,
    name: 'Bash',
    proposed: `echo step-${i + 1}`,
    verified: false,
  }));

  const outline = recapOutline({
    title: 'p'.repeat(1600),
    provider: 'codex',
    model: 'gpt-5',
    sandboxId: null,
    answer: null,
    callVerifications: calls,
  });

  assert.ok(outline);
  assert.equal(outline.in_sandbox, false);
  assert.equal(outline.prompt.length, 1500);
  assert.ok(outline.prompt.endsWith('…'));
  assert.equal(outline.final_answer, null);
  assert.equal(outline.total_steps, 85);
  assert.equal(outline.steps.length, 80);
  assert.equal(outline.omitted_steps, '31-35');
  assert.equal(outline.steps[0].step, 1);
  assert.equal(outline.steps[29].step, 30);
  assert.equal(outline.steps[30].step, 36);
  assert.equal(outline.steps[79].step, 85);
  assert.equal(outline.steps[0].sandbox_observed, undefined);
});

test('recapRequest creates deterministic cache keys and chat completion payloads', () => {
  const outline = recapOutline({
    title: 'Check status',
    provider: 'codex',
    model: 'gpt-5',
    callVerifications: [{ call_id: 'c1', name: 'Bash', proposed: 'git status' }],
  });

  const reqDefault = recapRequest(outline);
  const reqSame = recapRequest(outline, DEFAULT_OBSERVER);
  const reqOtherModel = recapRequest(outline, 'openai/gpt-5');

  assert.equal(reqDefault.key, reqSame.key);
  assert.notEqual(reqDefault.key, reqOtherModel.key);
  assert.equal(reqDefault.payload.model, DEFAULT_OBSERVER);
  assert.equal(reqDefault.payload.max_tokens, 1100);
  assert.equal(reqDefault.payload.temperature, 0.2);
  assert.equal(reqDefault.payload.messages.length, 2);
  assert.equal(reqDefault.payload.messages[0].role, 'system');
  assert.equal(reqDefault.payload.messages[0].content, RECAP_INSTRUCTIONS);
  assert.equal(reqDefault.payload.messages[1].role, 'user');
  assert.equal(reqDefault.payload.messages[1].content, JSON.stringify(outline));
});

test('recapText extracts text from chat completions (string or parts), Responses API bodies, and empty inputs', () => {
  assert.equal(recapText({ choices: [{ message: { content: '{"headline":"Done"}' } }] }), '{"headline":"Done"}');
  assert.equal(
    recapText({ choices: [{ message: { content: [{ text: 'Part 1 ' }, { text: 'Part 2' }] } }] }),
    'Part 1 Part 2',
  );
  assert.equal(
    recapText({
      output: [
        { type: 'reasoning', content: [{ text: 'ignored' }] },
        { type: 'message', content: [{ text: 'Line A ' }, { text: 'Line B' }] },
      ],
    }),
    'Line A Line B',
  );
  assert.equal(recapText(null), '');
  assert.equal(recapText({}), '');
});

test('parseRecap validates JSON, filters percentages and unknown steps, enforces limits, and rejects invalid recaps', () => {
  const outline = {
    steps: [{ step: 1 }, { step: 2 }, { step: 3 }],
    total_steps: 5,
  };

  assert.equal(parseRecap(null, outline), null);
  assert.equal(parseRecap('not json at all', outline), null);
  assert.equal(parseRecap('[]', outline), null);
  assert.equal(parseRecap('{"headline":"No happened items","happened":[]}', outline), null);

  // If all happened items cite non-existent steps or percentages, parseRecap returns null.
  assert.equal(
    parseRecap(
      JSON.stringify({
        headline: 'Bad steps',
        happened: [
          { text: 'Ran step 99.', steps: [99] },
          { text: 'Succeeded 100% of the time.', steps: [1] },
        ],
      }),
      outline,
    ),
    null,
  );

  const rawResponse = `\`\`\`json
${JSON.stringify({
    headline: 'Updated auth module and verified tests.',
    happened: [
      { text: 'Read and edited the auth module.', steps: [3, 1, 1, 99] },
      { text: 'Fifty percent faster now.', steps: [2] },
      { text: 'General summary without step numbers.' },
    ],
    reasoning: [
      { text: 'Probably fixing the login bug requested.', steps: [1], confidence: 'likely' },
      { text: 'Fallback confidence when invalid.', steps: [2], confidence: 'certain' },
      { text: 'Dropped because step 42 does not exist.', steps: [42], confidence: 'unclear' },
    ],
    flags: [
      { text: 'Claimed tests passed despite exit code 2.', steps: [2, 99] },
      { text: 'Dropped because flags require at least one valid step.', steps: [] },
    ],
  })}
\`\`\``;

  const parsedRecap = parseRecap(rawResponse, outline);
  assert.ok(parsedRecap);
  assert.equal(parsedRecap.headline, 'Updated auth module and verified tests.');
  assert.deepEqual(parsedRecap.happened, [
    { text: 'Read and edited the auth module.', steps: [1, 3] },
    { text: 'General summary without step numbers.', steps: [] },
  ]);
  assert.deepEqual(parsedRecap.reasoning, [
    { text: 'Probably fixing the login bug requested.', steps: [1], confidence: 'likely' },
    { text: 'Fallback confidence when invalid.', steps: [2], confidence: 'possible' },
  ]);
  assert.deepEqual(parsedRecap.flags, [
    { text: 'Claimed tests passed despite exit code 2.', steps: [2] },
  ]);
  assert.equal(parsedRecap.steps_read, 3);
  assert.equal(parsedRecap.total_steps, 5);

  // Headline containing a percentage becomes null while valid happened entries are kept.
  const pctHeadline = parseRecap(
    JSON.stringify({
      headline: 'Passed 80% of checks',
      happened: [{ text: 'Ran the test suite.', steps: [2] }],
    }),
    outline,
  );
  assert.equal(pctHeadline?.headline, null);
  assert.equal(pctHeadline?.happened.length, 1);
});