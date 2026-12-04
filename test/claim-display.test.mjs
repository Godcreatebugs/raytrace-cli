import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceJson, formatTraceMarkdown } from '../src/export.mjs';
import { formatTraceHtml } from '../src/export-html.mjs';

test('exports build and file warnings with their exchange and escapes HTML', () => {
  const trace = { id: 'trace', events: [{ exchange_id: 'e1', output_index: 2, fileClaims: [{ path: 'src/app.js', observedSnapshots: 1 }] }],
    claimFlags: [{ kind: 'build', reason: 'failed_run', summary: 'Build failed: <script>alert(1)</script>', exchange_id: 'e1', output_index: 2, evidence: { matched_calls: [{ exit_code: 1 }] } }] };
  const json = JSON.parse(formatTraceJson(trace));
  assert.deepEqual(json.trace.claim_flags, trace.claimFlags);
  assert.deepEqual(json.trace.file_claims, [{ path: 'src/app.js', observedSnapshots: 1, exchange_id: 'e1', output_index: 2 }]);
  const markdown = formatTraceMarkdown(trace);
  assert.match(markdown, /Claims that didn't check out/);
  assert.match(markdown, /src\/app\.js/);
  assert.doesNotMatch(markdown, /<script>/);
  const html = formatTraceHtml(trace);
  assert.match(html, /Claims that didn't check out/);
  assert.match(html, /src\/app\.js/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test('exports remain usable for old traces without warnings', () => {
  const trace = { id: 'old', events: [] };
  assert.deepEqual(JSON.parse(formatTraceJson(trace)).trace.claim_flags, []);
  assert.doesNotMatch(formatTraceMarkdown(trace), /Claims that didn't check out/);
  assert.doesNotMatch(formatTraceHtml(trace), /Claims that didn't check out/);
});
