import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { formatTraceOtlp, sendOtlp } from '../src/otlp-export.mjs';

const sample = {
  id: 'turn-1', provider: 'anthropic', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:03Z',
  requests: [{ id: 'req-1', model: 'test-model', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z', input_tokens: 12, output_tokens: 4, cost: 0.025 }],
  events: [{ title: 'Tool call: bash', exchange_id: 'req-1', time: '2026-01-01T00:00:01Z', raw: JSON.stringify({ call_id: 'call-1', name: 'bash', arguments: 'private command' }) }],
  callVerifications: [{ call_id: 'call-1', verified: true, pid: 42, exit_code: 0, started_at: '2026-01-01T00:00:01Z', ended_at: '2026-01-01T00:00:02Z', file_confirmed: true }],
};

test('exports linked OTLP spans with semantic attributes and observed process evidence', () => {
  const text = formatTraceOtlp(sample);
  const spans = JSON.parse(text).resourceSpans[0].scopeSpans[0].spans;
  const [root, request, tool] = spans;
  assert.match(root.traceId, /^[a-f0-9]{32}$/);
  assert.equal(request.parentSpanId, root.spanId);
  assert.equal(tool.parentSpanId, request.spanId);
  assert.ok(spans.every((s) => s.traceId === root.traceId && /^[a-f0-9]{16}$/.test(s.spanId)));
  assert.deepEqual(request.attributes.find((a) => a.key === 'gen_ai.usage.input_tokens').value, { intValue: '12' });
  assert.equal(request.startTimeUnixNano, '1767225600000000000');
  assert.deepEqual(tool.events.map((e) => e.name), ['runtime.process', 'runtime.file.observed']);
  assert.doesNotMatch(text, /private command/);
  assert.equal(formatTraceOtlp(sample), text);
});

test('posts OTLP JSON and reports HTTP and partial rejection errors', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ path: req.url, type: req.headers['content-type'], body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/error') { res.writeHead(503); res.end('{}'); }
      else if (req.url === '/partial') res.end('{"partialSuccess":{"rejectedSpans":"1","errorMessage":"bad span"}}');
      else res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const body = formatTraceOtlp(sample);
  await sendOtlp(body, `${endpoint}/v1/traces`);
  assert.deepEqual(received[0], { path: '/v1/traces', type: 'application/json', body });
  await assert.rejects(sendOtlp(body, `${endpoint}/error`), /HTTP 503/);
  await assert.rejects(sendOtlp(body, `${endpoint}/partial`), /rejected 1 spans/);
});
