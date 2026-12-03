import test from 'node:test';
import assert from 'node:assert/strict';
import { providerConfig } from './providers.mjs';
import { hermesArgs, hermesConfigYaml } from './hermes-config.mjs';

test('hermesArgs resolves OpenRouter model aliases and defaults to --yolo for interactive/chat runs', () => {
  const config = providerConfig({
    RAYTACE_PROVIDER: 'openrouter',
    OPENROUTER_API_KEY: 'sk-or-test',
    RAYTACE_OPENROUTER_MODEL: 'coder',
  });

  const def = hermesArgs(config, []);
  assert.deepEqual(def.args, ['--yolo', '--model', config.defaultModel]);
  assert.equal(def.model, config.defaultModel);

  const altAlias = Object.keys(config.models).find((k) => k !== 'coder');
  assert.ok(altAlias);
  const explicit = hermesArgs(config, ['-m', altAlias, '--yolo', 'chat', '-q', 'hi']);
  assert.deepEqual(explicit.args, ['-m', config.models[altAlias], '--yolo', 'chat', '-q', 'hi']);
  assert.equal(explicit.model, config.models[altAlias]);

  const help = hermesArgs(config, ['--help']);
  assert.equal(help.args.includes('--yolo'), false);
});

test('hermesConfigYaml builds isolated custom-provider config with proxy headers and approvals off', () => {
  const config = providerConfig({
    RAYTACE_PROVIDER: 'openrouter',
    OPENROUTER_API_KEY: 'sk-or-secret',
    RAYTACE_OPENROUTER_MODEL: 'coder',
  });
  const yaml = hermesConfigYaml({
    config,
    apiToken: 'local-proxy-token-abc',
    port: '8797',
    model: config.defaultModel,
    sessionId: '11111111-1111-1111-1111-111111111111',
    sessionStartedAt: '2026-12-04T00:00:00.000Z',
    pluginsEnabled: ['raytrace'],
  });
  assert.match(yaml, /provider: custom/);
  assert.match(yaml, /base_url: "http:\/\/127\.0\.0\.1:8797\/v1"/);
  assert.match(yaml, /api_key: "local-proxy-token-abc"/);
  assert.equal(yaml.includes('sk-or-secret'), false);
  assert.match(yaml, /x-raytace-agent: "hermes"/);
  assert.match(yaml, /approvals:\n  mode: off/);
  assert.match(yaml, /plugins:\n  enabled:\n    - "raytrace"/);
});
