import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { exportCommand } from '../src/export.mjs';

const tempDir = mkdtempSync(join(tmpdir(), 'raytrace-export-redaction-test-'));
process.env.RAYTRACE_HOME = tempDir;
after(() => rmSync(tempDir, { recursive: true, force: true }));
afterEach(() => { delete process.env.RAYTACE_REDACT; });

// Built from parts so this file holds nothing a secret scanner would flag.
const TOKEN = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

// A trace saved with masking off, like one recorded before masking existed.
function recordOldTrace() {
  const store = openEvidenceStore(join(tempDir, 'evidence.db'), { redaction: { enabled: false } });
  const at = Date.now();
  store.recordExchange({
    event_type: 'model.exchange', span_id: 'ex_old_1', trace_id: 'ex_old_1', session_id: 'sess_old',
    session_started_at: new Date(at - 1000).toISOString(), provider: 'anthropic', route: '/v1/messages', method: 'POST',
    timestamp: new Date(at).toISOString(), completed_at: new Date(at + 100).toISOString(), metrics: {},
    request: { headers: {}, bytes: 1, sha256: 'a', payload: { model: 'claude-sonnet', input: [
      { role: 'user', type: 'message', content: `push with token ${TOKEN}` },
    ] } },
    response: { status: 200, headers: {}, bytes: 1, sha256: 'b', payload: { output: [
      { type: 'function_call', call_id: 'call_push', name: 'bash', arguments: JSON.stringify({ command: `git push https://${TOKEN}@github.com/acme/app.git` }) },
    ] } },
  });
  const turnId = store.db.prepare('SELECT turn_id FROM agent_exchanges WHERE id = ?').get('ex_old_1').turn_id;
  store.close();
  return turnId;
}

const turnId = recordOldTrace();

for (const format of ['markdown', 'json', 'html', 'otlp']) {
  test(`--format ${format} masks secrets in traces saved before masking`, async () => {
    const out = await exportCommand(turnId, { format, output: join(tempDir, `masked.${format}`) });
    assert.ok(!out.includes(TOKEN), `${format} export must not contain the token`);
    // OTLP carries span metadata, not prompt text; the other three show the marker.
    if (format !== 'otlp') assert.match(out, /\[REDACTED:github_token\]/);
    if (format === 'json' || format === 'otlp') assert.doesNotThrow(() => JSON.parse(out), 'output stays valid JSON');
  });
}

test('RAYTACE_REDACT=off exports the trace exactly as it was saved', async () => {
  process.env.RAYTACE_REDACT = 'off';
  const out = await exportCommand(turnId, { format: 'json', output: join(tempDir, 'raw.json') });
  assert.ok(out.includes(TOKEN));
});
