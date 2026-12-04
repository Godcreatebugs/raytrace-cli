import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTRIBUTION_VERSION,
  actionText,
  anchors,
  attributionKey,
  candidates,
  combine,
  jevRequests,
  link,
  parseProposals,
  prepareStep,
  proposerRequest,
  segment,
  withoutJev,
} from './step-attribution.mjs';

function makeSampleEntry() {
  return {
    payload: {
      instructions: 'Follow repository coding standards and keep functions pure.',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Please fix the timeout bug in src/payment/PaymentProcessor.ts.' }],
        },
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'Always run unit tests after editing payment files.' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'I will inspect PaymentProcessor.ts first.' }],
        },
        {
          type: 'reasoning',
          summary: [{ text: 'Need to check retry logic inside PaymentProcessor.' }],
        },
        {
          type: 'function_call',
          call_id: 'call-read-1',
          name: 'Read',
          arguments: JSON.stringify({ file_path: 'src/payment/PaymentProcessor.ts' }),
        },
        {
          type: 'function_call_output',
          call_id: 'call-read-1',
          output: 'export class PaymentProcessor { retry() { return false; } }',
        },
        {
          type: 'custom_tool_call_output',
          call_id: 'call-orphan',
          output: [{ text: 'orphan line 1' }, { text: 'orphan line 2' }],
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '   \n\t  ' }],
        },
      ],
    },
    response: {
      output: [
        { type: 'reasoning', summary: [{ text: 'Found the retry bug in PaymentProcessor.' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'Editing PaymentProcessor.ts now.' }] },
        {
          type: 'function_call',
          call_id: 'call-edit-2',
          name: 'Edit',
          arguments: JSON.stringify({ file_path: 'src/payment/PaymentProcessor.ts' }),
        },
      ],
    },
  };
}

test('ATTRIBUTION_VERSION is exported as a positive integer', () => {
  assert.equal(ATTRIBUTION_VERSION, 1);
});

test('actionText formats JSON, object, malformed arguments, and clips at 300 chars', () => {
  assert.equal(
    actionText({ name: 'Read', arguments: JSON.stringify({ file_path: 'src/payment/PaymentProcessor.ts' }) }),
    'Read src/payment/PaymentProcessor.ts',
  );
  assert.equal(
    actionText({ name: 'Bash', input: { command: 'npm   test\n--watch' } }),
    'Bash npm test --watch',
  );
  assert.equal(
    actionText({ name: 'WebFetch', arguments: JSON.stringify({ url: 'https://example.com/docs' }) }),
    'WebFetch https://example.com/docs',
  );
  assert.equal(
    actionText({ name: 'CustomTool', arguments: JSON.stringify({ alpha: 1 }) }),
    'CustomTool {"alpha":1}',
  );
  assert.equal(
    actionText({ name: 'Bash', arguments: '{not valid json' }),
    'Bash {not valid json',
  );

  const clipped = actionText({ name: 'Bash', input: { command: 'x'.repeat(400) } });
  assert.equal(clipped.length, 300);
  assert.ok(clipped.endsWith('…'));
});

test('segment extracts system prompt, input roles, tool results, ownNote, and target call', () => {
  const entry = makeSampleEntry();
  const result = segment(entry, 2);

  assert.equal(result.inputLength, 8);
  assert.equal(result.call?.call_id, 'call-edit-2');
  assert.equal(result.ownNote, 'Found the retry bug in PaymentProcessor.\nEditing PaymentProcessor.ts now.');

  const byId = new Map(result.items.map((item) => [item.id, item]));
  assert.equal(byId.get('sys')?.kind, 'project');
  assert.equal(byId.get('sys')?.position, -1);
  assert.equal(byId.get('e0')?.kind, 'user');
  assert.equal(byId.get('e1')?.kind, 'project');
  assert.equal(byId.get('e1')?.from, 'Instructions injected by the agent harness');
  assert.equal(byId.get('e2')?.kind, 'agent');
  assert.equal(byId.get('e2')?.from, "Agent's earlier message");
  assert.equal(byId.get('e3')?.kind, 'agent');
  assert.equal(byId.get('e3')?.from, "Agent's earlier thinking");
  assert.equal(byId.has('e4'), false); // function_call is not itself an evidence item
  assert.equal(byId.get('e5')?.kind, 'tool_result');
  assert.equal(byId.get('e5')?.source_call_id, 'call-read-1');
  assert.equal(byId.get('e5')?.from, 'Result of Read src/payment/PaymentProcessor.ts');
  assert.equal(byId.get('e6')?.from, 'Tool result');
  assert.equal(byId.get('e6')?.text, 'orphan line 1\norphan line 2');
  assert.equal(byId.has('e7'), false); // whitespace-only message is ignored
});

test('segment handles empty, null, malformed entries, object outputs, and non-call outputIndex', () => {
  assert.deepEqual(segment(null, 0), { items: [], ownNote: '', call: null, inputLength: 0 });
  assert.deepEqual(segment({}, 0), { items: [], ownNote: '', call: null, inputLength: 0 });

  const malformed = segment({
    payload: { input: 'not-an-array', instructions: [{ type: 'input_text', text: 'Array instructions' }] },
    response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello' }] }] },
  }, 0);
  assert.equal(malformed.inputLength, 0);
  assert.equal(malformed.call, null);
  assert.equal(malformed.items.length, 1);
  assert.equal(malformed.items[0].id, 'sys');

  const objOutput = segment({
    payload: {
      input: [
        { type: 'function_call_output', call_id: 'c-obj', output: { ok: true, count: 3 } },
        { type: 'function_call_output', call_id: 'c-null', output: null },
      ],
    },
    response: { output: [] },
  }, 5);
  assert.equal(objOutput.items.length, 1);
  assert.equal(objOutput.items[0].text, '{"ok":true,"count":3}');
  assert.equal(objOutput.call, null);
});

test('anchors ranks paths, files, identifiers, and prose words while ignoring heredocs and common words', () => {
  const pathAnchors = anchors({
    name: 'Read',
    arguments: JSON.stringify({ file_path: 'src/payment/PaymentProcessor.ts' }),
  });
  assert.deepEqual(pathAnchors.slice(0, 4), [
    { text: 'payment/PaymentProcessor.ts', strength: 4, kind: 'path' },
    { text: 'PaymentProcessor.ts', strength: 3, kind: 'file' },
    { text: 'PaymentProcessor', strength: 2, kind: 'name' },
    { text: 'payment processor', strength: 1, kind: 'words' },
  ]);

  const cmdAnchors = anchors({
    name: 'Bash',
    input: {
      command: "node scripts/runBilling.mjs --dry-run https://example.com/ignore.js <<'EOF'\nconst ignoredBodyVar = 1;\nEOF",
    },
  });
  const cmdTexts = cmdAnchors.map((a) => a.text);
  assert.ok(cmdTexts.includes('scripts/runBilling.mjs'));
  assert.ok(cmdTexts.includes('runBilling.mjs'));
  assert.ok(cmdTexts.includes('runBilling'));
  assert.ok(!cmdTexts.includes('ignoredBodyVar'));
  assert.ok(!cmdTexts.includes('--dry-run'));
  assert.ok(!cmdTexts.some((t) => t.includes('example.com')));

  const grepAnchors = anchors({
    name: 'Grep',
    input: { pattern: '\\bfetchUserProfile\\b' },
  });
  assert.ok(grepAnchors.some((a) => a.text === 'fetchUserProfile' && a.kind === 'name'));
  assert.ok(grepAnchors.some((a) => a.text === 'fetch user profile' && a.kind === 'words'));

  // Common words and short tokens (<3 chars) are filtered out.
  const filtered = anchors({ name: 'Read', input: { file_path: 'src/index.js', query: 'ab' } });
  assert.ok(!filtered.some((a) => a.text === 'index' && a.kind === 'name'));
  assert.ok(!filtered.some((a) => a.text === 'ab'));

  // Empty/null calls return [] and anchor lists are capped at 12.
  assert.deepEqual(anchors(null), []);
  const manyIds = Array.from({ length: 20 }, (_, i) => `customVarName_${i}`).join(' ');
  assert.equal(anchors({ name: 'Bash', input: { command: manyIds } }).length, 12);
});

test('link scores exact and word matches and extracts bounded excerpts', () => {
  const anchorList = anchors({
    name: 'Read',
    input: { file_path: 'src/payment/PaymentProcessor.ts' },
  });
  const longText = `${'a'.repeat(300)} PaymentProcessor.ts ${'b'.repeat(700)}`;
  const items = [
    { id: 'e0', text: longText },
    { id: 'e1', text: 'Please inspect the payment processor timeout handling.' },
    { id: 'e2', text: `Unrelated log line ${'z'.repeat(700)}` },
  ];

  const linked = link(items, anchorList);
  assert.equal(linked[0].strength, 3);
  assert.ok(linked[0].score >= 31);
  assert.equal(linked[0].excerpt.length, 600);
  assert.ok(linked[0].excerpt.includes('PaymentProcessor.ts'));

  assert.equal(linked[1].strength, 1);
  assert.equal(linked[1].score, 11);
  assert.deepEqual(linked[1].matched, ['payment processor']);

  assert.equal(linked[2].strength, 0);
  assert.equal(linked[2].score, 0);
  assert.deepEqual(linked[2].matched, []);
  assert.equal(linked[2].excerpt.length, 600);
  assert.ok(linked[2].excerpt.endsWith('z'));
});

test('proposerRequest builds shortlisted evidence, clips ownNote, and sets model payload options', () => {
  const entry = makeSampleEntry();
  const step = prepareStep(entry, 2);
  step.ownNote = 'n'.repeat(1000);
  step.items.push({ id: 'e99', kind: 'user', from: 'User message', text: 'u'.repeat(2000), position: 99 });
  step.links.push({ id: 'e99', matched: [], strength: 0, score: 0, excerpt: 'u'.repeat(600) });

  const req = proposerRequest(step, 'gpt-4.1-mini');
  assert.equal(req.payload.model, 'gpt-4.1-mini');
  assert.equal(req.payload.store, false);
  assert.equal(req.payload.stream, false);
  assert.equal(req.payload.max_output_tokens, 900);

  const parsedInput = JSON.parse(req.payload.input);
  assert.equal(parsedInput.action, 'Edit src/payment/PaymentProcessor.ts');
  assert.equal(parsedInput.agent_said_just_before.length, 800);
  assert.ok(parsedInput.agent_said_just_before.endsWith('…'));

  const latestUser = parsedInput.evidence.find((e) => e.evidence_id === 'e99');
  assert.ok(latestUser);
  assert.equal(latestUser.text.length, 1500);
});

test('parseProposals validates status, JSON fences, exact quotes, duplicates, lengths, and max 4', () => {
  const items = [
    { id: 'e0', text: 'Fix the timeout bug in PaymentProcessor.ts.' },
    { id: 'e1', text: 'Test failed with retry error.' },
    { id: 'e2', text: 'Third evidence snippet.' },
    { id: 'e3', text: 'Fourth evidence snippet.' },
    { id: 'e4', text: 'Fifth evidence snippet.' },
  ];

  assert.throws(
    () => parseProposals({ status: 'incomplete', output: [] }, items),
    /incomplete response/i,
  );
  assert.throws(
    () => parseProposals({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{bad' }] }] }, items),
    /invalid JSON/i,
  );

  const noCauses = parseProposals({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: '{"causes": null}' }] }],
  }, items);
  assert.deepEqual(noCauses, []);

  const payload = {
    causes: [
      { evidence_id: 'e0', reason: '  You asked to fix the timeout bug.  ', quote: 'timeout bug' },
      { evidence_id: 'e0', reason: 'Duplicate evidence id should drop.', quote: 'Fix' },
      { evidence_id: 'e1', reason: 'Fake quote should drop.', quote: 'not present in text' },
      { evidence_id: 'missing', reason: 'Unknown item should drop.', quote: 'anything' },
      { evidence_id: 'e1', reason: 'r'.repeat(301), quote: 'Test failed' },
      { evidence_id: 'e1', reason: 'Valid reason for e1.', quote: 'retry error' },
      { evidence_id: 'e2', reason: 'Valid reason for e2.', quote: 'Third' },
      { evidence_id: 'e3', reason: 'Valid reason for e3.', quote: 'Fourth' },
      { evidence_id: 'e4', reason: 'Fifth valid cause exceeds cap of 4.', quote: 'Fifth' },
    ],
  };

  const valid = parseProposals({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`` }] }],
  }, items);

  assert.equal(valid.length, 4);
  assert.deepEqual(valid.map((c) => c.evidence_id), ['e0', 'e1', 'e2', 'e3']);
  assert.equal(valid[0].reason, 'You asked to fix the timeout bug.');
});

test('candidates prioritizes proposals, builds template reasons, caps at 6 evidence + 2 fixed', () => {
  const items = [
    { id: 'sys', kind: 'project', from: 'System prompt', text: 'Rule A', position: -1 },
    { id: 'e0', kind: 'user', from: 'User message', text: 'Fix PaymentProcessor.ts', position: 0 },
    { id: 'e1', kind: 'tool_result', from: 'Result of Read a.ts', text: 'Error line', position: 1, source_call_id: 'c1' },
    { id: 'e2', kind: 'agent', from: "Agent's earlier message", text: 'Plan note', position: 2 },
    { id: 'e3', kind: 'user', from: 'User message', text: 'Extra 3', position: 3 },
    { id: 'e4', kind: 'user', from: 'User message', text: 'Extra 4', position: 4 },
    { id: 'e5', kind: 'user', from: 'User message', text: 'Extra 5', position: 5 },
    { id: 'e6', kind: 'user', from: 'User message', text: 'Extra 6', position: 6 },
  ];
  const links = items.map((item, idx) => ({
    id: item.id,
    matched: idx === 1 ? ['PaymentProcessor.ts'] : [],
    strength: idx === 1 ? 3 : 0,
    score: idx === 1 ? 31 : 0,
    excerpt: item.text,
  }));
  const proposals = [
    { evidence_id: 'e0', reason: 'Proposed reason wins.', quote: 'Fix PaymentProcessor.ts' },
    { evidence_id: 'e2', reason: 'Agent plan proposed.', quote: 'Plan note' },
    { evidence_id: 'e3', reason: 'Reason 3', quote: 'Extra 3' },
    { evidence_id: 'e4', reason: 'Reason 4', quote: 'Extra 4' },
    { evidence_id: 'e5', reason: 'Reason 5', quote: 'Extra 5' },
    { evidence_id: 'sys', reason: 'Project rule proposed.', quote: 'Rule A' },
  ];

  const cands = candidates({ items, links }, proposals);
  assert.equal(cands.length, 8); // 6 evidence cap + 2 fixed
  assert.equal(cands[0].key, 'e0');
  assert.equal(cands[0].proposed, true);
  assert.equal(cands[0].reason, 'Proposed reason wins.');
  assert.deepEqual(cands.slice(-2).map((c) => c.key), ['habit', 'explore']);

  // Verify template reasons when no proposals are supplied.
  const noProposalCands = candidates({ items: items.slice(0, 3), links: links.slice(0, 3) }, []);
  const userCand = noProposalCands.find((c) => c.key === 'e0');
  const toolCand = noProposalCands.find((c) => c.key === 'e1');
  assert.equal(userCand?.reason, 'You mentioned `PaymentProcessor.ts`');
  assert.equal(toolCand?.reason, 'Result of Read a.ts came just before');
  assert.equal(toolCand?.source_call_id, 'c1');
  assert.equal(toolCand?.quote, null);
});

test('jevRequests builds forward and reversed cause questions and includes purpose only once', () => {
  const step = prepareStep(makeSampleEntry(), 2);
  const cands = candidates(step, []);
  const { state, requests } = jevRequests(step, cands);

  assert.equal(requests.length, 2);
  assert.equal(state.action, 'Edit src/payment/PaymentProcessor.ts');
  assert.ok(state.user_request.includes('PaymentProcessor.ts'));
  assert.ok(state.agent_note_just_before.includes('Found the retry bug'));
  assert.ok(state.evidence.every((ev) => ev.id !== 'habit' && ev.id !== 'explore'));

  const forwardKeys = Object.keys(requests[0].questions.cause.criteria);
  const reversedKeys = Object.keys(requests[1].questions.cause.criteria);
  assert.deepEqual(reversedKeys, [...forwardKeys].reverse());
  assert.ok(requests[0].questions.purpose);
  assert.equal(requests[1].questions.purpose, undefined);
});

test('attributionKey is deterministic and changes when inputs or models change', () => {
  const step = prepareStep(makeSampleEntry(), 2);
  const key1 = attributionKey(step, 'proposer-a', 'jev-a');
  const key2 = attributionKey(step, 'proposer-a', 'jev-a');
  const diffModel = attributionKey(step, 'proposer-b', 'jev-a');
  const diffNote = attributionKey({ ...step, ownNote: 'Different note' }, 'proposer-a', 'jev-a');

  assert.equal(key1, key2);
  assert.notEqual(key1, diffModel);
  assert.notEqual(key1, diffNote);
});

test('combine averages distributions, normalizes, flags unsure states, and falls back to withoutJev', () => {
  const cands = [
    { key: 'e0', reason: 'User asked', evidence_id: 'e0' },
    { key: 'habit', reason: 'Routine', evidence_id: null },
  ];

  // Confident agreement
  const agreed = combine(cands, [
    {
      answers: {
        cause: { choice: 'e0', probabilities: { e0: 0.8, habit: 0.2 }, confidence: 0.9 },
        purpose: { choice: 'fix', probabilities: { fix: 0.85 } },
      },
    },
    {
      answers: {
        cause: { choice: 'e0', probabilities: { e0: 0.6, habit: 0.4 }, confidence: 0.7 },
      },
    },
  ]);
  assert.equal(agreed.ranked, true);
  assert.equal(agreed.unsure, false);
  assert.equal(agreed.unsure_reason, null);
  assert.equal(agreed.causes[0].key, 'e0');
  assert.ok(Math.abs(agreed.causes[0].probability - 0.7) < 1e-9);
  assert.ok(Math.abs(agreed.confidence - 0.8) < 1e-9);
  assert.equal(agreed.purpose?.choice, 'fix');
  assert.equal(agreed.purpose?.label, 'Changing code or files to make the requested change');

  // Order disagreement -> unsure
  const flipped = combine(cands, [
    { answers: { cause: { choice: 'e0', probabilities: { e0: 0.7, habit: 0.3 }, confidence: 0.8 } } },
    { answers: { cause: { choice: 'habit', probabilities: { e0: 0.3, habit: 0.7 }, confidence: 0.8 } } },
  ]);
  assert.equal(flipped.unsure, true);
  assert.equal(flipped.unsure_reason, 'The answer changed when the options were reordered.');

  // Weak top probability (< 0.5) -> unsure
  const threeCands = [...cands, { key: 'explore', reason: 'Exploring', evidence_id: null }];
  const weakTop = combine(threeCands, [
    { answers: { cause: { choice: 'e0', probabilities: { e0: 0.4, habit: 0.3, explore: 0.3 }, confidence: 0.8 } } },
    { answers: { cause: { choice: 'e0', probabilities: { e0: 0.4, habit: 0.3, explore: 0.3 }, confidence: 0.8 } } },
  ]);
  assert.equal(weakTop.unsure, true);
  assert.equal(weakTop.unsure_reason, 'No single cause stands out.');

  // Low confidence (< 0.5) -> unsure
  const lowConf = combine(cands, [
    { answers: { cause: { choice: 'e0', probabilities: { e0: 0.9, habit: 0.1 }, confidence: 0.3 } } },
    { answers: { cause: { choice: 'e0', probabilities: { e0: 0.9, habit: 0.1 }, confidence: 0.4 } } },
  ]);
  assert.equal(lowConf.unsure, true);
  assert.equal(lowConf.unsure_reason, 'Jev reported low confidence.');

  // Missing distributions -> falls back to withoutJev
  const missing = combine(cands, [null, {}]);
  assert.equal(missing.ranked, false);
  assert.equal(missing.unsure, false);
  assert.equal(missing.unsure_reason, 'Jev returned no probabilities.');
  assert.deepEqual(missing.causes.map((c) => c.probability), [null, null]);

  // Unknown purpose choice falls back to raw choice string
  const customPurpose = combine(cands, [
    {
      answers: {
        cause: { choice: 'e0', probabilities: { e0: 0.9, habit: 0.1 }, confidence: 0.9 },
        purpose: { choice: 'custom_label', probabilities: { custom_label: 0.6 } },
      },
    },
  ]);
  assert.equal(customPurpose.purpose?.label, 'custom_label');
});

test('withoutJev returns unranked candidates with null probabilities and optional reason', () => {
  const cands = [{ key: 'e0' }, { key: 'habit' }];
  const result = withoutJev(cands, 'Jev key not configured');
  assert.equal(result.ranked, false);
  assert.equal(result.purpose, null);
  assert.equal(result.confidence, null);
  assert.equal(result.unsure, false);
  assert.equal(result.unsure_reason, 'Jev key not configured');
  assert.deepEqual(result.causes.map((c) => c.probability), [null, null]);
});

test('prepareStep returns null for non-call output index and full prepared step for tool calls', () => {
  const entry = makeSampleEntry();
  assert.equal(prepareStep(entry, 0), null);
  assert.equal(prepareStep(entry, 1), null);

  const step = prepareStep(entry, 2);
  assert.ok(step);
  assert.equal(step.call.call_id, 'call-edit-2');
  assert.ok(step.anchors.length > 0);
  assert.equal(step.links.length, step.items.length);
});