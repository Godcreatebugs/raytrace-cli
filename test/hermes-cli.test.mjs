import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AGENTS } from '../src/agents.mjs';
import { validateAgent } from '../src/sandbox.mjs';

const BIN = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));

test('AGENTS registry and validateAgent support claude, codex, and hermes', () => {
  assert.deepEqual(Object.keys(AGENTS).sort(), ['claude', 'codex', 'hermes']);
  assert.equal(AGENTS.hermes.command, 'hermes --yolo');
  assert.equal(validateAgent(undefined), null);
  assert.equal(validateAgent('HERMES'), 'hermes');
  assert.throws(() => validateAgent('invalid-agent'), /agent must be one of/);
});

test('CLI rejects invalid --agent on sandbox create and conflicting flags on connect/shell with exit code 2', () => {
  const badAgent = spawnSync(process.execPath, [BIN, 'sandbox', 'create', '--local', '--agent', 'bogus'], { encoding: 'utf8' });
  assert.equal(badAgent.status, 2);
  assert.match(badAgent.stderr, /agent must be one of: claude, codex, hermes/);

  const badConnect = spawnSync(process.execPath, [BIN, 'connect', 'demo', '--claude', '--hermes'], { encoding: 'utf8' });
  assert.equal(badConnect.status, 2);
  assert.match(badConnect.stderr, /--hermes/);

  const badShell = spawnSync(process.execPath, [BIN, 'sandbox', 'shell', 'demo', '--hermes', '--codex'], { encoding: 'utf8' });
  assert.equal(badShell.status, 2);
  assert.match(badShell.stderr, /Pick only one agent option/);
});

test('MCP tools/list exposes hermes in create_sandbox and connect_sandbox schemas', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const responses = [];
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (responses.some((r) => r.id === 2)) { clearInterval(timer); resolve(); }
        else if (Date.now() > deadline) { clearInterval(timer); reject(new Error('MCP timeout')); }
      }, 25);
    });

    const list = responses.find((r) => r.id === 2);
    const createTool = list.result.tools.find((t) => t.name === 'create_sandbox');
    const connectTool = list.result.tools.find((t) => t.name === 'connect_sandbox');
    assert.deepEqual(createTool.inputSchema.properties.agent.enum, ['claude', 'codex', 'hermes']);
    assert.deepEqual(connectTool.inputSchema.properties.agent.enum, ['claude', 'codex', 'hermes', 'none']);
  } finally {
    child.kill('SIGTERM');
  }
});
