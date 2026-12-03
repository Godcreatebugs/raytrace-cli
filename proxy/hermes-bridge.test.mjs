import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSandboxBridge } from './sandbox-bridge.mjs';
import { ensureToken } from './local-token.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const closeServer = (server) => new Promise((resolve) => server.close(resolve));

test('sandbox-bridge /v1/* validates sandbox token, strips spoofable headers, injects session/auth, and streams SSE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-bridge-unit-'));
  const sandboxId = 'rtp-' + 'a'.repeat(32);
  const sandboxToken = 'sbx-secret-token-' + 'x'.repeat(32);
  const apiToken = 'host-api-token-123456';
  const created = '2026-12-04T01:02:03.000Z';
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({
    [sandboxId]: { name: 'hermes-box', token: sandboxToken, created, agent: 'hermes' },
  }));

  let seenHeaders = null;
  let seenUrl = null;
  let seenBody = '';
  const mockProxy = createServer(async (req, res) => {
    seenHeaders = req.headers;
    seenUrl = req.url;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seenBody = Buffer.concat(chunks).toString('utf8');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n');
    res.end('data: [DONE]\n\n');
  });

  const proxyPort = await listen(mockProxy);
  const bridge = startSandboxBridge({
    dataDir: dir,
    port: 0,
    ingest: async () => ({ status: 200, body: { ok: true } }),
    proxyPort,
    apiToken,
    identity: () => ({ mode: 'openrouter', default_model: 'openai/gpt-4o' }),
  });
  await new Promise((resolve) => (bridge.listening ? resolve() : bridge.once('listening', resolve)));
  const bridgePort = bridge.address().port;

  try {
    const idRes = await fetch(`http://127.0.0.1:${bridgePort}/raytace/identity`);
    assert.equal(idRes.status, 200);
    const idJson = await idRes.json();
    assert.equal(idJson.service, 'raytrace-bridge');
    assert.equal(idJson.default_model, 'openai/gpt-4o');

    const unauth = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token' },
      body: '{}',
    });
    assert.equal(unauth.status, 401);

    const ok = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sandboxToken}`,
        'x-raytace-session-id': 'spoofed-session-id',
        'x-raytace-session-started-at': '1999-01-01T00:00:00.000Z',
        'x-api-key': 'spoofed-api-key',
      },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    assert.equal(ok.status, 200);
    const streamText = await ok.text();
    assert.ok(streamText.includes('data: [DONE]'));
    assert.equal(seenUrl, '/v1/chat/completions');
    assert.equal(seenHeaders.authorization, `Bearer ${apiToken}`);
    assert.equal(seenHeaders['x-raytace-session-id'], sandboxId);
    assert.equal(seenHeaders['x-raytace-session-started-at'], created);
    assert.equal(seenHeaders['x-raytace-agent'], 'hermes');
    assert.equal(seenHeaders['x-raytace-bridge'], '1');
    assert.equal(seenHeaders['x-api-key'], undefined);
    assert.equal(seenHeaders['x-raytace-sandbox-token'], undefined);
    assert.match(seenBody, /"messages"/);
  } finally {
    await closeServer(bridge);
    await closeServer(mockProxy);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sandbox-bridge -> raytace-proxy streams Chat Completions via OpenRouter upstream and normalizes into SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-hermes-e2e-'));
  const sandboxId = 'rtp-' + 'b'.repeat(32);
  const sandboxToken = 'sbx-live-token-' + 'y'.repeat(32);
  mkdirSync(dir, { recursive: true });
  const apiToken = ensureToken(dir);
  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({
    [sandboxId]: { name: 'hermes-live', token: sandboxToken, created: '2026-12-04T02:00:00.000Z', agent: 'hermes' },
  }));

  let upstreamHeaders = null;
  let upstreamBody = null;
  const upstream = createServer(async (req, res) => {
    upstreamHeaders = req.headers;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    upstreamBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-e2e-1',
      object: 'chat.completion.chunk',
      model: upstreamBody.model,
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_h_1', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls -la"}' } }] }, finish_reason: 'tool_calls' }],
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-e2e-1',
      object: 'chat.completion.chunk',
      model: upstreamBody.model,
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });

  const upstreamPort = await listen(upstream);
  const proxyPort = 18790 + Math.floor(Math.random() * 500);
  const bridgePort = 19790 + Math.floor(Math.random() * 500);
  let stderr = '';
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(process.cwd(), 'proxy', 'raytace-proxy.mjs')], {
    env: {
      ...process.env,
      RAYTACE_DATA_DIR: dir,
      RAYTACE_STORE: join(dir, 'events.jsonl'),
      RAYTACE_PORT: String(proxyPort),
      RAYTRACE_BRIDGE_PORT: String(bridgePort),
      RAYTACE_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: 'sk-or-secret-test-key',
      RAYTACE_OPENROUTER_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      RAYTACE_OPENROUTER_MODEL: 'coder',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });

  try {
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const timer = setInterval(async () => {
        if (child.exitCode !== null) {
          clearInterval(timer);
          reject(new Error(`proxy exited ${child.exitCode}: ${stderr}`));
          return;
        }
        try {
          const r = await fetch(`http://127.0.0.1:${bridgePort}/raytace/identity`);
          const p = await fetch(`http://127.0.0.1:${proxyPort}/raytace/version`);
          if (r.ok && p.ok) { clearInterval(timer); resolve(); }
        } catch { /* retry */ }
        if (Date.now() > deadline) { clearInterval(timer); reject(new Error(`proxy/bridge did not start in time: ${stderr}`)); }
      }, 50);
    });

    const res = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sandboxToken}`,
      },
      body: JSON.stringify({
        model: 'default',
        stream: true,
        messages: [
          { role: 'system', content: 'System prompt' },
          { role: 'user', content: 'List workspace files' },
        ],
        tools: [
          { type: 'function', function: { name: 'terminal', description: 'run cmd', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.ok(bodyText.includes('call_h_1'));

    // Upstream never receives sandbox token or internal RayTrace headers.
    assert.equal(upstreamHeaders.authorization, 'Bearer sk-or-secret-test-key');
    assert.equal(upstreamHeaders['x-raytace-session-id'], undefined);
    assert.equal(upstreamHeaders['x-raytace-sandbox-token'], undefined);

    const tracesRes = await fetch(`http://127.0.0.1:${proxyPort}/raytace/traces`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(tracesRes.status, 200);
    const { traces } = await tracesRes.json();
    assert.equal(traces.length, 1);
    assert.equal(traces[0].sandboxId, sandboxId);
    const toolEv = traces[0].events.find((e) => e.title === 'Tool call: terminal');
    assert.ok(toolEv);
    assert.equal(traces[0].requests[0].input, 100);
    assert.equal(traces[0].requests[0].output, 20);
  } finally {
    child.kill('SIGTERM');
    await closeServer(upstream);
    rmSync(dir, { recursive: true, force: true });
  }
});
