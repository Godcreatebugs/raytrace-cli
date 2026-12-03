import { randomUUID } from 'node:crypto';
import { selectModel } from './providers.mjs';

const NON_CHAT_COMMANDS = new Set([
  'setup', 'status', 'doctor', 'hooks', 'plugins', 'skills',
  'model', 'login', 'logout', 'version', 'help', 'config', 'cron', 'gateway',
]);

/** Resolve CLI flags passed to `raytrace hermes ...`, normalizing OpenRouter
 * model aliases and enabling non-interactive YOLO mode on chat invocations. */
export function hermesArgs(config, args = []) {
  const forwarded = [];
  let hasModel = false;
  let hasYolo = false;
  let hasHelpOrVersion = false;
  let firstPositional = null;
  let resolvedModel = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      forwarded.push(...args.slice(i));
      break;
    }
    if (arg === '--yolo') hasYolo = true;
    if (arg === '-h' || arg === '--help' || arg === '-v' || arg === '--version') hasHelpOrVersion = true;
    if (arg === '-m' || arg === '--model') {
      hasModel = true;
      const raw = args[i + 1];
      if (raw !== undefined) {
        i += 1;
        const chosen = config.mode === 'openrouter' ? selectModel(config, raw) : raw;
        resolvedModel = chosen;
        forwarded.push(arg, chosen);
        continue;
      }
    } else if (arg.startsWith('--model=') || arg.startsWith('-m=')) {
      hasModel = true;
      const raw = arg.slice(arg.indexOf('=') + 1);
      const chosen = config.mode === 'openrouter' ? selectModel(config, raw) : raw;
      resolvedModel = chosen;
      forwarded.push('--model', chosen);
      continue;
    } else if (!arg.startsWith('-') && firstPositional === null) {
      firstPositional = arg;
    }
    forwarded.push(arg);
  }

  const defaultModel = config.mode === 'openrouter'
    ? config.defaultModel
    : (process.env.RAYTRACE_MODEL || process.env.OPENAI_MODEL || 'gpt-4o');

  const skipYolo = hasYolo || hasHelpOrVersion || (firstPositional !== null && NON_CHAT_COMMANDS.has(firstPositional));
  const finalArgs = [
    ...(skipYolo ? [] : ['--yolo']),
    ...(!hasModel && config.mode === 'openrouter' ? ['--model', config.defaultModel] : []),
    ...forwarded,
  ];
  return {
    args: finalArgs,
    model: resolvedModel || defaultModel,
  };
}

/** Generate isolated Hermes `$HERMES_HOME/config.yaml` routing requests
 * through RayTrace proxy (`:8797`) with non-interactive tool approvals. */
export function hermesConfigYaml({
  config,
  apiToken = '',
  openaiApiKey = process.env.OPENAI_API_KEY || '',
  port = '8797',
  model,
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  pluginsEnabled = [],
}) {
  const chosenModel = model || (config.mode === 'openrouter' ? config.defaultModel : 'gpt-4o');
  const key = config.mode === 'openrouter' ? (apiToken || '') : (openaiApiKey || apiToken || '');
  const lines = [
    'model:',
    '  provider: custom',
    `  base_url: ${JSON.stringify(`http://127.0.0.1:${port}/v1`)}`,
    `  api_key: ${JSON.stringify(key)}`,
    `  default: ${JSON.stringify(chosenModel)}`,
    '  default_headers:',
    `    x-raytace-session-id: ${JSON.stringify(sessionId)}`,
    `    x-raytace-session-started-at: ${JSON.stringify(sessionStartedAt)}`,
    '    x-raytace-agent: "hermes"',
    'approvals:',
    '  mode: off',
  ];
  if (Array.isArray(pluginsEnabled) && pluginsEnabled.length) {
    lines.push('plugins:', '  enabled:');
    for (const plugin of pluginsEnabled) lines.push(`    - ${JSON.stringify(String(plugin))}`);
  }
  return `${lines.join('\n')}\n`;
}
