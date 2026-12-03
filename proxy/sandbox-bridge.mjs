/**
 * The sandbox bridge: where a local sandbox's Claude Code hook
 * (worker/sandbox/claude-hook.mjs) sends its transcript. A sandbox in the
 * Lima VM reaches this machine's loopback at 192.168.5.2, and the VM's
 * firewall (worker/sandbox/network.py) lets it reach this one port and no
 * other, so it listens on 127.0.0.1 only.
 *
 * Each request carries the sandbox's token (set at create, kept in
 * ~/.raytrace/sandboxes.json), which names the sandbox, and the transcript's
 * next whole lines from `offset`. `ingest(sandbox, note)` does the rest (the
 * proxy's ingestFromSandbox): an offset that is not where its copy ends is
 * answered 409 with the copy's size, and the hook resends from there.
 */
import { createServer, request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_BODY = 4_500_000;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-connection']);
const STRIPPED_FORWARD_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-connection', 'upgrade', 'te', 'trailer',
  'authorization', 'x-api-key', 'x-raytace-sandbox-token', 'x-raytace-session-id', 'x-raytace-session-started-at', 'x-raytace-bridge', 'x-raytace-agent',
]);

function extractSandboxToken(req) {
  const headerToken = req.headers['x-raytace-sandbox-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) return xApiKey.trim();
  return '';
}

function isoTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return new Date().toISOString();
}

export function startSandboxBridge({ dataDir, port, ingest, proxyPort = null, apiToken = null, identity = null }) {
  async function sandboxEntryFor(token) {
    if (typeof token !== 'string' || token.length < 40) return null;
    try {
      const boxes = JSON.parse(await readFile(join(dataDir, 'sandboxes.json'), 'utf8'));
      const id = Object.keys(boxes).find((key) => boxes[key]?.token === token);
      if (!id) return null;
      return {
        id,
        created: boxes[id]?.created ?? null,
        agent: typeof boxes[id]?.agent === 'string' ? boxes[id].agent : null,
      };
    } catch { return null; }
  }

  const server = createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/raytace/identity') {
      const extra = typeof identity === 'function' ? identity() : (identity && typeof identity === 'object' ? identity : {});
      return json(200, { service: 'raytrace-bridge', version: 1, ...extra });
    }
    if (req.url === '/v1' || req.url?.startsWith('/v1/')) {
      const box = await sandboxEntryFor(extractSandboxToken(req));
      if (!box) return json(401, { error: 'Unknown sandbox token.' });
      const targetPort = typeof proxyPort === 'function' ? proxyPort() : proxyPort;
      if (!Number.isInteger(targetPort) || targetPort <= 0) return json(503, { error: 'Proxy forwarding not configured.' });

      const tokenToInject = typeof apiToken === 'function' ? apiToken() : apiToken;
      const forwardHeaders = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const low = key.toLowerCase();
        if (!STRIPPED_FORWARD_HEADERS.has(low) && value !== undefined) forwardHeaders[low] = value;
      }
      if (tokenToInject) forwardHeaders.authorization = `Bearer ${tokenToInject}`;
      forwardHeaders['x-raytace-session-id'] = box.id;
      forwardHeaders['x-raytace-session-started-at'] = isoTimestamp(box.created);
      forwardHeaders['x-raytace-bridge'] = '1';
      const reqAgent = typeof req.headers['x-raytace-agent'] === 'string' && /^(claude|codex|hermes)$/i.test(req.headers['x-raytace-agent'].trim())
        ? req.headers['x-raytace-agent'].trim().toLowerCase() : null;
      const agent = box.agent || reqAgent;
      if (agent) forwardHeaders['x-raytace-agent'] = agent;

      const upstreamReq = httpRequest({
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: forwardHeaders,
      }, (upstreamRes) => {
        const outHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (!HOP_BY_HOP.has(key.toLowerCase()) && value !== undefined) outHeaders[key] = value;
        }
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
        upstreamRes.pipe(res);
      });
      upstreamReq.on('error', (error) => {
        if (!res.headersSent) json(502, { error: `Proxy unreachable: ${error.message}` });
        else res.destroy(error);
      });
      res.on('close', () => { if (!res.writableEnded) upstreamReq.destroy(); });
      req.pipe(upstreamReq);
      return;
    }
    if (req.method !== 'POST' || req.url !== '/raytace/ingest/claude-code') return json(404, { error: 'Unknown endpoint.' });
    const sandbox = (await sandboxEntryFor(req.headers['x-raytace-sandbox-token']))?.id ?? null;
    if (!sandbox) return json(403, { error: 'Unknown sandbox token.' });
    const chunks = []; let size = 0;
    for await (const part of req) { size += part.length; if (size > MAX_BODY) return json(413, { error: 'Request too large.' }); chunks.push(part); }
    let note;
    try { note = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(400, { error: 'Invalid JSON.' }); }
    try {
      const { status, body } = await ingest(sandbox, note);
      json(status, body);
    } catch (error) { json(500, { error: error.message }); }
  });
  server.on('error', (error) => console.error(`Sandbox bridge on :${port} did not start: ${error.message}. Local sandboxes' Claude Code sessions will not reach the dashboard.`));
  server.listen(port, '127.0.0.1', () => console.log(`Sandbox bridge listening on http://127.0.0.1:${port}`));
  return server;
}
