import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readToken } from './local-token.mjs';

test('proxy forwards chat responses unchanged and records their answers', { timeout: 15000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'raytrace-chat-proxy-'));
  const upstream = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    if (request.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"streamed answer"}}]}\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'json answer' } }] }));
    }
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    env: { ...process.env, RAYTACE_PORT: '0', RAYTACE_PROVIDER: 'native', RAYTACE_GVISOR_FORWARDER: '0', RAYTACE_DATA_DIR: directory,
      RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; await rm(directory, { recursive: true, force: true }); });
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => { const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
    child.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });
  const token = readToken(directory);
  for (const stream of [false, true]) {
    const response = await fetch(`${url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'fixture', stream, messages: [{ role: 'user', content: stream ? 'stream prompt' : 'json prompt' }] }) });
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, stream ? /streamed answer/ : /json answer/);
    assert.doesNotMatch(body, /function_call|"output"/);
  }
  const traces = await (await fetch(`${url}/raytace/traces?scope=history`, { headers: { authorization: `Bearer ${token}` } })).json();
  const content = JSON.stringify(traces);
  assert.match(content, /json answer/);
  assert.match(content, /streamed answer/);
});
