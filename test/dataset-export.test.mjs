import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDatasetRecords,
  DATASET_SCHEMA_VERSION,
  filterDatasetTraces,
  formatDatasetJsonl,
} from '../src/export.mjs';

test('buildDatasetRecords produces one JSONL-ready record per tool call with labels and blank human fields', () => {
  const traces = [
    {
      id: 'trace-1',
      sandboxId: 'rtp-11112222333344445555666677778888',
      provider: 'claude-code',
      model: 'claude-sonnet-4',
      title: 'Run build',
      startedAt: '2026-12-03T10:00:00.000Z',
      events: [
        {
          kind: 'model',
          title: 'Model answer',
          exchange_id: 'ex-1',
          raw: JSON.stringify({
            type: 'message',
            content: [{ type: 'output_text', text: 'The build succeeded cleanly.' }],
          }),
        },
      ],
      callVerifications: [
        {
          call_id: 'c-1',
          exchange_id: 'ex-1',
          name: 'Bash',
          kind: 'command',
          category: 'build',
          proposed: 'npm run build',
          verified: true,
          kernel_confirmed: true,
          status: 'failed',
          exit_code: 1,
          error: 'Build failed',
          pid: 412,
          argv: ['/bin/bash', '-c', 'npm run build'],
          descendants: [],
          snapshot: { changed: [] },
        },
        {
          call_id: 'c-2',
          exchange_id: 'ex-1',
          name: 'Bash',
          kind: 'command',
          category: 'test',
          proposed: 'echo ok',
          verified: false,
          kernel_confirmed: false,
          status: 'not_executed',
          exit_code: null,
          error: null,
          pid: null,
          argv: null,
          descendants: [],
          snapshot: { changed: [] },
        },
      ],
    },
  ];

  const records = buildDatasetRecords(traces, '2026-12-04T00:00:00.000Z');
  assert.equal(records.length, 2);
  assert.equal(records[0].schema_version, DATASET_SCHEMA_VERSION);
  assert.equal(records[0].step_index, 0);
  assert.equal(records[0].labels.executed, true);
  assert.equal(records[0].labels.succeeded, false);
  assert.equal(records[0].labels.claimed_but_unverified, true);
  assert.ok(records[0].labels.claim_reasons.includes('failed_run'));
  assert.deepEqual(records[0].human_labels, {
    correct: null,
    first_bad_step: null,
    reason: null,
  });

  assert.equal(records[1].step_index, 1);
  assert.equal(records[1].labels.executed, false);
  assert.equal(records[1].labels.succeeded, false);

  const jsonl = formatDatasetJsonl(traces, '2026-12-04T00:00:00.000Z');
  const lines = jsonl.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.doesNotThrow(() => lines.forEach((line) => JSON.parse(line)));
});

test('filterDatasetTraces filters by --since date and --agent name', () => {
  const traces = [
    { id: 't-old', provider: 'codex', model: 'gpt-5', startedAt: '2026-11-01T00:00:00.000Z' },
    { id: 't-new-claude', provider: 'claude-code', model: 'claude-opus-4', startedAt: '2026-12-03T12:00:00.000Z' },
    { id: 't-new-codex', provider: 'codex', model: 'gpt-5', startedAt: '2026-12-03T15:00:00.000Z' },
  ];

  const filtered = filterDatasetTraces(traces, { since: '2026-12-01', agent: 'claude' });
  assert.deepEqual(filtered.map((t) => t.id), ['t-new-claude']);
});

test('buildDatasetRecords redacts secrets in arguments, output errors, and agent messages', () => {
  const traces = [
    {
      id: 'trace-sec',
      provider: 'codex',
      model: 'gpt-5',
      startedAt: '2026-12-03T12:00:00.000Z',
      events: [
        {
          kind: 'model',
          title: 'Model answer',
          exchange_id: 'ex-sec',
          raw: JSON.stringify({
            type: 'message',
            content: [{ type: 'output_text', text: 'Used token sk-1234567890abcdef123456.' }],
          }),
        },
        {
          kind: 'command',
          title: 'Tool call: Bash',
          raw: JSON.stringify({
            call_id: 'call-sec',
            arguments: { cmd: 'curl -H "Authorization: Bearer supersecret123456" https://api.example.com' },
          }),
        },
      ],
      callVerifications: [
        {
          call_id: 'call-sec',
          exchange_id: 'ex-sec',
          name: 'Bash',
          verified: true,
          kernel_confirmed: true,
          status: 'completed',
          exit_code: 0,
          error: 'api_key=abcdef1234567890',
        },
      ],
    },
  ];

  const [rec] = buildDatasetRecords(traces, '2026-12-04T00:00:00.000Z');
  assert.equal(rec.redaction.redacted, true);
  assert.ok(!JSON.stringify(rec).includes('sk-1234567890abcdef123456'));
  assert.ok(!JSON.stringify(rec).includes('supersecret123456'));
  assert.ok(!JSON.stringify(rec).includes('abcdef1234567890'));
});