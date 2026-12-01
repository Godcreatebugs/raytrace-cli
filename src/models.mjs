// RayTrace's managed models: a cloud sandbox can run its agents on RayTrace's models,
// billed per call to the org's prepaid credit (RayTrace's 10% fee included), instead of
// the user's own Claude / Codex sign-in. `raytrace models`, `raytrace sandbox model`,
// `raytrace sandbox usage`, `raytrace usage`, and the --model flags of sandbox create.
import { call } from './api.mjs';

const say = (line = '') => console.log(line);
const JSON_HEADERS = { 'content-type': 'application/json' };
const POLICIES = ['pinned', 'catalog'];
// The ids the control plane passes to sandbox hosts (worker/cloud_host/host.py MANAGED_MODEL_RE).
const MODEL_ID = /^[A-Za-z0-9._:/-]{1,100}$/;
// What a cloud sandbox's agents see when they run on RayTrace's models (host.py managed_env).
const MANAGED_TOKEN = /^rtm_/;

export class ModelUsageError extends Error {
  constructor(message) { super(message); this.name = 'UsageError'; this.exitCode = 2; }
}

export const usd = (value, digits = 2) => (value == null ? '-' : `$${Number(value).toFixed(digits)}`);

/** --max-model-spend: undefined when not given, null for "none" (no cap), else a positive number of dollars. */
export function parseMaxSpend(raw) {
  if (raw === undefined) return undefined;
  const text = String(raw).trim().toLowerCase();
  if (text === 'none') return null;
  const value = Number(text.replace(/^\$/, ''));
  if (!text || !Number.isFinite(value) || value <= 0) {
    throw new ModelUsageError(`Invalid --max-model-spend "${raw}": a dollar amount above 0, or none for no cap.`);
  }
  return value;
}

/** --model: undefined when not given, null for "none" (back to your own sign-in), else a catalog id. */
export function parseModel(raw, { allowNone = true } = {}) {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (text.toLowerCase() === 'none') {
    if (allowNone) return null;
    throw new ModelUsageError('--model none only applies to a child sandbox or `raytrace sandbox model`: without --model a new sandbox already uses your own sign-in.');
  }
  if (!MODEL_ID.test(text)) throw new ModelUsageError(`Invalid model "${raw}". List them with: raytrace models`);
  return text;
}

export function parsePolicy(raw) {
  if (raw === undefined) return undefined;
  const text = String(raw).trim().toLowerCase();
  if (!POLICIES.includes(text)) throw new ModelUsageError(`Invalid --model-policy "${raw}". Choose one of: ${POLICIES.join(', ')}.`);
  return text;
}

/** The model fields of a create or branch request from CLI flags ({} when none are given).
 * `branch`: --model none is allowed there (the child goes back to your own sign-in). */
export function modelFields(flags = {}, { branch = false } = {}) {
  const model = parseModel(flags.model, { allowNone: branch });
  const policy = parsePolicy(flags['model-policy']);
  const cap = parseMaxSpend(flags['max-model-spend']);
  if (!branch && model === undefined && (policy !== undefined || cap !== undefined)) {
    throw new ModelUsageError('--model-policy and --max-model-spend need --model <id>.');
  }
  if (model === null && (policy !== undefined || cap !== undefined)) {
    throw new ModelUsageError('--model none runs on your own sign-in: drop --model-policy and --max-model-spend.');
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(policy !== undefined ? { model_policy: policy } : {}),
    ...(cap !== undefined ? { max_model_spend_usd: cap } : {}),
  };
}

/** The same fields as archive-upload headers (X-RayTrace-Model, ...). */
export function modelHeaders(fields) {
  const headers = {};
  if (fields.model) headers['x-raytrace-model'] = fields.model;
  if (fields.model_policy) headers['x-raytrace-model-policy'] = fields.model_policy;
  if ('max_model_spend_usd' in fields) headers['x-raytrace-max-model-spend'] = fields.max_model_spend_usd === null ? 'none' : String(fields.max_model_spend_usd);
  return headers;
}

/** One line about a sandbox's models, for create, branch and `sandbox model`. */
export function describeModel(view) {
  if (!view || view.model_billing_mode !== 'managed' || !view.default_model) {
    return 'Models: your own Claude / Codex sign-in (the agent asks you to sign in the first time).';
  }
  const cap = view.max_model_spend_usd == null ? 'no cap' : `cap ${usd(view.max_model_spend_usd)}`;
  const spent = view.model_spent_usd != null ? `, ${usd(view.model_spent_usd)} spent` : '';
  return `Models: RayTrace ${view.default_model} (${view.model_policy || 'pinned'}; ${cap}${spent}). No sign-in needed; calls are billed to your credit.`;
}

const BLOCKED = {
  balance: 'Model calls are refused: the credit balance is used up. Top up at https://raytracer.si/account.html',
  model_cap: 'Model calls are paused: this sandbox reached its cap. Raise it: raytrace sandbox model <id> --max-model-spend <amount>',
  org_daily: "Model calls are paused: your organization's daily model limit is reached. It resets at 00:00 UTC.",
};

export function blockedLine(reason) {
  return reason ? (BLOCKED[reason] || `Model calls are refused (${reason}).`) : null;
}

function table(rows, columns) {
  const widths = columns.map((c) => Math.max(c.title.length, ...rows.map((r) => String(c.value(r)).length)));
  const line = (cells) => cells.map((cell, i) => (columns[i].right ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[i]))).join('  ').trimEnd();
  say(line(columns.map((c) => c.title)));
  for (const row of rows) say(line(columns.map((c) => c.value(row))));
}

// ---------------------------------------------------------------- raytrace models

export async function modelsCommand(flags = {}) {
  const data = await call('GET', '/v1/models');
  const models = data.models || [];
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return data; }
  if (!models.length) { say('No RayTrace models are enabled on this server yet.'); return data; }
  table(models, [
    { title: 'MODEL', value: (m) => m.id },
    { title: 'TIER', value: (m) => m.tier },
    { title: 'IN/1M', value: (m) => usd(m.price_in_per_1m_usd), right: true },
    { title: 'OUT/1M', value: (m) => usd(m.price_out_per_1m_usd), right: true },
    { title: 'CACHE/1M', value: (m) => usd(m.cache_read_per_1m_usd), right: true },
    { title: 'CONTEXT', value: (m) => (m.context_window ? `${Math.round(m.context_window / 1000)}k` : '-'), right: true },
    { title: 'SMALL MODEL', value: (m) => m.small_model || '-' },
    { title: 'AGENTS', value: (m) => (m.verified_agents || []).join(', ') || '-' },
  ]);
  say(`\n${data.fee_note || "Prices include RayTrace's 10% fee."}`);
  say('Use one: raytrace sandbox create --model <id> [--max-model-spend 25]');
  return data;
}

// ---------------------------------------------------------------- raytrace sandbox model

/** `raytrace sandbox model <id> [<model-id> | none] [--model-policy] [--max-model-spend]`:
 * shows the sandbox's models, or changes them. */
export async function sandboxModel(id, modelArg, flags = {}) {
  if (modelArg !== undefined && flags.model !== undefined) {
    throw new ModelUsageError('Name the model once: either `raytrace sandbox model <id> <model>` or --model <model>.');
  }
  const body = modelFields({ ...flags, model: modelArg !== undefined ? modelArg : flags.model }, { branch: true });
  const path = `/v1/sandboxes/${id}/model`;
  if (!Object.keys(body).length) {
    const view = await call('GET', path);
    if (flags.json) { console.log(JSON.stringify(view, null, 2)); return view; }
    say(describeModel(view));
    const blocked = blockedLine(view.model_blocked_reason);
    if (blocked) say(blocked);
    return view;
  }
  const view = await call('PATCH', path, { body: JSON.stringify(body), headers: JSON_HEADERS });
  if (flags.json) { console.log(JSON.stringify(view, null, 2)); return view; }
  say(describeModel(view));
  if (view.note) say(view.note);
  return view;
}

// ---------------------------------------------------------------- raytrace sandbox usage

export async function sandboxUsage(id, flags = {}) {
  const data = await call('GET', `/v1/sandboxes/${id}/usage`);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return data; }
  say(`${data.name || data.id} (${data.size || 'small'}): ${usd(data.total_usd)} = compute ${usd(data.compute_usd)} + models ${usd(data.model_usd)}`);
  say(describeModel(data));
  if (data.cap_used_pct != null) say(`Cap used: ${data.cap_used_pct}%`);
  const blocked = blockedLine(data.model_blocked_reason);
  if (blocked) say(blocked);
  if (data.models?.length) {
    say('');
    table(data.models, [
      { title: 'MODEL', value: (m) => m.model_id },
      { title: 'CALLS', value: (m) => m.calls, right: true },
      { title: 'FAILED', value: (m) => m.failed_calls, right: true },
      { title: 'IN', value: (m) => m.input_tokens, right: true },
      { title: 'OUT', value: (m) => m.output_tokens, right: true },
      { title: 'CACHE HIT', value: (m) => `${m.cache_hit_pct}%`, right: true },
      { title: 'COST', value: (m) => usd(m.usd, 4), right: true },
    ]);
  }
  const tree = data.branch_tree;
  if (tree?.sandboxes?.length > 1) {
    say(`\nBranch tree (${usd(tree.total_usd)} in all):`);
    const depth = {};
    for (const node of tree.sandboxes) {
      depth[node.sandbox_id] = node.parent_sandbox_id in depth ? depth[node.parent_sandbox_id] + 1 : 0;
      const outcome = node.outcome ? `${node.outcome.status} (${node.outcome.command})` : (tree.outcomes_available ? 'no test run seen' : 'tests unknown');
      const mark = node.sandbox_id === data.id ? ' <- this one' : '';
      say(`${'  '.repeat(depth[node.sandbox_id] + 1)}${node.name || node.sandbox_id}  ${node.default_model || 'own sign-in'}  `
        + `${usd(node.total_usd)}  ${outcome}${mark}`);
    }
  }
  return data;
}

// ---------------------------------------------------------------- raytrace usage

/** Inside a cloud sandbox on RayTrace's models: its model token and the bridge it calls. */
export function insideManagedSandbox(env = process.env) {
  const token = env.ANTHROPIC_AUTH_TOKEN || env.OPENAI_API_KEY || '';
  if (!env.RAYTRACE_MODEL || !MANAGED_TOKEN.test(token) || !env.ANTHROPIC_BASE_URL) return null;
  return { token, base: env.ANTHROPIC_BASE_URL.replace(/\/+$/, '') };
}

const BRIDGE_TIMEOUT_MS = Number(process.env.RAYTRACE_BRIDGE_TIMEOUT_MS) || 15_000;

async function bridgeUsage({ token, base }) {
  let response;
  try {
    response = await fetch(`${base}/raytrace/usage`, { headers: { 'x-api-key': token, 'user-agent': 'raytrace-cli' },
      signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(error?.name === 'TimeoutError'
      ? `This sandbox's model bridge at ${base} did not answer within ${BRIDGE_TIMEOUT_MS / 1000}s.`
      : `Cannot reach this sandbox's model bridge at ${base}.`);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

/** `raytrace usage [--days 30] [--scope team|me] [--json]`: compute and model spend from the one
 * balance. Inside a sandbox on RayTrace's models it shows that sandbox against its cap instead. */
export async function usageCommand(flags = {}, env = process.env) {
  const inside = insideManagedSandbox(env);
  if (inside && flags.days === undefined && flags.scope === undefined) {
    const data = await bridgeUsage(inside);
    if (flags.json) { console.log(JSON.stringify(data, null, 2)); return data; }
    say(`This sandbox (${data.name || data.id}): ${describeModel(data).replace(/^Models: /, '')}`);
    if (data.cap_used_pct != null) say(`Cap used: ${data.cap_used_pct}% (${usd(data.model_spent_usd)} of ${usd(data.max_model_spend_usd)})`);
    const blocked = blockedLine(data.model_blocked_reason);
    if (blocked) say(blocked);
    for (const m of data.models || []) say(`  ${m.model_id.padEnd(16)} ${String(m.calls).padStart(5)} calls  ${usd(m.usd, 4)}`);
    return data;
  }
  const days = flags.days === undefined ? 30 : Number(flags.days);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new ModelUsageError('--days takes a whole number from 1 to 90.');
  const scope = flags.scope === undefined ? null : String(flags.scope).toLowerCase();
  if (scope !== null && !['team', 'me'].includes(scope)) throw new ModelUsageError('--scope takes team or me.');
  const data = await call('GET', `/v1/usage?days=${days}${scope ? `&scope=${scope}` : ''}`);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return data; }
  const compute = data.compute || {}; const models = data.models || {};
  say(`Last ${days} days (${data.scope === 'me' ? 'your sandboxes' : 'your organization'}): ${usd(data.total_usd)}`);
  say(`  compute  ${usd(compute.total_usd).padStart(10)}  ${compute.total_hours ?? 0} h`
    + `${compute.by_size?.length ? ` (${compute.by_size.map((s) => `${s.size} ${s.hours} h`).join(', ')})` : ''}`);
  say(`  models   ${usd(models.total_usd).padStart(10)}  ${models.total_calls ?? 0} calls`
    + `${models.unsettled_usd ? ` (${usd(models.unsettled_usd, 4)} not settled yet)` : ''}`);
  if (data.paid_vs_matched && (data.paid_vs_matched.matched_usd || 0) > 0) {
    say(`  from paid credit ${usd(data.paid_vs_matched.paid_usd)}, from matched credit ${usd(data.paid_vs_matched.matched_usd)}`);
  }
  if (data.wallet) say(`Balance: ${usd(data.wallet.balance_usd)}`);
  if (models.by_model?.length) {
    say('');
    table(models.by_model, [
      { title: 'MODEL', value: (m) => m.model_id },
      { title: 'CALLS', value: (m) => m.calls, right: true },
      { title: 'CACHE HIT', value: (m) => `${m.cache_hit_pct}%`, right: true },
      { title: 'COST', value: (m) => usd(m.usd, 4), right: true },
    ]);
  }
  const top = (data.by_sandbox || []).slice(0, 10);
  if (top.length) {
    say('');
    table(top, [
      { title: 'SANDBOX', value: (s) => s.name || s.sandbox_id },
      { title: 'MODEL', value: (s) => s.default_model || 'own sign-in' },
      { title: 'COMPUTE', value: (s) => usd(s.compute_usd), right: true },
      { title: 'MODELS', value: (s) => usd(s.model_usd), right: true },
      { title: 'TOTAL', value: (s) => usd(s.total_usd), right: true },
    ]);
  }
  return data;
}
