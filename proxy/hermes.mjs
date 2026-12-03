import { loadEnvFile } from 'node:process';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerConfig } from './providers.mjs';
import { hermesArgs, hermesConfigYaml } from './hermes-config.mjs';
import { ensureToken } from './local-token.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const config = providerConfig();
const port = process.env.RAYTACE_PORT || '8797';
const apiToken = ensureToken();

const hermesHome = mkdtempSync(join(tmpdir(), 'raytrace-hermes-'));
chmodSync(hermesHome, 0o700);
const { args, model } = hermesArgs(config, process.argv.slice(2));
writeFileSync(
  join(hermesHome, 'config.yaml'),
  hermesConfigYaml({ config, apiToken, port, model }),
  { mode: 0o600 },
);

const cleanup = () => {
  try { rmSync(hermesHome, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
};

// Hermes itself, pointed at RayTrace's proxy via isolated HERMES_HOME so
// the user's personal ~/.hermes/config.yaml is never modified.
const child = spawn('hermes', args, {
  stdio: 'inherit',
  env: { ...process.env, HERMES_HOME: hermesHome },
});
child.on('error', (error) => {
  cleanup();
  if (error.code === 'ENOENT') {
    console.error('Could not launch Hermes: `hermes` was not found in PATH. Install hermes-agent or run inside a sandbox (`raytrace sandbox create --agent hermes`).');
  } else {
    console.error(`Could not launch Hermes: ${error.message}`);
  }
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  cleanup();
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
